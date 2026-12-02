#!/usr/bin/env node
// Asks Claude ONCE per question for every valid answer, grouped with its variants (synonyms, other names,
// translations), each group with a rarity. Saves to data/precomputed.json; the server matches player answers
// against these groups in code for $0 and only asks a cheap model about answers it doesn't know.
//
// Usage: node scripts/precompute.js [--model opus|sonnet|haiku|gemini-pro|gemini-flash|gemini-flash-lite] [--max 150] [--effort medium]
//                                   [--only g01q1,g01q2] [--limit N] [--concurrency 5]
try { process.loadEnvFile(".env"); } catch {} // ponytail: Node 21.7+, run from the repo root
const { loadDataset } = require("../src/dataset");
const { MODELS, costUSD } = require("../src/pricing");
const { callModel } = require("../src/ranker");
const pre = require("../src/precomputed");

const args = Object.fromEntries(
  process.argv.slice(2).reduce((a, v, i, arr) => (v.startsWith("--") ? [...a, [v.slice(2), arr[i + 1]]] : a), [])
);
const MODEL = args.model || "opus";
const MAX = Number(args.max || 150);
const EFFORT = args.effort || "medium";
const CONC = Number(args.concurrency || 5);
const ONLY = args.only ? new Set(args.only.split(",")) : null;
const LIMIT = Number(args.limit || Infinity);

const SYSTEM = `You prepare answer lists for a word game. Players answer a question with 1-3 words and win points for answers that are CORRECT but RARE (answers few other players would think of).

List every valid answer that exists for the question, as groups. One group = one answer and all the ways to say exactly that answer: true synonyms, other names, alternative spellings and translations. Different species, subtypes or merely related things are separate groups (dolphin and porpoise are two groups). Include broad, generic answers players often type when they still answer the question (for ocean animals: fish, whale, crab, seal) as their own groups with a low rarity.
Strict rule: an answer counts only if it fits the question in its typical, everyday form, as most people would agree. Special varieties, exceptions and technicalities don't count (a pear is not a red fruit even though red pears exist; a crocodile is not an ocean animal even though one species swims at sea). Rarity rewards answers that are clearly correct but uncommon, never far-fetched ones. When the question asks for "something" in a place, people and animals typically found there count too (in a kitchen: mom, cook, cat). At most ${MAX} groups; a narrow question may have only a few, do not pad the list.
For each group give:
- its canonical name in English (the most common English name)
- its variants: other English names and spellings, plus the Czech name(s) players would type (diacritics optional, matching ignores them), e.g. orca: killer whale, kosatka
- a rarity 0-100: how unusual the answer is among typical players. 0 = the most obvious answer, 100 = obscure but correct.

Output one group per line, exactly: canonical;variant1,variant2;rarity
Example: orca;killer whale,kosatka;30
A group without variants: canonical;;rarity
Lowercase, each name 1-3 words, no numbering, no other text.`;

// "orca;killer whale,kosatka;40" -> { name, variants, rarity }. Drops malformed and half-written lines.
function parseGroups(text) {
  const groups = [];
  for (const line of text.split("\n")) {
    const m = line.trim().match(/^([^;]+);([^;]*);\s*(\d{1,3})$/);
    if (!m) continue;
    const variants = m[2].split(",").map((v) => v.trim()).filter((v) => v && v.split(" ").length <= 3);
    groups.push({ name: m[1].trim(), variants, rarity: Math.min(100, Number(m[3])) });
  }
  return groups;
}

async function main() {
  if (!MODELS[MODEL]) throw new Error(`unknown model "${MODEL}"`);
  const needsGcp = MODELS[MODEL].api === "gemini" || process.env.PROVIDER === "vertex";
  if (needsGcp ? !process.env.GCP_PROJECT : !process.env.ANTHROPIC_API_KEY)
    throw new Error(needsGcp ? "set GCP_PROJECT in .env (Vertex AI)" : "set ANTHROPIC_API_KEY (or PROVIDER=vertex + GCP_PROJECT) in .env");

  const all = loadDataset().flat();
  const todo = all.filter((q) => !ONLY || ONLY.has(q.id)).slice(0, LIMIT);
  const data = pre.load();
  console.log(`Precomputing ${todo.length} questions on ${MODEL} (effort ${EFFORT}, max ${MAX} groups each)…`);

  let next = 0, cost = 0, tokIn = 0, tokOut = 0;
  const t0 = Date.now();
  await Promise.all(Array.from({ length: CONC }, async () => {
    while (next < todo.length) {
      const q = todo[next++];
      try {
        const r = await callModel({
          model: MODEL, system: SYSTEM, user: `Question: ${q.text}`, maxTokens: 16000, effort: EFFORT, timeoutMs: 300000,
        });
        const c = costUSD(MODEL, r.usage.input, r.usage.output);
        cost += c; tokIn += r.usage.input; tokOut += r.usage.output;
        data.questions[q.id] = { question: q.text, model: MODEL, usage: r.usage, costUSD: c, ...pre.buildGroups(parseGroups(r.text)) };
        data.generatedAt = new Date().toISOString();
        pre.save(data); // after every question: Ctrl+C keeps what was already paid for
        process.stdout.write(r.stopReason === "max_tokens" ? "T" : ".");
      } catch (e) {
        process.stdout.write("E");
        console.error(`\n${q.id}: ${e.message}`);
      }
    }
  }));
  console.log(`\nDone in ${((Date.now() - t0) / 1000).toFixed(0)} s. Saved ${pre.FILE}`);
  console.log(`Tokens: ${tokIn} in / ${tokOut} out   cost: $${cost.toFixed(4)}   ($${(cost / (todo.length || 1)).toFixed(4)} per question)`);
  report(all, data);
}

// Group counts (did a broad question hit the max?) and coverage of the dataset's sample answers.
function report(all, data) {
  const done = all.filter((q) => data.questions[q.id]?.groups);
  if (!done.length) return;
  const sizes = done.map((q) => Object.keys(data.questions[q.id].groups).length).sort((a, b) => a - b);
  const aliases = done.map((q) => Object.keys(data.questions[q.id].aliases).length);
  console.log(`\nGroups per question: min ${sizes[0]}, avg ${Math.round(sizes.reduce((a, b) => a + b, 0) / sizes.length)}, max ${sizes.at(-1)}` +
    `   (${sizes.filter((n) => n >= MAX).length} questions hit the max of ${MAX})`);
  console.log(`Aliases per question (names + variants): avg ${Math.round(aliases.reduce((a, b) => a + b, 0) / aliases.length)}`);
  for (const kind of ["common", "rare", "synonym", "unlisted", "invalid"]) {
    const withSample = done.filter((q) => q.samples[kind]);
    if (!withSample.length) continue;
    const hits = withSample.filter((q) => pre.lookup(data, q.id, q.samples[kind])?.valid);
    console.log(`  ${kind.padEnd(8)} on list: ${hits.length}/${withSample.length}${kind === "invalid" ? "   (should be 0)" : ""}`);
    const show = kind === "invalid" ? hits : withSample.filter((q) => !hits.includes(q));
    for (const q of show.slice(0, 8)) console.log(`    ${kind === "invalid" ? "wrongly listed" : "missing"}: ${q.text} → "${q.samples[kind]}"`);
  }
}

if (require.main === module) main().catch((e) => { console.error(e.message); process.exit(1); });
module.exports = { parseGroups };
