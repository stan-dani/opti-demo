// USD per 1M tokens (standard API, global endpoint, short prompts). Update when prices change.
// Claude: `params` = extra request fields. 5.5 models think by default (thinking tokens are billed as output),
// so turn thinking off where the model allows it. Opus 5.5 can't disable thinking: lowest effort instead.
// Gemini (always via Vertex AI, needs GCP_PROJECT, no access form): `thinkingLevel` = default thinking level
// (billed as output too); an explicit effort (precompute --effort) overrides it.
const MODELS = {
  haiku: { id: "claude-haiku-5-5", input: 0.1, output: 0.5, params: { thinking: { type: "disabled" } } },
  sonnet: { id: "claude-sonnet-5-5", input: 2, output: 10, params: { thinking: { type: "between_tools" } } },
  opus: { id: "claude-opus-5-5", input: 4, output: 20, params: { output_config: { effort: "low" } } },
  "gemini-flash-lite": { api: "gemini", id: "gemini-3.1-flash-lite", input: 0.25, output: 1.5, thinkingLevel: "MINIMAL" },
  // ponytail: promo price through 2026-12-31, then $1.50 / $7.50
  "gemini-flash": { api: "gemini", id: "gemini-3.8-flash", input: 0.75, output: 3.75, thinkingLevel: "LOW" },
  "gemini-pro": { api: "gemini", id: "gemini-3.1-pro-preview", input: 2, output: 12, thinkingLevel: "LOW" },
};
const CLAUDE_MODELS = Object.keys(MODELS).filter((m) => MODELS[m].api !== "gemini");

// Vertex AI global endpoint = list price; regional endpoints are +10% (Claude and Gemini alike).
const onVertex = (model) => MODELS[model].api === "gemini" || process.env.PROVIDER === "vertex";
const regionalMarkup = (model) => (onVertex(model) && (process.env.GCP_REGION || "global") !== "global" ? 1.1 : 1);

// ponytail: ignores prompt-cache discounts; our prompts (~700 tokens) are below the cacheable minimum anyway.
function costUSD(model, inputTokens, outputTokens) {
  const p = MODELS[model];
  return ((inputTokens * p.input + outputTokens * p.output) / 1e6) * regionalMarkup(model);
}

module.exports = { MODELS, CLAUDE_MODELS, costUSD };
