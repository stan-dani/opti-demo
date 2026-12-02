// Precomputed answer lists: data/precomputed.json, written by scripts/precompute.js.
// { questions: { [questionId]: { model, answers: { [key]: rarity }, usage, costUSD } } }
const fs = require("fs");
const path = require("path");

const FILE = path.join(__dirname, "..", "data", "precomputed.json");

const normalize = (s) => s.toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/\s+/g, " ").trim();

// Same key for the list and the player's answer: normalized, leading article dropped, naive plural folding
// ("the Dolphins" -> "dolphin"). Irregular plurals (mice/mouse) are left to fuzzy match or the classifier.
const key = (s) => {
  const n = normalize(s).replace(/[^\p{L}\p{N} ]/gu, "").replace(/^(the|a|an) /, "").trim();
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
// ponytail: a 1-letter typo can still hit a different real word ("moose" -> "mouse") when only one of them
// is on the list; ambiguous matches (two entries equally close) are rejected and go to the classifier.
const maxTypos = (n) => (n >= 8 ? 2 : n >= 5 ? 1 : 0);

function load() {
  return fs.existsSync(FILE) ? JSON.parse(fs.readFileSync(FILE, "utf8")) : { questions: {} };
}

function save(data) {
  fs.writeFileSync(FILE, JSON.stringify(data, null, 1));
}

// Finds the answer on the question's list: exact key first, then the single closest entry within maxTypos.
// Returns { rarity, entry, fuzzy } or null.
function lookup(data, questionId, answer) {
  const list = data.questions[questionId]?.answers;
  if (!list) return null;
  const k = key(answer);
  if (k in list) return { rarity: list[k], entry: k, fuzzy: false };
  const max = maxTypos(k.length);
  let best = null, bestD = Infinity, tie = false;
  for (const e of Object.keys(list)) {
    if (!max || Math.abs(e.length - k.length) > max) continue;
    const dist = editDistance(k, e);
    if (dist < bestD) { best = e; bestD = dist; tie = false; } else if (dist === bestD) tie = true;
  }
  return best !== null && bestD <= max && !tie ? { rarity: list[best], entry: best, fuzzy: true } : null;
}

// Adds an answer the model judged valid to the in-memory list, so its later typos/variants match for $0.
function learn(data, questionId, answer, rarity) {
  const list = data.questions[questionId]?.answers;
  if (list && !(key(answer) in list)) list[key(answer)] = rarity;
}

module.exports = { FILE, normalize, key, load, save, lookup, learn, editDistance };

if (require.main === module) {
  const assert = require("assert");
  assert.equal(key("Dolphins"), "dolphin");
  assert.equal(key("Ježek"), "jezek");
  assert.equal(key("glass"), "glass");
  assert.equal(key("bus"), "bus");
  assert.equal(key("The Dolphins!"), "dolphin");
  assert.equal(editDistance("dolphin", "dlophin"), 1); // swapped neighbours
  assert.equal(editDistance("kitten", "sitting"), 3);
  const d = { questions: { q1: { answers: { dolphin: 5, "sea otter": 0, tuna: 10, horse: 3, house: 40, cat: 1, nudibranch: 90 } } } };
  const r = (a) => lookup(d, "q1", a);
  assert.deepEqual(r(" DOLPHINS "), { rarity: 5, entry: "dolphin", fuzzy: false });
  assert.equal(r("Sea  Otters").rarity, 0);         // rarity 0 is a hit, not a miss
  assert.deepEqual(r("dlophin"), { rarity: 5, entry: "dolphin", fuzzy: true });
  assert.equal(r("nudibrnach").entry, "nudibranch"); // long word: up to 2 typos
  assert.equal(r("nudibrnahc").entry, "nudibranch");
  assert.equal(r("tunaa").entry, "tuna");           // 5 letters: 1 typo ok
  assert.equal(r("hoose"), null);                   // equally close to horse and house: ambiguous
  assert.equal(r("bat"), null);                     // short words: no typos
  assert.equal(r("camel"), null);
  assert.equal(lookup(d, "q2", "dolphin"), null);
  learn(d, "q1", "Orcas", 60);
  assert.equal(r("orca").rarity, 60);
  assert.equal(r("orcaa").rarity, 60);            // learned entries match fuzzily too
  console.log("precomputed.js ok");
}
