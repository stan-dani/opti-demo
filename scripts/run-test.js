#!/usr/bin/env node
// Sends every sample answer in the dataset through the running server's API for each model,
// then prints accuracy, real tokens and cost per model, and a projection to N answers/day
// based on each model's own measured average tokens.
//
// Usage: node scripts/run-test.js [--model all|haiku|sonnet|opus[,…]] [--samples common,rare,invalid]
//                                 [--limit N] [--concurrency 5] [--per-day 140000] [--cache-rate 0.5]
//                                 [--url http://localhost:3000]
const { MODELS } = require("../src/pricing");

const args = Object.fromEntries(
  process.argv.slice(2).reduce((a, v, i, arr) => (v.startsWith("--") ? [...a, [v.slice(2), arr[i + 1]]] : a), [])
);
const URL_ = args.url || "http://localhost:3000";
const RUN_MODELS = !args.model || args.model === "all" ? Object.keys(MODELS) : args.model.split(",");
// "typo" = the common answer with two letters swapped: misses the precomputed list, should still be valid
const SAMPLES = (args.samples || "common,rare,invalid,typo").split(",");
const typo = (s) => (s.length < 4 ? s : s.slice(0, 1) + s[2] + s[1] + s.slice(3));
const LIMIT = Number(args.limit || Infinity);
const CONC = Number(args.concurrency || 5);
const PER_DAY = Number(args["per-day"] || 140000);
const CACHE_RATE = Number(args["cache-rate"] || 0); // share of production answers served from the answer cache

async function runModel(model, todo) {
  await fetch(`${URL_}/api/stats/reset`, { method: "POST" }); // also clears the answer cache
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
  const seconds = (Date.now() - t0) / 1000;
  console.log(`\nDone in ${seconds.toFixed(1)} s`);

  const ok = results.filter((x) => !x.r.error);
  const errors = results.filter((x) => x.r.error);
  const accuracy = {};
  for (const kind of SAMPLES) {
    const xs = ok.filter((x) => x.kind === kind);
    if (!xs.length) continue;
    const correct = xs.filter((x) => x.r.valid === (kind !== "invalid")).length;
    const avgRarity = xs.reduce((s, x) => s + x.r.rarity, 0) / xs.length;
    accuracy[kind] = `${correct}/${xs.length}`;
    console.log(`  ${kind.padEnd(8)} judged ${kind !== "invalid" ? "valid  " : "invalid"}: ${correct}/${xs.length}   avg rarity: ${avgRarity.toFixed(1)}`);
  }
  const misjudged = ok.filter((x) => x.r.valid !== (x.kind !== "invalid"));
  for (const x of misjudged.slice(0, 10)) console.log(`  misjudged [${x.kind}] ${x.q.text} → "${x.answer}" (${x.r.reason})`);
  if (errors.length) console.log(`  ${errors.length} errors, first: ${errors[0].r.error}`);

  const s = await (await fetch(`${URL_}/api/stats`)).json();
  const lat = ok.map((x) => x.r.latencyMs).filter(Boolean).sort((a, b) => a - b);
  const correct = ok.length - misjudged.length;
  return {
    model, mock: s.mock, answers: ok.length, calls: s.llmCalls, listed: s.precomputedHits, errors: errors.length,
    accuracy: ok.length ? correct / ok.length : 0, accuracyDetail: accuracy,
    inputTokens: s.inputTokens, outputTokens: s.outputTokens, costUSD: s.costUSD,
    avgIn: s.inputTokens / (s.llmCalls || 1), avgOut: s.outputTokens / (s.llmCalls || 1),
    p50: lat[Math.floor(lat.length / 2)], p95: lat[Math.floor(lat.length * 0.95)], seconds,
  };
}

(async () => {
  for (const m of RUN_MODELS) if (!MODELS[m]) throw new Error(`unknown model "${m}", use ${Object.keys(MODELS)}`);
  const games = await (await fetch(`${URL_}/api/questions`)).json();
  const jobs = [];
  for (const q of games.flat()) for (const kind of SAMPLES)
    jobs.push({ q, kind, answer: kind === "typo" ? typo(q.samples.common) : q.samples[kind] });
  const todo = jobs.slice(0, LIMIT);

  const rows = [];
  for (const m of RUN_MODELS) rows.push(await runModel(m, todo));

  if (rows.some((r) => r.mock)) console.log("\n⚠ MOCK MODE: token counts are estimates, set ANTHROPIC_API_KEY for real numbers");
  const fmt = (n) => "$" + n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  console.log(`\nModel    listed  calls  accuracy  avg in/out tok   test cost   cost/answer    p50/p95 ms    ${PER_DAY.toLocaleString("en-US")}/day   per month (30d)`);
  for (const r of rows) {
    // measured cost spread over ALL answers (listed ones cost $0); includes regional Vertex markup
    const perAnswer = r.costUSD / (r.answers || 1);
    const day = perAnswer * PER_DAY * (1 - CACHE_RATE);
    console.log(
      `${r.model.padEnd(8)} ${String(r.listed).padStart(6)}  ${String(r.calls).padStart(5)}  ${(r.accuracy * 100).toFixed(1).padStart(7)}%  ` +
      `${`${Math.round(r.avgIn)}/${Math.round(r.avgOut)}`.padStart(14)}   ${("$" + r.costUSD.toFixed(4)).padStart(9)}   ` +
      `${("$" + perAnswer.toFixed(6)).padStart(11)}   ${`${r.p50 ?? "-"}/${r.p95 ?? "-"}`.padStart(11)}   ` +
      `${fmt(day).padStart(11)}   ${fmt(day * 30).padStart(14)}` + (r.errors ? `   (${r.errors} errors)` : "")
    );
  }
  console.log(`\nTotal spent on this test: $${rows.reduce((s, r) => s + r.costUSD, 0).toFixed(4)}`);
  console.log(CACHE_RATE
    ? `Projection assumes ${Math.round(CACHE_RATE * 100)}% of answers hit the answer cache (free).`
    : "Projection assumes no answer cache. Try --cache-rate 0.5: repeated answers are free with ANSWER_CACHE=on.");
})().catch((e) => { console.error(e.message); process.exit(1); });
