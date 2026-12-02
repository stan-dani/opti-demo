// Answer table per question: data/precomputed.json (written by scripts/precompute.js) + answers learned at runtime.
//
// questions[id] = {
//   question, model, usage, costUSD,                      // from precompute
//   groups:  { [canonical]: { name, rarity, variants: [] } }, // one group = one answer and its variants
//   aliases: { [key]: canonical },                         // precomputed: canonical names + variants
//   learned: { [key]: canonical | INVALID },               // runtime: what the LLM decided, memory only
// }
// canonical = key(name), used for matching only ("octopus" -> "octopu"); show `name` to players.
const fs = require("fs");
const path = require("path");

const FILE = path.join(__dirname, "..", "data", "precomputed.json");
const INVALID = "#invalid";

const normalize = (s) => s.toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/\s+/g, " ").trim();

// Same key for list entries and player answers: normalized, punctuation and leading article dropped,
// naive plural folding ("the Dolphins!" -> "dolphin"). Irregular plurals are left to fuzzy match or the LLM.
const key = (s) => {
  const n = normalize(String(s)).replace(/[^\p{L}\p{N} ]/gu, "").replace(/\s+/g, " ").replace(/^(the|a|an) /, "").trim();
  return n.length > 3 && n.endsWith("s") && !n.endsWith("ss") ? n.slice(0, -1) : n;
};

// Damerau-Levenshtein (optimal string alignment): wrong, missing or extra letter, swapped neighbours = 1 each.
function editDistance(a, b) {
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++)
    for (let j = 1; j <= b.length; j++) {
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1);
    }
  return d[a.length][b.length];
}

// Typos allowed by answer length. Short words get none: "cat"/"bat" are different answers.
// ponytail: a 1-letter typo can still hit a different real word ("moose" -> "mouse") when only one of them is
// known; matches equally close to two different answers are rejected and go to the LLM.
const maxTypos = (n) => (n >= 8 ? 2 : n >= 5 ? 1 : 0);

const load = () => (fs.existsSync(FILE) ? JSON.parse(fs.readFileSync(FILE, "utf8")) : { questions: {} });
const save = (data) => fs.writeFileSync(FILE, JSON.stringify(data, null, 1));

// The question's table, created empty for questions that were never precomputed.
function table(data, questionId) {
  const q = (data.questions[questionId] ||= { groups: {}, aliases: {} });
  q.learned ||= {};
  return q;
}

// Turns precompute groups [{ name, variants, rarity }] into { groups, aliases }. First group wins a shared variant.
function buildGroups(list) {
  const groups = {}, aliases = {};
  for (const g of list) {
    const c = key(g.name);
    if (!c || groups[c] || aliases[c]) continue;
    groups[c] = { name: g.name, rarity: g.rarity, variants: g.variants };
    for (const v of [g.name, ...g.variants]) if (key(v) && !(key(v) in aliases)) aliases[key(v)] = c;
  }
  return { groups, aliases };
}

const result = (q, canonical, source, fuzzy = false) =>
  canonical === INVALID
    ? { valid: false, rarity: 0, canonical: null, name: null, source }
    : { valid: true, rarity: q.groups[canonical].rarity, canonical, name: q.groups[canonical].name ?? canonical, source, fuzzy,
        newGroup: !!q.groups[canonical].learned }; // created by the LLM during play, not by the precompute

// Exact alias (precomputed or learned), then the single closest valid alias within maxTypos.
// Returns { valid, rarity, canonical, source: "list" | "learned" | "fuzzy" } or null (unknown: ask the LLM).
function lookup(data, questionId, answer) {
  const q = table(data, questionId);
  const k = key(answer);
  if (k in q.aliases) return result(q, q.aliases[k], "list");
  if (k in q.learned) return result(q, q.learned[k], "learned");

  const max = maxTypos(k.length);
  if (!max) return null;
  let bestD = Infinity, targets = new Set();
  for (const [alias, c] of [...Object.entries(q.aliases), ...Object.entries(q.learned)]) {
    if (c === INVALID || Math.abs(alias.length - k.length) > max) continue; // never fuzzy-match into "invalid"
    const dist = editDistance(k, alias);
    if (dist < bestD) { bestD = dist; targets = new Set([c]); } else if (dist === bestD) targets.add(c);
  }
  return bestD <= max && targets.size === 1 ? result(q, [...targets][0], "fuzzy", true) : null;
}

// Stores the LLM's verdict as an alias, so the next player with this answer (or a typo of it) costs $0.
// verdict: { valid: false } | { valid: true, canonical, rarity } — a new canonical becomes a new group.
function learn(data, questionId, answer, verdict) {
  const q = table(data, questionId);
  if (!verdict.valid) { q.learned[key(answer)] = INVALID; return; }
  let c = key(verdict.canonical || answer);
  const known = q.aliases[c] ?? q.learned[c];               // canonical given as a variant: join that group
  if (known && known !== INVALID) c = known;
  if (!q.groups[c]) q.groups[c] = { name: verdict.name || verdict.canonical || answer, rarity: verdict.rarity, variants: [], learned: true };
  if (!(c in q.aliases)) q.learned[c] = c;
  if (!(key(answer) in q.aliases)) q.learned[key(answer)] = c;
}

