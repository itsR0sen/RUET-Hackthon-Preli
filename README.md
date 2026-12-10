# Night Watch — Real-Time Fraud Rule Engine (Node.js + Express)

> **RUET CSE Fest 2K27 — Byte City AI Hackathon (Mission 01: Night Watch)**

Real-time HTTP rule engine exposing `GET /health` and `POST /decide` with strict per-session isolation, out-of-order event sequencing, idempotency, Dhaka-time bank ledger & feature engine, and spoken-English rule compilation.

---

## System Architecture

```mermaid
flowchart TD
    G["Grader (Concurrent Nights & Rush Bursts)<br/>POST /decide"] --> RAW["1. Raw JSON Parser<br/>Invalid JSON / non-object -> 400 MALFORMED_JSON"]
    RAW --> VAL["2. Strict Validator (src/validate.js)<br/>15 event types · required/null · strict ints/enums/timestamps<br/>400 MISSING_FIELD / INVALID_FIELD / UNKNOWN_TYPE / UNKNOWN_SESSION / UNKNOWN_ACCOUNT"]
    VAL --> IDEM["3. Idempotency & Stale Gate (src/session.js)<br/>Duplicate -> exact first reply · Diff payload -> 409 PAYLOAD_MISMATCH · Dropped -> 409 STALE_SEQ"]
    IDEM --> SEQ["4. Per-Session Sequencer (src/session.js)<br/>seq order · 1500ms gap timer · single-threaded atomic state"]
    SEQ --> COMP["5a. LLM Rule Compiler (src/compiler.js)<br/>Skip disabled · parallel Promise.all · text-hash cache · strict AST validator · 422 on failure"]
    SEQ --> PIPE["5b. Decision Pipeline (src/pipeline.js)<br/>1 Credit -> 2 Frozen -> 3 Funds -> 4 Rules -> 5 Hold Capacity -> 6 Freeze -> 7 Apply & Store"]
    PIPE --> FEAT["Feature Engine (src/features.js)<br/>8 built-in facts + all 40 keyword-table f.* features (Dhaka UTC+06:00)"]
    PIPE --> EVAL["Rule Evaluator (src/evaluator.js)<br/>(priority, id) order · strict JSON types · Unicode NFC contains_any · stop"]
    PIPE --> LEDG["Ledger (src/ledger.js)<br/>available balance · open holds · analyst verdicts · INTERNAL credits · freezes"]
```

---

## MODELS

| Component | Model / Runtime | Where It Runs | Purpose |
| :--- | :--- | :--- | :--- |
| **Spoken-English Rule Compiler** | `gemini-3.5-flash-lite` (primary, `temperature: 0`, JSON mode) | Google Generative Language API (`generativelanguage.googleapis.com`) | Compiles natural-English rule texts from `SESSION_START` and `RULES_UPDATE` into validated rule ASTs (cached by text hash; disabled rules skipped). |
| **Optional Fallback** | OpenAI-compatible chat completions (`OPENAI_COMPAT_*`) | Configured endpoint (optional) | Secondary compiler failover if primary Gemini keys fail or hit quota. |
| **Core Engine** | Deterministic Node.js (`>=20`, single-process event loop) | Local / Container | 100% of request validation, sequencing, idempotency, feature computation, rule evaluation, and ledger updates. |

---

## Quick Start & Runbook

### Local Run
```bash
npm install
cp .env.example .env
# Add GEMINI_API_KEYS in .env
npm start
```

### Automated Tests & Night 0 Replay
```bash
# Unit & integration test suite
npm test

# Replay official Night 0 against a running server (local or deployed)
node tools/replay.js problem_set/Night_Watch_Night_0.json --base http://localhost:8000
```

### Docker
```bash
docker build -t night-watch .
docker run -p 8000:8000 --env-file .env night-watch
```

### Railway Deployment
1. Deploy from GitHub branch (`shahin` or `main`); Railway uses `Dockerfile` and `railway.json` (`/health` check configured).
2. Add environment variables in Railway **Variables**:
   - `GEMINI_API_KEYS` = comma-separated Gemini API key(s)
   - `GEMINI_MODEL` = `gemini-3.5-flash-lite`
3. In Railway **Settings**, keep **Serverless OFF** and **Replicas = 1** (in-memory per-session state must stay on a single instance).

---

## Assumptions & Design Notes

- **Multi-rule combine policy (`src/evaluator.js` → `combineMatches`):** When multiple enabled rules match before any `stop: true` rule, the strictest decision wins (`DECLINE > HOLD > APPROVE`), `reason_codes` preserves unique non-`NONE` reasons in evaluation order (`["NONE"]` if none), and `FREEZE` fires if the final decision is `DECLINE` and any matched `DECLINE` rule has `freeze: true`.
- **Idempotency payload hash (`src/validate.js` → `hashPayload`):** Canonical JSON hash excluding `received_at` so duplicate deliveries with different network reception timestamps still match.
- **Single-worker deployment:** All session state is kept in memory for sub-millisecond rush-hour concurrency without race conditions; deploy as a single Node process (`replicas = 1`).
