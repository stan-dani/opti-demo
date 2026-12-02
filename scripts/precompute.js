#!/usr/bin/env node
// Asks Claude ONCE per question for the valid answers players are likely to type, each with a rarity,
// and saves them to data/precomputed.json. The server then scores those answers locally for $0;
// only answers missing from the list go to Claude.
//
// Usage: node scripts/precompute.js [--model opus|sonnet|haiku] [--count 150] [--effort medium]
//                                   [--only g01q1,g01q2] [--limit N] [--concurrency 5]
try { process.loadEnvFile(".env"); } catch {} // ponytail: Node 21.7+, run from the repo root
const { loadDataset } = require("../src/dataset");
const { MODELS, costUSD } = require("../src/pricing");
const { callClaude } = require("../src/ranker");
const pre = require("../src/precomputed");

const args = Object.fromEntries(
  process.argv.slice(2).reduce((a, v, i, arr) => (v.startsWith("--") ? [...a, [v.slice(2), arr[i + 1]]] : a), [])
);
const MODEL = args.model || "opus";
const COUNT = Number(args.count || 150);
const EFFORT = args.effort || "medium";
const CONC = Number(args.concurrency || 5);
const ONLY = args.only ? new Set(args.only.split(",")) : null;
const LIMIT = Number(args.limit || Infinity);

const SYSTEM = `You prepare answer lists for a word game. Players answer a question with 1-3 words and win points for answers that are CORRECT but RARE (answers few other players would think of).

List up to ${COUNT} different valid answers to the question: the obvious ones, the less common ones, and obscure but still correct ones. Cover what real players would actually type.
For each answer give a rarity 0-100: how unusual it is among typical players. 0 = the most obvious answer, 100 = obscure but correct.

Output one answer per line, exactly as: answer;rarity
Lowercase, 1-3 words, no numbering, no duplicates, no other text.`;

function parseList(text) {
  const answers = {};
  for (const line of text.split("\n")) {
    const m = line.trim().match(/^(.+?)\s*;\s*(\d{1,3})$/);
    if (!m || m[1].split(" ").length > 3) continue; // also drops a half-written last line
    const k = pre.key(m[1]);
    const r = Math.min(100, Number(m[2]));
    answers[k] = k in answers ? Math.min(answers[k], r) : r;
  }
  return answers;
}

(async () => {
  if (!MODELS[MODEL]) throw new Error(`unknown model "${MODEL}"`);
  if (process.env.PROVIDER !== "vertex" && !process.env.ANTHROPIC_API_KEY)
    throw new Error("set ANTHROPIC_API_KEY (or PROVIDER=vertex + GCP_PROJECT) in .env");

  const all = loadDataset().flat();
  const todo = all.filter((q) => !ONLY || ONLY.has(q.id)).slice(0, LIMIT);
  const data = pre.load();
  console.log(`Precomputing ${todo.length} questions on ${MODEL} (effort ${EFFORT}, up to ${COUNT} answers each)…`);

  let next = 0, cost = 0, tokIn = 0, tokOut = 0;
  const t0 = Date.now();
  await Promise.all(Array.from({ length: CONC }, async () => {
    while (next < todo.length) {
      const q = todo[next++];
      try {
        const r = await callClaude({
          model: MODEL, system: SYSTEM, user: `Question: ${q.text}`,
          maxTokens: 16000, params: { output_config: { effort: EFFORT } },
        });
        const answers = parseList(r.text);
        const c = costUSD(MODEL, r.usage.input, r.usage.output);
        cost += c; tokIn += r.usage.input; tokOut += r.usage.output;
        data.questions[q.id] = { question: q.text, model: MODEL, answers, usage: r.usage, costUSD: c };
        process.stdout.write(r.stopReason === "max_tokens" ? "T" : ".");
      } catch (e) {
        process.stdout.write("E");
        console.error(`\n${q.id}: ${e.message}`);
      }
    }
  }));
  data.generatedAt = new Date().toISOString();
  pre.save(data);
  console.log(`\nDone in ${((Date.now() - t0) / 1000).toFixed(0)} s. Saved ${pre.FILE}`);
  console.log(`Tokens: ${tokIn} in / ${tokOut} out   cost: $${cost.toFixed(4)}   ($${(cost / (todo.length || 1)).toFixed(4)} per question)`);

  // Coverage of the dataset's sample answers. Invalid answers should NOT be on the lists.
  const done = all.filter((q) => data.questions[q.id]);
  const sizes = done.map((q) => Object.keys(data.questions[q.id].answers).length);
  console.log(`\nAnswers per question: avg ${Math.round(sizes.reduce((a, b) => a + b, 0) / (sizes.length || 1))}, min ${Math.min(...sizes)}`);
  for (const kind of ["common", "rare", "invalid"]) {
    const hits = done.filter((q) => pre.lookup(data, q.id, q.samples[kind]) !== null);
    console.log(`  ${kind.padEnd(8)} on list: ${hits.length}/${done.length}${kind === "invalid" ? "   (should be 0)" : ""}`);
    if (kind !== "rare") for (const q of (kind === "invalid" ? hits : done.filter((x) => !hits.includes(x))).slice(0, 8))
      console.log(`    ${kind === "invalid" ? "wrongly listed" : "missing"}: ${q.text} → "${q.samples[kind]}"`);
  }
})().catch((e) => { console.error(e.message); process.exit(1); });
