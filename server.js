// Minimal POC server: no dependencies, Node 18+.
// GET  /api/game            -> random game of 7 questions
// POST /api/answer          -> { questionId, answer, model? } => score + tokens + cost
// GET  /api/models          -> model names + default (MODEL in .env)
// GET  /api/stats           -> answers by source, LLM calls, tokens, cost
// POST /api/stats/reset     -> reset totals
const http = require("http");
const fs = require("fs");
const path = require("path");
const { loadDataset } = require("./src/dataset");
const { MODELS, costUSD } = require("./src/pricing");
const { classify, classifyMock } = require("./src/ranker");
const pre = require("./src/precomputed");

loadEnv();
const PORT = Number(process.env.PORT || 3000);
const DEFAULT_MODEL = process.env.MODEL || "haiku"; // model that judges unknown answers
const VERTEX = process.env.PROVIDER === "vertex";
if (VERTEX && !process.env.GCP_PROJECT) throw new Error("PROVIDER=vertex needs GCP_PROJECT in .env");
// Mock only when there are no credentials at all. Claude models follow PROVIDER; Gemini models always use Vertex.
const MOCK = !VERTEX && !process.env.ANTHROPIC_API_KEY && !process.env.GCP_PROJECT;
const USE_PRECOMPUTED = process.env.PRECOMPUTED !== "off";

const games = loadDataset();
const questions = new Map(games.flat().map((q) => [q.id, q]));
// Alias tables: precomputed groups + answers learned from the LLM. Reloaded on /api/stats/reset,
// which also drops learned answers (so every test run starts the same).
// ponytail: learned answers live in memory only, lost on restart. Persist them (DB/Redis) for production.
const loadTables = () => (USE_PRECOMPUTED ? pre.load() : { questions: {} });
let tables = loadTables();
const inflight = new Map(); // `${questionId}|${key}` -> pending LLM verdict, so simultaneous duplicates make one call
let stats = freshStats();

function freshStats() {
  return {
    answers: 0, bySource: { list: 0, fuzzy: 0, learned: 0, waited: 0, llm: 0 },
    llmCalls: 0, retries: 0, errors: 0, inputTokens: 0, outputTokens: 0, costUSD: 0, byModel: {},
  };
}

// Flow: normalize -> alias table (exact, then fuzzy) -> unknown: LLM verdict -> learn it as an alias.
async function handleAnswer(body) {
  const q = questions.get(body.questionId);
  if (!q) return [400, { error: "unknown questionId" }];
  const answer = String(body.answer || "").trim().replace(/\s+/g, " ");
  if (!answer || answer.length > 40 || answer.split(" ").length > 3)
    return [400, { error: "answer must be 1-3 words, max 40 characters" }];
  const model = body.model || DEFAULT_MODEL;
  if (!MODELS[model]) return [400, { error: `model must be one of ${Object.keys(MODELS)}` }];

  stats.answers++;
  const base = { questionId: q.id, answer, model, mock: MOCK };
  const hit = pre.lookup(tables, q.id, answer);
  if (hit) {
    stats.bySource[hit.source]++;
    return [200, view(base, hit, 0)];
  }

  const k = `${q.id}|${pre.key(answer)}`;
  if (inflight.has(k)) {
    stats.bySource.waited++;
    return [200, view(base, { ...(await inflight.get(k)).result, source: "waited" }, 0)];
  }
  const pending = judge(q, answer, model).finally(() => inflight.delete(k));
  inflight.set(k, pending);
  const r = await pending;
  return [200, { ...view(base, r.result, r.cost), usage: r.usage, latencyMs: r.latencyMs }];
}

