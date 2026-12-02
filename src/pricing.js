// USD per 1M tokens (standard API, prompts < 100K tokens). Update if Anthropic changes prices.
// `params`: extra request fields. 5.5 models think by default (thinking tokens are billed as output),
// so turn thinking off where the model allows it. Opus 5.5 can't disable thinking: lowest effort instead.
const MODELS = {
  haiku: { id: "claude-haiku-5-5", input: 0.1, output: 0.5, params: { thinking: { type: "disabled" } } },
  sonnet: { id: "claude-sonnet-5-5", input: 2, output: 10, params: { thinking: { type: "between_tools" } } },
  opus: { id: "claude-opus-5-5", input: 4, output: 20, params: { output_config: { effort: "low" } } },
};

// Vertex AI global endpoint = same prices as Anthropic; regional endpoints are +10%.
const regionalMarkup = () =>
  process.env.PROVIDER === "vertex" && (process.env.GCP_REGION || "global") !== "global" ? 1.1 : 1;

function costUSD(model, inputTokens, outputTokens) {
  const p = MODELS[model];
  return ((inputTokens * p.input + outputTokens * p.output) / 1e6) * regionalMarkup();
}

// Project the measured average tokens per call to N calls/day for every model.
function project(avgIn, avgOut, callsPerDay = 140000) {
  const out = {};
  for (const m of Object.keys(MODELS)) {
    const day = costUSD(m, avgIn * callsPerDay, avgOut * callsPerDay);
    out[m] = { perDay: round(day), perMonth: round(day * 30) };
  }
  return out;
}

const round = (n) => Math.round(n * 100) / 100;

module.exports = { MODELS, costUSD, project };
