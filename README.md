# opti-demo

POC for a word game: the player answers a question with 1–3 words and gets points for answers that are **correct but rare**. The goal is to score ≈20,000 players/day × 7 questions = **140,000 answers/day** for about **$1/day** instead of paying an LLM call per answer.

No dependencies: Node 21.7+.

## How an answer is scored

Once a day, Opus builds an answer table per question. During the day, most answers are resolved in code for $0; only answers nobody has typed before go to a cheap model, and its verdict is remembered.

```
DAILY, per question (Opus 5.5, ~$0.09/question)
  npm run precompute  ->  groups: every valid answer with its variants and a rarity (max 150 groups)
                          orca;killer whale,kosatka,grampus;40
                          dolphin;delfin,bottlenose dolphin;5
                      ->  alias table: every name and variant -> its group

PER ANSWER
  player answer "Kosatky "
    │
    1. normalize (code, $0)            lowercase, no accents/punctuation, no leading the/a/an, plural "s" off -> "kosatka"
    │
    2. alias table (code, $0, ~1 ms)
    │    exact alias (list or learned)  -> group "orca", rarity 40              source: list / learned
    │    fuzzy: 1 typo (5–7 letters),     "kosatak" -> "kosatka" -> orca         source: fuzzy
    │           2 typos (8+), none (1–4); ambiguous (two groups equally close) -> no match
    │
    │  not found
    3. same answer already being judged?  wait for that call instead of a new one   source: waited
    │
    4. cheap LLM (Haiku 5.5, ~$0.00008)  gets the question, the canonical names (not variants) and the answer
    │    {"match": "orca"}                                         -> joins that group, rarity from the list
    │    {"match": null, "valid": true, "canonical": "vaquita", "rarity": 95}  -> new group
    │    {"match": null, "valid": false}                           -> invalid
    │                                                                                      source: llm
    5. learn: save the answer as an alias (valid or invalid)
             -> the next player with this answer, or a typo of it, is resolved at step 2 for $0
```

Points = the group's rarity (0–100). All variants of one answer get the same score, set by Opus, which sees the whole list at once. Haiku only matches answers to that list, and judges answers that are not on it.

### Cost at 140,000 answers/day

Estimated, not measured. `npm run precompute` and `npm run test:price` print the real numbers.

| | Calculation | Per day |
|---|---|---|
| Opus lists, 7 questions | 7 × (400 in × $4/M + ≈4,250 out × $20/M) | ≈$0.61 |
| Haiku on unknown answers, 5% of answers | 7,000 × (≈700 in × $0.10/M + ≈20 out × $0.50/M) | ≈$0.56 |
| **Total** | | **≈$1.17 (≈$35/month)** |

The unknown share (miss rate) is the big unknown: 2% gives ≈$0.83/day, 15% gives ≈$2.29/day, 30% (first day, nothing learned yet) gives ≈$3.97/day. For comparison, Haiku scoring every answer costs ≈$5.74/day and Opus ≈$230/day.

### Measured: Gemini on Vertex AI (2026-12-02)

Lists by Gemini 3.1 Pro (`npm run precompute -- --model gemini-pro`), unknown answers judged by Gemini 3.1 Flash-Lite. Game 1 (7 questions), strict rule, 42 sample answers: `npm run test:price -- --model gemini-flash-lite --limit 42`.

| Sample | Judged correctly | Avg rarity | Resolved by |
|---|---|---|---|
| common | 7/7 valid | 0.7 | list 7 |
| rare | 7/7 valid | 73.6 | list 4, llm 3 |
| invalid | 7/7 invalid | 0.0 | llm 7 |
| typo | 7/7 valid | 0.7 | fuzzy 3, list 3, llm 1 |
| synonym (Czech or other word) | 7/7 valid | 0.7 | list 7 |
| unlisted (valid, not on the list) | 6/6 valid | 87.5 | llm 4, list 2 |

1 answer (`kemari`) timed out after 3 attempts, so 41 of 42 got a verdict, all correct.