// ~n groups spread evenly over the rarity scale (most common .. rarest), as "name rarity" examples for the
// judging model. Lets it rate a new answer on the precompute's scale without sending the whole list.
function anchors(data, questionId, n = 25) {
  const g = Object.values(table(data, questionId).groups).sort((a, b) => a.rarity - b.rarity);
  if (g.length <= n) return g;
  return [...new Set(Array.from({ length: n }, (_, i) => Math.round((i * (g.length - 1)) / (n - 1))))].map((i) => g[i]);
}

module.exports = { FILE, INVALID, normalize, key, editDistance, load, save, table, buildGroups, lookup, learn, anchors };

if (require.main === module) {
  const assert = require("assert");
  assert.equal(key("Dolphins"), "dolphin");
  assert.equal(key("The Dolphins!"), "dolphin");
  assert.equal(key("Ježek"), "jezek");
  assert.equal(key("glass"), "glass");
  assert.equal(key("bus"), "bus");
  assert.equal(editDistance("dolphin", "dlophin"), 1);
  assert.equal(editDistance("kitten", "sitting"), 3);

  const data = { questions: { q1: buildGroups([
    { name: "dolphin", variants: ["delfín", "bottlenose dolphin"], rarity: 5 },
    { name: "orca", variants: ["killer whale", "kosatka"], rarity: 40 },
    { name: "sea otter", variants: [], rarity: 0 },
    { name: "tuna", variants: [], rarity: 10 },
    { name: "horse", variants: [], rarity: 3 },   // not ocean animals, only here to test ambiguity
    { name: "house", variants: [], rarity: 4 },
    { name: "nudibranch", variants: ["sea slug"], rarity: 90 },
    { name: "Orcas", variants: [], rarity: 99 },  // duplicate of "orca": ignored
    { name: "octopus", variants: ["chobotnice"], rarity: 5 },
  ]) } };
  const r = (a) => lookup(data, "q1", a);
  assert.deepEqual(r(" DOLPHINS "), { valid: true, rarity: 5, canonical: "dolphin", name: "dolphin", source: "list", fuzzy: false, newGroup: false });
  assert.equal(r("Delfin").canonical, "dolphin");          // variant, accent-insensitive
  assert.equal(r("killer whales").canonical, "orca");      // variant + plural
  assert.equal(r("orcas").rarity, 40);                     // duplicate group did not overwrite
  assert.equal(r("octopuses").canonical, "octopu");        // matching key...
  assert.equal(r("Chobotnice").name, "octopus");           // ...but players see the real name
  assert.equal(r("Sea  Otters").rarity, 0);                // rarity 0 is a hit
  assert.deepEqual(r("dlophin"), { valid: true, rarity: 5, canonical: "dolphin", name: "dolphin", source: "fuzzy", fuzzy: true, newGroup: false });
  assert.equal(r("kilelr whale").canonical, "orca");       // typo in a variant
  assert.equal(r("nudibrnahc").canonical, "nudibranch");   // long word: 2 typos
  assert.equal(r("tunaa").canonical, "tuna");
  assert.equal(r("hoose"), null);                          // as close to horse as to house
  assert.equal(r("bat"), null);                            // short: no typos
  assert.equal(r("camel"), null);
  assert.equal(lookup(data, "q2", "dolphin"), null);       // question without a list

  learn(data, "q1", "Camel", { valid: false });
  assert.deepEqual(r("camels"), { valid: false, rarity: 0, canonical: null, name: null, source: "learned" });
  assert.equal(r("cmael"), null);                          // typos never fuzzy-match an invalid answer
  learn(data, "q1", "vaquitas", { valid: true, canonical: "vaquita", name: "Vaquita", rarity: 95 });
  assert.equal(r("vaquita").name, "Vaquita");
  assert.equal(r("vaquita").newGroup, true);                // LLM created this group
  assert.equal(r("killer whale").newGroup, false);
  assert.equal(r("vaquita").source, "learned");
  assert.equal(r("vakuita").canonical, "vaquita");         // fuzzy on learned answers too
  learn(data, "q1", "grampus", { valid: true, canonical: "orca", rarity: 70 });
  assert.equal(r("grampus").rarity, 40);                   // joins the existing group, keeps its rarity
  learn(data, "q1", "blackfish", { valid: true, canonical: "killer whale", rarity: 70 });
  assert.equal(r("blackfish").canonical, "orca");          // canonical given as a variant -> orca group
  assert.equal(data.questions.q1.groups["killer whale"], undefined);
  learn(data, "q2", "dolphin", { valid: true, canonical: "dolphin", rarity: 8 });
  assert.equal(lookup(data, "q2", "Dolphins").rarity, 8);  // works without a precomputed list
  const big = { questions: { q: buildGroups(Array.from({ length: 100 }, (_, i) => ({ name: `a${i}`, variants: [], rarity: i }))) } };
  const an = anchors(big, "q", 25);
  assert.equal(an.length, 25);
  assert.equal(an[0].rarity, 0); assert.equal(an[24].rarity, 99);    // covers both ends of the scale
  assert.ok(an.every((x, i) => i === 0 || x.rarity > an[i - 1].rarity)); // sorted, no duplicates
  assert.equal(anchors(data, "q1", 25).length, Object.keys(data.questions.q1.groups).length); // small list: all
  assert.deepEqual(anchors(data, "q9"), []);                         // no list yet
  console.log("precomputed.js ok");
}
