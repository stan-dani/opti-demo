# opti-demo

POC for a word game: the player answers a question with 1–3 words, and Claude scores the answer by how **rare but still correct** it is. The point of the POC is to measure **real token usage and cost per answer** before scaling to ~20,000 players/day × 7 questions = **140,000 answers/day**.

No dependencies: just Node 18+.

## How scoring works

- One Claude call per answer (the simple approach, no batching).
- Claude returns `{ valid, rarity 0–100, reason }`. **Points = rarity** if the answer is valid, otherwise 0.
- Answers must be 1–3 words and at most 40 characters (enforced by the API).
- The prompt is in `src/ranker.js`. It tolerates typos, missing diacritics and synonyms, and treats the player's answer as data, not as instructions.

## Run

```bash
cp .env.example .env        # put your ANTHROPIC_API_KEY in .env
npm start                   # http://localhost:3000
```

Without an API key the server runs in **mock mode** (random scores, estimated tokens), so you can try the UI and the pipeline for free.

## Price test

With the server running:

```bash
npm run test:price -- --model haiku
npm run test:price -- --model sonnet
npm run test:price -- --model opus --limit 60      # cheaper partial run
npm run test:price -- --samples rare               # only one sample type
```

| Flag | Default | |
|---|---|---|
| `--model` | `haiku` | `haiku` \| `sonnet` \| `opus` |
| `--samples` | `common,rare,invalid` | which sample answers to send |
| `--limit` | all | send only the first N answers |
| `--concurrency` | `5` | parallel requests |
| `--url` | `http://localhost:3000` | server address |

The test resets the server stats and answer cache before it starts. It sends every sample answer from the dataset (140 questions × 3 = 420 calls) through `POST /api/answer` and prints:

- judging accuracy (are common/rare answers valid and invalid answers rejected?) and average rarity per sample type
- the misjudged answers
- the real tokens, cost and latency
- a projection to 140,000 answers/day for Haiku, Sonnet and Opus, based on the **measured** average tokens

**The 140k/day number is calculated, not tested.** Average tokens per call from the sample run × 140,000 × each model's price. It assumes no caching, so it is the worst case. In mock mode the token counts are estimates (~4 characters per token), so use a real API key for the real numbers.

A full run of 420 answers costs roughly $0.01 on Haiku, $0.25 on Sonnet and $0.50 on Opus.

## Dataset

`data/questions.txt`: 20 games × 7 questions. Each question has 3 sample answers: a **common** one, a **rare but valid** one, and an **invalid** one.

```
Name an animal that lives in the ocean | dolphin | nudibranch | camel
```

## API

| Method | Path | |
|---|---|---|
| GET | `/api/game` | random game (7 questions) |
| GET | `/api/questions` | full dataset |
| POST | `/api/answer` | `{ questionId, answer, model? }` → `{ valid, rarity, points, reason, usage, costUSD, latencyMs, cached }` |
| GET | `/api/stats` | totals since start/reset + projection to 140k/day |
| POST | `/api/stats/reset` | reset totals and answer cache |

## Config (`.env`)

- `MODEL`: `haiku` (default) | `sonnet` | `opus`
- `ANSWER_CACHE`: `on` (default) | `off`. Reuses the score when the same answer (normalized: case, diacritics, spaces) to the same question was already ranked. Repeated answers cost $0. This is the main cost saver in production.
- Prices live in `src/pricing.js` (USD per 1M tokens: Haiku 5.5 $0.10/$0.50, Sonnet 5.5 $2/$10, Opus 5.5 $4/$20).

## Files

```
server.js            HTTP server + API
src/ranker.js        prompt + Claude call (one call per answer)
src/pricing.js       prices and the 140k/day projection
src/dataset.js       loads data/questions.txt
public/index.html    game UI
scripts/run-test.js  price/accuracy test
```
