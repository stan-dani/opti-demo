#!/usr/bin/env node
// Sends every sample answer in the dataset through the running server's API for each model, then prints
// where each answer was resolved (list / fuzzy / LLM), judging accuracy, real tokens and cost, and a
// projection to N answers/day.
//
// Usage: node scripts/run-test.js [--model claude|all|haiku|sonnet|opus|gemini-flash-lite|gemini-flash|gemini-pro[,…]] [--samples common,rare,invalid,typo,synonym,unlisted]
//                                 [--limit N] [--concurrency 5] [--per-day 140000] [--questions-per-day 7]
//                                 [--miss-rate 0.05] [--url http://localhost:3000]
const fs = require("fs");
const { MODELS, CLAUDE_MODELS } = require("../src/pricing");
const pre = require("../src/precomputed");

const args = Object.fromEntries(
  process.argv.slice(2).reduce((a, v, i, arr) => (v.startsWith("--") ? [...a, [v.slice(2), arr[i + 1]]] : a), [])
);
const URL_ = args.url || "http://localhost:3000";
// default "claude" = haiku, sonnet, opus; "all" adds the Gemini models (need GCP_PROJECT on the server)
const RUN_MODELS = !args.model || args.model === "claude" ? CLAUDE_MODELS : args.model === "all" ? Object.keys(MODELS) : args.model.split(",");
// typo = common answer with two letters swapped (should hit fuzzy); synonym = other word/language;
// unlisted = valid but unusual answer, meant to miss the precomputed list so the LLM has to accept it
const SAMPLES = (args.samples || "common,rare,invalid,typo,synonym,unlisted").split(",");
const typo = (s) => (s.length < 4 ? s : s.slice(0, 1) + s[2] + s[1] + s.slice(3));
const LIMIT = Number(args.limit || Infinity);
const CONC = Number(args.concurrency || 5);
const PER_DAY = Number(args["per-day"] || 140000);
const Q_PER_DAY = Number(args["questions-per-day"] || 7);
// Share of production answers that reach the LLM. The test can't measure it: every test answer is distinct,
// while real players repeat each other. Measure it from real traffic and pass it here.
const MISS_RATE = Number(args["miss-rate"] || 0.05);

async function runModel(model, todo) {
  await fetch(`${URL_}/api/stats/reset`, { method: "POST" }); // reloads the tables, drops learned answers
  console.log(`\n=== ${model} (${MODELS[model].id}): ${todo.length} answers, concurrency ${CONC}`);

  const results = [];
  let next = 0;
  const t0 = Date.now();
  await Promise.all(Array.from({ length: CONC }, async () => {
    while (next < todo.length) {
      const job = todo[next++];
      const r = await (await fetch(`${URL_}/api/answer`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ questionId: job.q.id, answer: job.answer, model }),
      })).json();
      results.push({ ...job, r });
      process.stdout.write(r.error ? "E" : ".");
    }
  }));
  console.log(`\nDone in ${((Date.now() - t0) / 1000).toFixed(1)} s`);

  const ok = results.filter((x) => !x.r.error);
  const errors = results.filter((x) => x.r.error);
  console.log(`  ${"sample".padEnd(8)} ${"judged".padEnd(13)} ${"avg rarity".padStart(10)}   resolved by`);
  for (const kind of SAMPLES) {
    const xs = ok.filter((x) => x.kind === kind);
    if (!xs.length) continue;
    const correct = xs.filter((x) => x.r.valid === (kind !== "invalid")).length;
    const avgRarity = xs.reduce((s, x) => s + x.r.rarity, 0) / xs.length;
    const by = {};
    for (const x of xs) by[x.r.source] = (by[x.r.source] || 0) + 1;
    console.log(`  ${kind.padEnd(8)} ${`${correct}/${xs.length} ${kind !== "invalid" ? "valid" : "invalid"}`.padEnd(13)} ${avgRarity.toFixed(1).padStart(10)}   ` +
      Object.entries(by).map(([k, v]) => `${k} ${v}`).join(", "));
  }
  const misjudged = ok.filter((x) => x.r.valid !== (x.kind !== "invalid"));
  for (const x of misjudged.slice(0, 10))
    console.log(`  misjudged [${x.kind}] ${x.q.text} → "${x.answer}" (${x.r.source}${x.r.canonical ? `, as "${x.r.canonical}"` : ""})`);
  if (errors.length) {
    console.log(`  ${errors.length} errors, first: ${errors[0].r.error.split("\n")[0]}`);
    for (const x of errors) console.log(`    error [${x.kind}] ${x.q.text} → "${x.answer}"`);
  }

  const s = await (await fetch(`${URL_}/api/stats`)).json();
  const lat = ok.filter((x) => x.r.source === "llm").map((x) => x.r.latencyMs).sort((a, b) => a - b);
  return {
    model, mock: s.mock, answers: ok.length, calls: s.llmCalls, errors: errors.length + s.errors,
    accuracy: ok.length ? (ok.length - misjudged.length) / ok.length : 0,
    costUSD: s.costUSD, perCall: s.costUSD / (s.llmCalls || 1),
    avgIn: s.inputTokens / (s.llmCalls || 1), avgOut: s.outputTokens / (s.llmCalls || 1),
    p50: lat[Math.floor(lat.length / 2)], p95: lat[Math.floor(lat.length * 0.95)],
  };
}

