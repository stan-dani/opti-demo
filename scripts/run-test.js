#!/usr/bin/env node
// Sends every sample answer in the dataset through the running server's API,
// then prints measured tokens, cost, accuracy and a projection to 140k answers/day.
//
// Usage: node scripts/run-test.js [--model haiku|sonnet|opus] [--samples common,rare,invalid]
//                                 [--limit N] [--concurrency 5] [--url http://localhost:3000]
const args = Object.fromEntries(
  process.argv.slice(2).reduce((a, v, i, arr) => (v.startsWith("--") ? [...a, [v.slice(2), arr[i + 1]]] : a), [])
);
const URL_ = args.url || "http://localhost:3000";
const MODEL = args.model || "haiku";
const SAMPLES = (args.samples || "common,rare,invalid").split(",");
const LIMIT = Number(args.limit || Infinity);
const CONC = Number(args.concurrency || 5);

(async () => {
  const games = await (await fetch(`${URL_}/api/questions`)).json();
  await fetch(`${URL_}/api/stats/reset`, { method: "POST" });

  const jobs = [];
  for (const q of games.flat()) for (const kind of SAMPLES) jobs.push({ q, kind, answer: q.samples[kind] });
  const todo = jobs.slice(0, LIMIT);
  console.log(`Running ${todo.length} answers on ${MODEL} (concurrency ${CONC})…`);

  const results = [];
  let next = 0;
  const t0 = Date.now();
  await Promise.all(Array.from({ length: CONC }, async () => {
    while (next < todo.length) {
      const job = todo[next++];
      const r = await (await fetch(`${URL_}/api/answer`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ questionId: job.q.id, answer: job.answer, model: MODEL }),
      })).json();
      results.push({ ...job, r });
      process.stdout.write(r.error ? "E" : ".");
    }
  }));
  console.log(`\nDone in ${((Date.now() - t0) / 1000).toFixed(1)} s\n`);

  // Sanity check of the judging: valid/invalid accuracy + average rarity per sample type
  const errors = results.filter((x) => x.r.error);
  for (const kind of SAMPLES) {
    const xs = results.filter((x) => x.kind === kind && !x.r.error);
    if (!xs.length) continue;
    const expectValid = kind !== "invalid";
    const correct = xs.filter((x) => x.r.valid === expectValid).length;
    const avgRarity = xs.reduce((s, x) => s + x.r.rarity, 0) / xs.length;
    console.log(`${kind.padEnd(8)} judged ${expectValid ? "valid" : "invalid"}: ${correct}/${xs.length}   avg rarity: ${avgRarity.toFixed(1)}`);
  }
  const misjudged = results.filter((x) => !x.r.error && x.r.valid !== (x.kind !== "invalid"));
  if (misjudged.length) {
    console.log("\nMisjudged:");
    for (const x of misjudged.slice(0, 20)) console.log(`  [${x.kind}] ${x.q.text} → "${x.answer}" (${x.r.reason})`);
  }
  if (errors.length) console.log(`\n${errors.length} errors, first: ${errors[0].r.error}`);

  const s = await (await fetch(`${URL_}/api/stats`)).json();
  const lat = results.filter((x) => x.r.latencyMs).map((x) => x.r.latencyMs).sort((a, b) => a - b);
  console.log(`\n${s.mock ? "⚠ MOCK MODE: token counts are estimates, set ANTHROPIC_API_KEY for real numbers\n" : ""}` +
    `LLM calls: ${s.llmCalls}   tokens: ${s.inputTokens} in / ${s.outputTokens} out   cost: $${s.costUSD.toFixed(4)}\n` +
    `avg per call: ${s.avgInputTokens} in / ${s.avgOutputTokens} out` +
    (lat.length ? `   latency p50 ${lat[Math.floor(lat.length / 2)]} ms, p95 ${lat[Math.floor(lat.length * 0.95)]} ms` : ""));
  if (s.projection140kPerDay) {
    console.log("\nProjection for 140,000 answers/day (no caching), using these avg tokens:");
    for (const [m, p] of Object.entries(s.projection140kPerDay))
      console.log(`  ${m.padEnd(7)} $${String(p.perDay).padStart(9)} /day   $${String(p.perMonth).padStart(10)} /month`);
  }
})().catch((e) => { console.error(e.message); process.exit(1); });
