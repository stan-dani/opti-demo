// Minimal POC server: no dependencies, Node 18+.
// GET  /api/game            -> random game of 7 questions
// POST /api/answer          -> { questionId, answer, model? } => score + tokens + cost
// GET  /api/stats           -> totals and projection to 140k answers/day
// POST /api/stats/reset     -> reset totals
const http = require("http");
const fs = require("fs");
const path = require("path");
const { loadDataset } = require("./src/dataset");
const { MODELS, costUSD, project } = require("./src/pricing");
const { rankWithClaude, classifyAgainstList, rankMock } = require("./src/ranker");
const pre = require("./src/precomputed");

loadEnv();
const PORT = Number(process.env.PORT || 3000);
const DEFAULT_MODEL = process.env.MODEL || "haiku";
const VERTEX = process.env.PROVIDER === "vertex";
if (VERTEX && !process.env.GCP_PROJECT) throw new Error("PROVIDER=vertex needs GCP_PROJECT in .env");
const MOCK = !VERTEX && !process.env.ANTHROPIC_API_KEY;
const USE_CACHE = process.env.ANSWER_CACHE !== "off";
const USE_PRECOMPUTED = process.env.PRECOMPUTED !== "off";
let precomputed = pre.load(); // reloaded on /api/stats/reset, so a fresh precompute needs no restart

const games = loadDataset();
const questions = new Map(games.flat().map((q) => [q.id, q]));
const cache = new Map(); // `${model}|${questionId}|${normalized answer}` -> result
let stats = freshStats();

function freshStats() {
  return { answers: 0, llmCalls: 0, cacheHits: 0, precomputedHits: 0, inputTokens: 0, outputTokens: 0, costUSD: 0, byModel: {} };
}

async function handleAnswer(body) {
  const q = questions.get(body.questionId);
  if (!q) return [400, { error: "unknown questionId" }];
  const answer = String(body.answer || "").trim().replace(/\s+/g, " ");
  if (!answer || answer.length > 40 || answer.split(" ").length > 3)
    return [400, { error: "answer must be 1-3 words, max 40 characters" }];
  const model = body.model || DEFAULT_MODEL;
  if (!MODELS[model]) return [400, { error: `model must be one of ${Object.keys(MODELS)}` }];

  stats.answers++;
  const hit = USE_PRECOMPUTED ? pre.lookup(precomputed, q.id, answer) : null;
  if (hit) {
    stats.precomputedHits++;
    return [200, { questionId: q.id, answer, model, valid: true, rarity: hit.rarity, points: hit.rarity,
      reason: hit.fuzzy ? `close to "${hit.entry}"` : "on precomputed list", matched: hit.entry,
      precomputed: true, cached: false, costUSD: 0 }];
  }

  // Same key as the list (case, accents, punctuation, article, plural "s" ignored). Mostly catches
  // repeated invalid answers now: valid ones get learned into the list below and match fuzzily.
  const key = `${model}|${q.id}|${pre.key(answer)}`;
  if (USE_CACHE && cache.has(key)) {
    stats.cacheHits++;
    return [200, { ...cache.get(key), cached: true, costUSD: 0 }];
  }

  const t0 = Date.now();
  // Question has a precomputed list: the model only classifies the answer against it (typo/synonym/new answer).
  // No list: the model scores the answer from scratch.
  const list = USE_PRECOMPUTED && precomputed.questions[q.id]?.answers;
  const r = MOCK ? rankMock({ question: q.text, answer })
    : list ? await classifyAgainstList({ question: q.text, answer, list, model })
    : await rankWithClaude({ question: q.text, answer, model });
  const cost = costUSD(model, r.usage.input, r.usage.output);

  stats.llmCalls++;
  stats.inputTokens += r.usage.input;
  stats.outputTokens += r.usage.output;
  stats.costUSD += cost;
  const bm = (stats.byModel[model] ||= { calls: 0, inputTokens: 0, outputTokens: 0, costUSD: 0 });
  bm.calls++; bm.inputTokens += r.usage.input; bm.outputTokens += r.usage.output; bm.costUSD += cost;

  const result = { questionId: q.id, answer, model, mock: MOCK, valid: r.valid, rarity: r.rarity, points: r.rarity, reason: r.reason, matched: r.matched, usage: r.usage };
  if (USE_CACHE) cache.set(key, result);
  // ponytail: learned answers live in memory only, lost on restart. Persist (DB/Redis or precomputed.json) for production.
  if (list && r.valid) pre.learn(precomputed, q.id, answer, r.rarity);
  return [200, { ...result, cached: false, costUSD: cost, latencyMs: Date.now() - t0 }];
}

function statsView() {
  const n = stats.llmCalls || 1;
  const avgIn = stats.inputTokens / n, avgOut = stats.outputTokens / n;
  return {
    ...stats,
    mock: MOCK,
    avgInputTokens: Math.round(avgIn),
    avgOutputTokens: Math.round(avgOut),
    cacheHitRate: stats.answers ? stats.cacheHits / stats.answers : 0,
    projection140kPerDay: stats.llmCalls ? project(avgIn, avgOut) : null,
  };
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, "http://x");
    if (req.method === "GET" && url.pathname === "/api/game") {
      const g = games[Math.floor(Math.random() * games.length)];
      return send(res, 200, { game: g[0].game, questions: g.map(({ id, text }) => ({ id, text })) });
    }
    if (req.method === "GET" && url.pathname === "/api/questions") return send(res, 200, games);
    if (req.method === "POST" && url.pathname === "/api/answer") {
      const [code, body] = await handleAnswer(await readJson(req));
      return send(res, code, body);
    }
    if (req.method === "GET" && url.pathname === "/api/stats") return send(res, 200, statsView());
    if (req.method === "POST" && url.pathname === "/api/stats/reset") { stats = freshStats(); cache.clear(); precomputed = pre.load(); return send(res, 200, { ok: true }); }
    if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/index.html")) {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      return res.end(fs.readFileSync(path.join(__dirname, "public", "index.html")));
    }
    send(res, 404, { error: "not found" });
  } catch (e) {
    console.error(e);
    send(res, 500, { error: e.message });
  }
});

function send(res, code, obj) {
  res.writeHead(code, { "content-type": "application/json" });
  res.end(JSON.stringify(obj));
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let d = "";
    req.on("data", (c) => { d += c; if (d.length > 10000) req.destroy(); });
    req.on("end", () => { try { resolve(d ? JSON.parse(d) : {}); } catch { reject(new Error("invalid JSON")); } });
  });
}

function loadEnv() {
  const p = path.join(__dirname, ".env");
  if (!fs.existsSync(p)) return;
  for (const line of fs.readFileSync(p, "utf8").split("\n")) {
    const m = line.match(/^\s*([A-Z_]+)\s*=\s*(.*)\s*$/);
    if (m && !(m[1] in process.env)) process.env[m[1]] = m[2];
  }
}

server.listen(PORT, () => {
  console.log(`opti-demo on http://localhost:${PORT}  model=${DEFAULT_MODEL}  ${MOCK ? "MOCK MODE (no ANTHROPIC_API_KEY)" : VERTEX ? `Vertex AI (${process.env.GCP_PROJECT}, ${process.env.GCP_REGION || "global"})` : "live Claude API"}  cache=${USE_CACHE ? "on" : "off"}  precomputed=${USE_PRECOMPUTED ? `${Object.keys(precomputed.questions).length} questions` : "off"}`);
});
