// USD per 1M tokens (standard API, prompts < 100K tokens). Update if Anthropic changes prices.
const MODELS = {
  haiku: { id: "claude-haiku-5-5", input: 0.1, output: 0.5 },
  sonnet: { id: "claude-sonnet-5-5", input: 2, output: 10 },
  opus: { id: "claude-opus-5-5", input: 4, output: 20 },
};

function costUSD(model, inputTokens, outputTokens) {
  const p = MODELS[model];
  return (inputTokens * p.input + outputTokens * p.output) / 1e6;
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
