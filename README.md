# opti-demo

POC for a word game: the player answers a question with 1–3 words, and Claude scores the answer by how **rare but still correct** it is. The point of the POC is to measure **real token usage and cost per answer** before scaling to ~20,000 players/day × 7 questions = **140,000 answers/day**.

No dependencies: just Node 18+.

## Run

```bash
cp .env.example .env        # put your ANTHROPIC_API_KEY in .env
npm start                   # http://localhost:3000
```

Without an API key the server runs in **mock mode** (random scores, estimated tokens), so you can try the UI and the pipeline for free.

## Price test

With the server running:

```bash
npm run test:price                                 # all models, side-by-side table
npm run test:price -- --model haiku,sonnet
npm run test:price -- --per-day 200000             # different daily volume
npm run test:price -- --cache-rate 0.5             # projection if 50% of answers hit the answer cache
npm run test:price -- --model opus --limit 60      # cheaper partial run
npm run test:price -- --samples rare               # only one sample type
```

The test sends every sample answer from the dataset (140 questions × 3 = 420 calls) through `POST /api/answer` and prints:

- judging accuracy (are common/rare answers valid and invalid answers rejected?) and average rarity per sample type
- the misjudged answers
- the real tokens, cost and latency
- a projection to 140,000 answers/day for Haiku, Sonnet and Opus, based on the **measured** average tokens

A full run of 420 answers costs roughly $0.01 on Haiku, $0.25 on Sonnet and $0.50 on Opus.

## Precomputed answer lists

Instead of one Claude call per answer, ask Claude **once per question** for ~150 valid answers with a rarity each:

```bash
npm run precompute                          # Opus 5.5, effort medium, all questions -> data/precomputed.json
npm run precompute -- --only g01q1 --count 50   # try one question first
```

The server scores answers found on the list locally for $0 (`"precomputed": true` in the response). An answer not on the list goes to a cheap model (the request's model, default Haiku) as a **classification**: which list entry does it mean (typo, plural, synonym, other language)? A match takes the rarity from the list; no match → the model judges validity and rarity itself. The test's `typo` sample (common answer with two letters swapped) exercises this path. Matching ignores case, diacritics, extra spaces and a trailing plural "s". The script prints its own cost and how many of the dataset's common/rare sample answers are on the lists (invalid ones should not be). `npm run test:price` then shows how many answers were `listed` and the resulting cost per answer. Set `PRECOMPUTED=off` to compare without it.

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

- `PROVIDER`: `anthropic` (default, needs `ANTHROPIC_API_KEY`) | `vertex` (Google Cloud Vertex AI, needs `GCP_PROJECT`, `gcloud auth login` and the Claude models enabled in Model Garden). `GCP_REGION`: `global` (same price as Anthropic) or a region like `europe-west1` (+10%).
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