async function judge(q, answer, model) {
  const t0 = Date.now();
  // "name | rarity", most common first; variants are matched in code. Rarities anchor the model's scale for new answers.
  const known = Object.values(pre.table(tables, q.id).groups).sort((a, b) => a.rarity - b.rarity).map((g) => `${g.name} | ${g.rarity}`);
  const v = MOCK ? classifyMock({ question: q.text, answer, known }) : await classify({ question: q.text, answer, known, model });
  const cost = costUSD(model, v.usage.input, v.usage.output);

  stats.bySource.llm++;
  stats.llmCalls++;
  stats.retries += (v.attempts || 1) - 1;
  stats.inputTokens += v.usage.input;
  stats.outputTokens += v.usage.output;
  stats.costUSD += cost;
  const bm = (stats.byModel[model] ||= { calls: 0, inputTokens: 0, outputTokens: 0, costUSD: 0 });
  bm.calls++; bm.inputTokens += v.usage.input; bm.outputTokens += v.usage.output; bm.costUSD += cost;

  const out = { cost, usage: v.usage, latencyMs: Date.now() - t0 };
  if (v.error) { // unparseable: score 0 now, but don't learn it, so the next player gets a fresh verdict
    stats.errors++;
    return { ...out, result: { valid: false, rarity: 0, canonical: null, source: "llm", reason: v.error } };
  }
  pre.learn(tables, q.id, answer, v);
  // rarity from the group; reason = the model's few words on why (shown in the UI, not stored)
  return { ...out, result: { ...pre.lookup(tables, q.id, answer), source: "llm", ...(v.reason && { reason: v.reason }) } };
}

// Games whose 7 questions all have a precomputed list; all games if none do (or PRECOMPUTED=off).
function playableGames() {
  const ready = games.filter((g) => g.every((q) => tables.questions[q.id]?.model));
  return ready.length ? ready : games;
}

const view = (base, r, cost) => ({
  ...base, valid: r.valid, rarity: r.rarity, points: r.rarity, canonical: r.name, newGroup: r.newGroup, source: r.source,
  ...(r.reason && { reason: r.reason }), costUSD: cost,
});

function statsView() {
  const n = stats.llmCalls || 1;
  const avgIn = stats.inputTokens / n, avgOut = stats.outputTokens / n;
  return {
    ...stats,
    mock: MOCK,
    avgInputTokens: Math.round(avgIn),
    avgOutputTokens: Math.round(avgOut),
    llmRate: stats.answers ? stats.llmCalls / stats.answers : 0, // share of answers that cost an LLM call
  };
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, "http://x");
    if (req.method === "GET" && url.pathname === "/api/game") {
      const ready = playableGames();
      const g = ready[Math.floor(Math.random() * ready.length)];
      return send(res, 200, { game: g[0].game, questions: g.map(({ id, text }) => ({ id, text })) });
    }
    if (req.method === "GET" && url.pathname === "/api/questions") return send(res, 200, games);
    if (req.method === "GET" && url.pathname === "/api/models") return send(res, 200, { models: Object.keys(MODELS), default: DEFAULT_MODEL });
    if (req.method === "POST" && url.pathname === "/api/answer") {
      const [code, body] = await handleAnswer(await readJson(req));
      return send(res, code, body);
    }
    if (req.method === "GET" && url.pathname === "/api/stats") return send(res, 200, statsView());
    if (req.method === "POST" && url.pathname === "/api/stats/reset") { stats = freshStats(); tables = loadTables(); return send(res, 200, { ok: true }); }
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
    const m = line.match(/^\s*([A-Z_]+)\s*=\s*(.*?)\s*(?:\s#.*)?$/); // drops trailing "  # comment"
    if (m && !(m[1] in process.env)) process.env[m[1]] = m[2];
  }
}

server.listen(PORT, () => {
  console.log(`opti-demo on http://localhost:${PORT}  model=${DEFAULT_MODEL}  ${MOCK ? "MOCK MODE (no ANTHROPIC_API_KEY or GCP_PROJECT)" : `Claude via ${VERTEX ? "Vertex AI" : "Anthropic API"}${process.env.GCP_PROJECT ? `, Gemini via Vertex AI (${process.env.GCP_PROJECT}, ${process.env.GCP_REGION || "global"})` : ""}`}  precomputed=${USE_PRECOMPUTED ? `${Object.keys(tables.questions).length} questions, playable games: ${playableGames().map((g) => g[0].game).join(",")}` : "off"}`);
});