| | Measured |
|---|---|
| Lists (Gemini 3.1 Pro) | $0.038 per question, **$0.27/day** for 7 questions |
| Judging call (Gemini 3.1 Flash-Lite) | 660 in / 31 out tokens, **$0.000211 per call** |
| Latency of a judging call | p50 1.4 s, p95 6.7 s (answers from the list: instant) |
| **Projection, 140,000 answers/day, 5% reach the LLM** | **$1.48 judging + $0.27 lists = $1.74/day ≈ $52/month** |

How the cost per call moved while tuning the judging prompt:

| Judging prompt | Tokens in / out | Cost per call | Per month (5% miss rate) |
|---|---|---|---|
| Known answer names only | 554 / 11 | $0.000155 | ≈$42 |
| Names + every rarity (reverted) | 1,225 / 23 | $0.000341 | ≈$81 |
| Names + English/Czech rule + strict rule + `reason` (current) | 660 / 31 | $0.000211 | ≈$52 |

The `reason` field adds ≈20 output tokens per call (≈$6/month); drop it once the verdicts are trusted. The 5% miss rate is an assumption until real players are measured (`llmRate` in `/api/stats`).

### Players at the same time

Players typing the **same** new answer at the same moment cause one LLM call (step 3). Batching **different** new answers into one call would only save the repeated prompt prefix. At ≈7,000 calls/day (≈0.1/s on average) a batch window rarely catches more than one answer, so it is not built. Prompt caching of the question + list prefix gives the same saving without the added latency, once the list is long enough to be cached.

### Not done yet

- **Persistence**: learned aliases live in memory and are lost on restart. Production needs a DB or Redis (`question, alias -> group | invalid`).
- **Real rarity**: blend the Opus rarity with how many players actually gave each answer, once a question has enough answers.
- Fuzzy matching can confuse two real words one letter apart when only one is known (`moose` -> `mouse`).

### Backlog

- **Second game: distance between answers** (hot/cold). Show how close a typed word is to a target, e.g. the rarest group. Use embeddings rather than Opus: Opus can't give all ≈11,000 pairwise distances between 150 groups consistently, and it has no distance for words that aren't on the list. Plan: embed the groups once a day (Vertex text embeddings, ≈$0.000025 per 1,000 characters), embed each guess, cosine similarity in memory (≈1 ms). Opus could optionally add sub-categories (orca -> toothed whales -> marine mammals) or a hot/warm/cold scale for the daily target. Open question: game A (find one daily target by hot/cold hints) or game B (after each answer, show how close it was to the rarest answers).

## Run

```bash
cp .env.example .env        # ANTHROPIC_API_KEY, or PROVIDER=vertex + GCP_PROJECT; Gemini needs only GCP_PROJECT
npm run precompute          # Opus answer groups -> data/precomputed.json (all 140 questions ≈ $10, once)
npm start                   # http://localhost:3000
npm test                    # self-checks: normalize, fuzzy, learning, verdict parsing
```

Without an API key the server runs in **mock mode** (random verdicts, estimated tokens), so you can try the UI and the pipeline for free.

```bash
npm run precompute -- --only g01q1          # one question first, check the groups by eye
npm run precompute -- --max 50 --effort low # fewer groups, cheaper
npm run precompute -- --model gemini-pro    # Gemini 3.1 Pro instead of Opus (no Anthropic approval on Vertex)
```

The precompute prints its cost, groups per question (and how many hit the max), and coverage: how many of the dataset's common, rare and synonym answers are on the lists, and invalid ones that wrongly are.

## Price and accuracy test

With the server running:

```bash
npm run test:price                          # haiku, sonnet, opus as the judge of unknown answers
npm run test:price -- --model all           # + gemini-flash-lite, gemini-flash, gemini-pro
npm run test:price -- --model haiku,gemini-flash-lite
npm run test:price -- --model haiku --miss-rate 0.10
npm run test:price -- --per-day 200000 --questions-per-day 7
npm run test:price -- --samples synonym     # only one sample type
```