// Daily Opus cost of the lists, from what the precompute actually spent per question.
function precomputePerDay() {
  if (!fs.existsSync(pre.FILE)) return null;
  const qs = Object.values(pre.load().questions).filter((q) => q.costUSD);
  return qs.length ? (qs.reduce((s, q) => s + q.costUSD, 0) / qs.length) * Q_PER_DAY : null;
}

(async () => {
  for (const m of RUN_MODELS) if (!MODELS[m]) throw new Error(`unknown model "${m}", use ${Object.keys(MODELS)}`);
  const games = await (await fetch(`${URL_}/api/questions`)).json();
  const jobs = [];
  for (const q of games.flat()) for (const kind of SAMPLES) {
    const answer = kind === "typo" ? typo(q.samples.common) : q.samples[kind];
    if (answer) jobs.push({ q, kind, answer });
  }
  const todo = jobs.slice(0, LIMIT);

  const rows = [];
  for (const m of RUN_MODELS) rows.push(await runModel(m, todo));

  if (rows.some((r) => r.mock)) console.log("\n⚠ MOCK MODE: verdicts are random and tokens estimated, set ANTHROPIC_API_KEY for real numbers");
  const listDay = precomputePerDay();
  const misses = PER_DAY * MISS_RATE;
  const fmt = (n) => "$" + n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  console.log(`\nProjection: ${PER_DAY.toLocaleString("en-US")} answers/day, ${Math.round(MISS_RATE * 100)}% reach the LLM (${misses.toLocaleString("en-US")} calls), ` +
    `lists ${listDay === null ? "not precomputed" : `${fmt(listDay)}/day (${Q_PER_DAY} questions)`}`);
  console.log(`${"Model".padEnd(18)} test LLM calls  accuracy  avg in/out tok   test cost    cost/call    p50/p95 ms   LLM/day     total/day   per month (30d)`);
  for (const r of rows) {
    const llmDay = r.perCall * misses;
    const day = llmDay + (listDay || 0);
    console.log(
      `${r.model.padEnd(18)} ${`${r.calls}/${r.answers}`.padStart(14)}  ${(r.accuracy * 100).toFixed(1).padStart(7)}%  ` +
      `${`${Math.round(r.avgIn)}/${Math.round(r.avgOut)}`.padStart(14)}   ${("$" + r.costUSD.toFixed(4)).padStart(9)}   ` +
      `${("$" + r.perCall.toFixed(6)).padStart(10)}   ${`${r.p50 ?? "-"}/${r.p95 ?? "-"}`.padStart(11)}   ` +
      `${fmt(llmDay).padStart(7)}   ${fmt(day).padStart(9)}   ${fmt(day * 30).padStart(14)}` + (r.errors ? `   (${r.errors} errors)` : "")
    );
  }
  console.log(`\nTotal spent on this test: $${rows.reduce((s, r) => s + r.costUSD, 0).toFixed(4)}`);
  console.log("The test's LLM share is not the production miss rate (test answers are all distinct). Measure the real one and pass --miss-rate.");
})().catch((e) => { console.error(e.message); process.exit(1); });