It sends every sample answer (6 types × 140 questions; `--limit 42` = the first 7 questions) through `POST /api/answer`, resets the learned aliases before each model, and prints:

- per sample type: how many were judged correctly, average rarity, and where they were resolved (list / fuzzy / learned / llm)
- misjudged answers
- real tokens, cost per LLM call, latency
- a projection: measured cost per LLM call × `--miss-rate` × `--per-day`, plus the measured precompute cost × `--questions-per-day`

The test can't measure the production miss rate: test answers are all distinct, real players repeat each other. Measure it from real traffic (`llmRate` in `/api/stats`) and pass it as `--miss-rate`.

## Dataset

`data/questions.txt`: 20 games × 7 questions, each with sample answers: **common**, **rare but valid**, **invalid**, a **synonym** of the common answer (other word or Czech translation, `-` if none), and an **unlisted** answer: valid but unusual, meant to miss the precomputed list so the LLM has to accept it (the riskiest case: a correct answer rejected). The test also generates a **typo** sample (common answer with two letters swapped).

```
Name an animal that lives in the ocean | dolphin | nudibranch | camel | delfín | sea pig
```

## API

| Method | Path | |
|---|---|---|
| GET | `/api/game` | random game (7 questions); only fully precomputed games when there are any |
| GET | `/api/questions` | full dataset |
| GET | `/api/models` | model names + default (`MODEL` in `.env`), used by the UI's model picker |
| POST | `/api/answer` | `{ questionId, answer, model? }` → `{ valid, rarity, points, canonical (group name), newGroup (created by the LLM during play), source, costUSD, usage?, latencyMs? }` |
| GET | `/api/stats` | answers by source, LLM calls, tokens, cost, `llmRate` |
| POST | `/api/stats/reset` | reset stats, reload `precomputed.json`, drop learned aliases |

## Config (`.env`)

- `PROVIDER`: `anthropic` (default, needs `ANTHROPIC_API_KEY`) or `vertex` (Google Cloud Vertex AI: needs `GCP_PROJECT`, `gcloud auth login` and the Claude models enabled in Model Garden). `GCP_REGION`: `global` (same price as Anthropic) or a region like `europe-west1` (+10%).
- `MODEL`: model that judges unknown answers: `haiku` (default), `sonnet`, `opus`, `gemini-flash-lite`, `gemini-flash`, `gemini-pro`.
- **Gemini models** always run on Vertex AI with `GCP_PROJECT` and `gcloud auth login`, whatever `PROVIDER` says. They need no access form (Claude on Vertex does). Thinking is billed as output; defaults: Flash-Lite `MINIMAL`, Flash and Pro `LOW`, overridden by precompute `--effort`.
- `PRECOMPUTED`: `on` (default) or `off` (every question starts with an empty table, to compare).
- `CLASSIFY_TIMEOUT_MS`: per-attempt timeout when judging an answer, default `5000`. Every model call retries twice on 429 (rate limit), 5xx, timeouts and network errors (0.5 s, then 1.5 s). `/api/stats` counts the retries.
- Prices: `src/pricing.js` (USD per 1M tokens: Haiku 5.5 $0.10/$0.50, Sonnet 5.5 $2/$10, Opus 5.5 $4/$20, Gemini 3.1 Flash-Lite $0.25/$1.50, Gemini 3.8 Flash $0.75/$3.75 until 2026-12-31 then $1.50/$7.50, Gemini 3.1 Pro Preview $2/$12).

## Files

```
server.js               HTTP server, the per-answer flow, stats
src/precomputed.js      alias tables: normalize, fuzzy lookup, learning (+ self-check)
src/ranker.js           LLM verdict prompt and parsing; Claude (Anthropic or Vertex) and Gemini (Vertex) calls (+ self-check)
src/pricing.js          model ids, prices
src/dataset.js          loads data/questions.txt
scripts/precompute.js   Opus answer groups -> data/precomputed.json
scripts/run-test.js     price/accuracy test
public/index.html       game UI
```
