# Night Watch — Real-Time Fraud Rule Engine

**Byte City AI Hackathon · RUET CSE Fest 2K27 — Mission 01 (Online Preliminary)**

> **Live Deployment:** `https://ruet-hackthon-preli-production-822b6861.up.railway.app` (`GET /health`, `POST /decide`)

Night Watch is a real-time, stateful HTTP fraud decision engine built for **Byte City Bank**. It ingests streams of simulated banking night events over `POST /decide`, compiles live natural-English fraud rulesets into exact executable ASTs on the fly, maintains strict per-session sequence ordering and account ledger consistency under concurrent rush-hour bursts and unreliable network delivery, and synchronously returns exact decisions within an 8-second per-request SLA.

---

## Table of Contents

- [Overview & Core Challenges](#overview--core-challenges)
- [Scoring Rubric Coverage](#scoring-rubric-coverage)
- [System Architecture](#system-architecture)
- [API Contract](#api-contract)
  - [Endpoints](#endpoints)
  - [Event Types & Request Schema](#event-types--request-schema)
  - [Response Schema](#response-schema)
  - [Reason Codes](#reason-codes)
  - [Error Responses](#error-responses)
- [Bank Mechanics & 7-Step Decision Pipeline](#bank-mechanics--7-step-decision-pipeline)
- [Natural-English Rule Compiler & Evaluator](#natural-english-rule-compiler--evaluator)
- [Fact & Feature Engine](#fact--feature-engine)
- [Ordering, Idempotency & Concurrency](#ordering-idempotency--concurrency)
- [Project Structure](#project-structure)
- [Configuration](#configuration)
- [Running Locally](#running-locally)
- [Deployment (Docker & Railway)](#deployment-docker--railway)

---

## Overview & Core Challenges

Each automated evaluation run simulates multiple isolated banking nights concurrently (`session_id`), where each night streams events numbered `seq = 1..N` (`SESSION_START` through `SESSION_END`). Night Watch addresses all four core twists of the problem statement:

1. **Spoken, Live-Changing Rules:** Rulesets arrive inside `SESSION_START` and are replaced mid-night by `RULES_UPDATE`. Rule logic is written in natural English (following *Rule Language §1.7* conventions and the *§2 Keyword Table*) rather than code names. Newly introduced rules must evaluate historical features over every valid event that already occurred earlier in the same night.
2. **Real Money & Concurrency:** Every account tracks an exact integer Taka available balance across opening balances, incoming credits, approved debits, internal transfers, reserved holds, analyst verdicts, and freezes. Concurrent rush-hour bursts (up to ~30 simultaneous requests) must execute atomically in exact `seq` order with zero double-spends.
3. **Messy Network Delivery:** Events may arrive out of order (staggered up to 100ms), duplicated (including mid-flight or after a `RULES_UPDATE`), dropped entirely (resolved via `config.gap_timeout_ms`, 1500ms), or resurface late after their slot was skipped (`409 STALE_SEQ`).
4. **Consequences (Taka Saved):** Letting fraud through triggers repeat attacks later in the same night, while false positives incur a `1.5×` Taka penalty. Exact adherence to the compiled ruleset and bank pipeline maximizes both dimension checks and Taka saved.

---

## Scoring Rubric Coverage

| Dimension | Marks | Implementation Modules | How Night Watch Solves It |
|---|---:|---|---|
| **Facts & features** | 18 | `src/features/builtinFacts.js`, `src/features/featureDefs.js`, `src/features/featureEngine.js`, `src/utils/time.js` | Exact implementation of all 36 `event.*` fields, 8 built-in facts (Dhaka `UTC+06:00` time, `BigInt` percentage math), and 49 `f.*` historical features with inclusive `[t - W, t]` windows and exact `response.facts` filtering. |
| **Rule engine** | 14 | `src/compiler/*`, `src/engine/ruleEvaluator.js`, `src/engine/pipeline.js` | Parallel multi-provider LLM compiler + deterministic fallback parser + strict AST validator + strict JSON-typed evaluator with priority/code-point sorting, `stop` handling, and severity merging. |
| **Concurrency** | 12 | `src/sequencer.js`, `src/index.js` | Single-process Node.js event loop with per-session serial drain queues (`session.processing` lock) guaranteeing atomic ledger updates across concurrent bursts while different sessions execute in parallel. |
| **Out-of-order handling** | 12 | `src/sequencer.js` | Per-session reorder buffer holding future `seq` HTTP Promises until gaps fill or `config.gap_timeout_ms` (`1500ms`) expires, automatically advancing past lost slots and rejecting late arrivals with `409 STALE_SEQ`. |
| **Consequences (Taka)** | 12 | `src/engine/pipeline.js`, `src/compiler/*` | Faithful, zero-drift enforcement of every compiled rule, account `FREEZE` action, analyst hold capacity limit, and `ANALYST_VERDICT` fraudster tracking without unrequested heuristics. |
| **Ledger** | 10 | `src/engine/pipeline.js`, `src/sessionStore.js` | Exact available-balance accounting across credits (including frozen accounts), debits, `INTERNAL` transfers, `HOLD` reservations, and `ANALYST_VERDICT` `FRAUD` releases / `LEGIT` captures. |
| **Idempotency** | 9 | `src/sequencer.js`, `src/utils/canonicalJson.js` | Deterministic key-sorted canonical payload comparison across both `processed` and in-flight `buffer` entries; identical retries return the exact original status/body (including `422`), while conflicting payloads return `409 PAYLOAD_MISMATCH`. |
| **Validation** | 7 | `src/validator.js`, `src/index.js` | Stateless pre-sequencer validation for all six `400` error codes; invalid events mutate no state, are never stored, and never consume their `seq` turn. |
| **Isolation** | 6 | `src/sessionStore.js` | Strict per-`session_id` `SessionState` inside an in-memory `Map` with zero shared mutable state across nights and scheduled post-`SESSION_END` memory compaction. |
| **Total** | **100** | | Plus **Taka Saved** (`Taka fraud held/declined − 1.5 × Taka legit held/declined`). |

---

## System Architecture

```mermaid
flowchart TD
    REQ["Incoming HTTP Requests\n(Parallel nights, bursts up to ~30 requests)"]
    REQ --> HEALTH["GET /health\n200 { status: ok }"]
    REQ --> DECIDE["POST /decide\nRaw text JSON parser (2 MB limit)"]

    DECIDE --> VAL["1. Stateless Request Validator\nsrc/validator.js\n400 errors mutate no state & take no seq turn"]
    VAL -->|"Valid"| STORE["2. Session Store (Isolation)\nsrc/sessionStore.js\nPer-session SessionState Map"]
    STORE --> SEQ["3. Sequencer & Idempotency Layer\nsrc/sequencer.js\nCanonical payload check · 409 MISMATCH / STALE_SEQ\nReorder buffer · 1500ms gap timer · Serial drain"]

    SEQ -->|"Strictly in seq order\n(1 active event per session)"| PIPE["4. Event Processor\nsrc/engine/pipeline.js"]

    PIPE -->|"SESSION_START / RULES_UPDATE"| COMP["Rule Compiler\nsrc/compiler/ruleCompiler.js\nText Cache → Parallel LLM Race (Gemini + Groq)\n→ AST Validator → Deterministic Fallback → 422"]
    PIPE -->|"ANALYST_VERDICT & Non-Money Events"| NONMONEY["State & History Update\nHold release/capture · confirmed_fraud · History append → ACK"]
    PIPE -->|"Money Events"| BANK["7-Step Bank Decision Pipeline\n1. Money-in → 2. Frozen → 3. Funds\n4. Fact/Feature Engine + Rule Evaluator\n5. Hold Capacity → 6. Freeze → 7. Ledger Apply"]

    COMP --> DONE["Store in session.processed\nResolve all waiters & return HTTP response"]
    NONMONEY --> DONE
    BANK --> DONE
```

### Key Architectural Decisions

- **Single-Process Node.js (`>=22`, ESM) + Express 5:** Eliminates cross-worker lock contention and network DB round-trips. JavaScript's single-threaded event loop makes per-session balance/hold/freeze mutations atomic while allowing parallel I/O across sessions and concurrent LLM calls.
- **Per-Session Serialization, Cross-Session Concurrency:** Each `session_id` has its own `buffer`, `processed` map, `gapTimer`, and `processing` mutex. Multiple nights execute simultaneously without blocking each other, while events inside the same night strictly execute in `seq` order.
- **Global Immutable Rule-Text Cache:** The only state shared across sessions is `ruleTextCache` (plus `inFlightCompiles` deduplication), keyed strictly by exact English rule text. Because English-to-AST compilation is a pure function of the rule text, caching makes repeated rules resolve in `0ms` without breaching session isolation.
- **48-Hour Uptime & Memory Safety:** Ten minutes after `SESSION_END`, heavy per-night structures (`history`, `holds`, `confirmedFraudPayees`, `holdCountByHour`, `buffer`) are compacted while keeping `processed`, `nextExpectedSeq`, and `accounts` intact so late duplicate/stale checks remain accurate without memory growth.

---

## API Contract

### Endpoints

| Method | Path | Behavior |
|---|---|---|
| `GET` | `/health` | Returns `200 OK` with `{"status":"ok"}`. Ready immediately (well within the 90-second grader readiness window). |
| `POST` | `/decide` | Accepts one JSON event object (any of the 15 event types) and synchronously returns one JSON decision/ACK or error object within the 8-second SLA. |

---

### Event Types & Request Schema

Every event carries the required **envelope**:

```json
{
  "session_id": "S-014",
  "seq": 6,
  "type": "TRANSFER",
  "ts": "2026-12-10T23:20:00+06:00",
  "received_at": "2026-12-10T23:20:03+06:00"
}
```

- `ts` and `received_at` are validated strictly as whole-second Dhaka timestamps (`YYYY-MM-DDTHH:MM:SS+06:00`) with valid calendar dates.
- `received_at` is validated for format but never used by rules, features, or pipeline logic.
- Any unlisted extra fields on an event are safely ignored.

#### Supported Event Types (15 Total)

| Category | `type` | Required Fields (besides envelope) | Optional Fields |
|---|---|---|---|
| **Lifecycle** | `SESSION_START` | `config` (`night_start`, `night_end`, `hold_capacity_per_hour`, `gap_timeout_ms`, `accounts[]`, `rules`) | — |
| **Lifecycle** | `SESSION_END` | — | — |
| **Ruleset** | `RULES_UPDATE` | `rules` (`version`, `default`, `rules[]`) | — |
| **Analyst** | `ANALYST_VERDICT` | `ref_seq`, `verdict` (`FRAUD` \| `LEGIT`) | — |
| **Non-Money** | `LOGIN` | `customer`, `device_id`, `geo`, `success` (boolean) | — |
| **Non-Money** | `DEVICE_CHANGE` | `customer`, `old_device_id`, `new_device_id` | — |
| **Non-Money** | `SIM_SWAP` | `customer` | — |
| **Non-Money** | `PASSWORD_RESET` | `customer`, `device_id`, `method` | — |
| **Non-Money** | `BENEFICIARY_ADD` | `customer`, `beneficiary` (`account_id`, `bank`, `name`) | — |
| **Money-In** | `SALARY_CREDIT` | `customer`, `account_id`, `amount`, `source` | — |
| **Money-In** | `REMITTANCE_IN` | `customer`, `account_id`, `amount`, `source_country` | — |
| **Money-Out** | `TRANSFER` | `customer`, `account_id`, `amount`, `rail`, `device_id`, `geo`, `counterparty` (`account_id`, `bank`, `name`, `first_seen` date or `null`) | `memo` |
| **Money-Out** | `MFS_CASHOUT` | `customer`, `account_id`, `amount`, `agent_id`, `geo` | `memo` |
| **Money-Out** | `CARD_TXN` | `customer`, `account_id`, `amount`, `card_id`, `merchant` (`id`, `category`, `country`), `entry_mode` (`ONLINE` \| `POS`) | — |
| **Money-Out** | `BILL_PAY` | `customer`, `account_id`, `amount`, `biller_category` | — |

**Validated Enums:**
- `rail`: `NPSB`, `BEFTN`, `RTGS`, `INTERNAL`
- `entry_mode`: `ONLINE`, `POS`
- `verdict`: `FRAUD`, `LEGIT`
- `customer.segment`: `STUDENT`, `SALARIED`, `BUSINESS`, `ELDERLY`, `EXPAT_FAMILY`, `GENERAL`
- `customer.age_band`: `18-25`, `26-35`, `36-45`, `46-59`, `60+`

---

### Response Schema

#### Non-Money Events (`200 OK`)

```json
{
  "decision": "ACK",
  "reason_codes": ["NONE"],
  "matched_rules": [],
  "actions": []
}
```

#### Money Events (`200 OK`)

```json
{
  "decision": "HOLD",
  "reason_codes": ["ACCOUNT_TAKEOVER"],
  "matched_rules": ["R-ATO-03"],
  "actions": [],
  "balance_after": 65000,
  "facts": {
    "f.mins_since_sim_swap": 15,
    "counterparty.is_new": true,
    "f.out_count_10m": 0,
    "f.failed_logins_45m": 2
  },
  "explanation": "HOLD by R-ATO-03 (ACCOUNT_TAKEOVER); facts: f.mins_since_sim_swap=15, counterparty.is_new=true, f.out_count_10m=0, f.failed_logins_45m=2."
}
```

- `decision`: `APPROVE` | `HOLD` | `DECLINE` for money-out; `APPROVE` for money-in; `ACK` for non-money.
- `reason_codes`: Ordered list of matched fraud reasons or a pipeline system code; `["NONE"]` when none apply.
- `matched_rules`: Matched rule IDs in evaluation order (`[]` if none matched or rules were not reached).
- `actions`: `[]`, or `[{"type":"FREEZE","account_id":"<account_id>"}]` when triggered at Step 6.
- `balance_after`: Integer available balance of `account_id` after this event (money events only).
- `facts`: Present on events reaching Step 4 (Rule Engine); contains every built-in fact and known `f.*` feature referenced by enabled rules in the live ruleset (`null` when missing/inapplicable). Excludes `event.*` fields, disabled rules' facts, unread features, and unknown keywords.
- `explanation`: Human-readable summary grounded in the matched rules, reasons, and computed facts (all money events).

---

### Reason Codes

| Category | Code | Meaning |
|---|---|---|
| **Fraud Family (Rules)** | `ACCOUNT_TAKEOVER` | Unauthorized party has taken control of the account and is moving funds out. |
| **Fraud Family (Rules)** | `MULE_ACTIVITY` | Account is receiving and forwarding illicit funds. |
| **Fraud Family (Rules)** | `SOCIAL_ENGINEERING_SCAM` | Legitimate customer tricked into sending money. |
| **Fraud Family (Rules)** | `CARD_TESTING` | Stolen card probed with small charges prior to larger ones. |
| **Fraud Family (Rules)** | `DORMANT_REACTIVATION` | Long-inactive account suddenly reactivated and drained. |
| **Default (Rules / System)** | `NONE` | Nothing to report. |
| **System (Pipeline Only)** | `ACCOUNT_FROZEN` | Source account is frozen (Step 2). |
| **System (Pipeline Only)** | `INSUFFICIENT_FUNDS` | Available balance is lower than `amount` (Step 3). |
| **System (Pipeline Only)** | `HOLD_CAPACITY_EXCEEDED` | Rules produced `HOLD`, but this Dhaka hour's analyst hold capacity is full (Step 5). |

---

### Error Responses

All errors return `{"error":"<CODE>"}` with the exact HTTP status code:

| Status | Error Code | Trigger Condition | State & `seq` Turn Semantics |
|---:|---|---|---|
| `400` | `MALFORMED_JSON` | Body is invalid JSON, not a plain JSON object (e.g., array/primitive/null), or exceeds body limit. | No state mutation; does **not** consume `seq` turn. |
| `400` | `MISSING_FIELD` | A required envelope, nested block, or type-specific field is absent or `null` (except `counterparty.first_seen`, where the key is required and `null` is allowed; and optional `memo`). | No state mutation; does **not** consume `seq` turn. |
| `400` | `INVALID_FIELD` | Wrong JSON type or invalid value (non-positive/non-integer `amount` or `seq`, `SESSION_START` with `seq !== 1`, `received_at < ts`, non-increasing `ts` for a higher `seq`, invalid `rules.default.decision`, invalid enum, malformed timestamp/calendar date, etc.). | No state mutation; does **not** consume `seq` turn. |
| `400` | `UNKNOWN_TYPE` | `type` is not one of the 15 supported event types. | No state mutation; does **not** consume `seq` turn. |
| `400` | `UNKNOWN_SESSION` | `session_id` has not received a valid `SESSION_START` yet. | No state mutation; does **not** consume `seq` turn. |
| `400` | `UNKNOWN_ACCOUNT` | Money event's `account_id` (or `counterparty.account_id` on an `INTERNAL` transfer) is not in `config.accounts`. | No state mutation; does **not** consume `seq` turn. |
| `409` | `PAYLOAD_MISMATCH` | An already processed or buffered `seq` arrives again with a different canonical payload. | No state mutation; original `seq` entry preserved. |
| `409` | `STALE_SEQ` | An event arrives with `seq < nextExpectedSeq` after its slot was skipped on gap timeout. | No state mutation. |
| `422` | `COMPILATION_FAILED` | Valid `SESSION_START` or `RULES_UPDATE` ruleset could not be compiled by any LLM provider or the deterministic fallback. | **Takes its `seq` turn** and caches `422` for duplicates. Failed `SESSION_START` keeps config/accounts with empty rules; failed `RULES_UPDATE` retains previous ruleset. |

---

## Bank Mechanics & 7-Step Decision Pipeline

Every valid, non-duplicate money event executes these exact steps in order inside `src/engine/pipeline.js`:

1. **Money Coming In (`SALARY_CREDIT`, `REMITTANCE_IN`):** Credit `account.balance += amount` immediately — **even if the account is frozen**. Skip all rules and respond `APPROVE` with `reason_codes: ["NONE"]`, `matched_rules: []`, `actions: []`.
2. **Frozen Account:** If `account.frozen === true`, respond `DECLINE` with `reason_codes: ["ACCOUNT_FROZEN"]`, `matched_rules: []`, `actions: []`.
3. **Funds Check:** If `account.balance < amount`, respond `DECLINE` with `reason_codes: ["INSUFFICIENT_FUNDS"]`, `matched_rules: []`, `actions: []`.
4. **Rule Engine:** Compute all required built-in facts and `f.*` features over `session.history`, evaluate enabled rules in sorted order (`priority` ascending, `id` ascending code-point tie-break), halt early if a matching rule has `stop: true`, and merge outcomes (or fall back to `ruleset.default` if none match).
5. **Hold Capacity (Dhaka Clock Hour):** If the decision is `HOLD`, inspect `session.holdCountByHour` for `event.ts.slice(0, 13)` (`YYYY-MM-DDTHH` in `+06:00`).
   - If `used >= config.hold_capacity_per_hour`: override `decision` to `APPROVE` and `reason_codes` to `["HOLD_CAPACITY_EXCEEDED"]`, keeping `matched_rules` unchanged (does not consume capacity).
   - Otherwise increment the hour's hold counter (capacity is never restored during that hour, even when resolved by an analyst).
6. **Freeze Action:** If the final decision is `DECLINE` and any matched `DECLINE` rule has `freeze: true`, permanently set `account.frozen = true` for the remainder of the night and set `actions: [{"type":"FREEZE","account_id": event.account_id}]`.
7. **Apply Ledger & Store:**
   - `APPROVE`: Debit `account.balance -= amount`; if `TRANSFER` with `rail === "INTERNAL"`, immediately credit `counterparty.account_id`.
   - `HOLD`: Reserve `account.balance -= amount` and store an `OPEN` hold record under `event.seq` (an `INTERNAL` transfer does not credit the receiver until a `LEGIT` verdict arrives).
   - `DECLINE`: Balance unchanged.
   - Append the event to `session.history`, attach `balance_after` and `explanation`, and store the response under `event.seq`.

### Analyst Verdicts (`ANALYST_VERDICT`)

- Looks up `ref_seq` in `session.holds` and `session.history`.
- If `ref_seq` is an `OPEN` hold:
  - `FRAUD` → refunds `amount` back to the sender's available balance and marks the hold `RELEASED`.
  - `LEGIT` → marks the hold `CAPTURED`; if it was an `INTERNAL` transfer, credits the receiving account's balance.
- If `ref_seq` was not a `HOLD`, already resolved, skipped, future, or non-money → no balance change.
- **Confirmed Fraudster Tracking:** Any `FRAUD` verdict referencing a `TRANSFER` permanently adds `counterparty.account_id` to `session.confirmedFraudPayees` regardless of what decision was originally made on that transfer, setting `counterparty.confirmed_fraud = true` for all subsequent transfers to that payee in the same night.

---

## Natural-English Rule Compiler & Evaluator

### Compilation Architecture (`src/compiler/`)

When `SESSION_START` or `RULES_UPDATE` arrives, disabled rules (`enabled: false`) are skipped completely and all enabled rules are compiled concurrently:

1. **Zero-Latency Cache & Coalescing (`src/compiler/ruleCompiler.js`):**
   - `ruleTextCache`: Exact rule texts already compiled return immediately in `0ms`.
   - `inFlightCompiles`: Concurrent sessions compiling the same rule text await the same Promise instead of duplicating API calls.
2. **Batched & Parallel Multi-Provider LLM Race (`src/compiler/ruleCompiler.js`, `src/compiler/providers.js`):**
   - **Batched Ruleset Compilation:** When 2 or more uncached enabled rules arrive in `SESSION_START` or `RULES_UPDATE`, `compileRuleBatch()` uses `BATCH_COMPILER_SYSTEM_PROMPT` to compile them in a single parallel LLM race (`{"rules": [...]}`), capped at `min(LLM_TOTAL_BUDGET_MS, 4500ms)` to stay well under provider TPM limits. If a batch fails or times out, uncompiled rules automatically fall back to per-rule compilation and then the deterministic fallback parser.
   - Races up to 3 configured LLM providers simultaneously via `Promise.any`, bounded by a single `AbortController` timeout (`LLM_TOTAL_BUDGET_MS`, `4000ms` code default; `5500ms` in `.env.example`) to guarantee the 8-second request limit:
     - **Gemini:** `gemini-3.6-flash` (`thinkingLevel: MINIMAL`, `temperature: 0`, `responseMimeType: "application/json"`)
     - **Groq Slot A:** `qwen/qwen3.8-27b` (`temperature: 0`, `response_format: { type: "json_object" }`)
     - **Groq Slot B:** `openai/gpt-oss-120b` (`temperature: 0`, `response_format: { type: "json_object" }`)
   - The system prompts (`src/compiler/keywordCatalog.js`) embed the full Keyword Table, exact `{N}` window allowlists, all *Rule Language §1.7* wording rules (strict boundaries, strict types, negation, lists, empty lists, intentionally undefined facts), and few-shot examples.
   - As soon as the first provider returns valid JSON passing `validateAst()`, it wins and all slower in-flight provider requests are aborted immediately.
   - **Adaptive Circuit Breaker:** Providers returning `401`/`403`/`404` or `429` with `limit: 0` are permanently disabled for the process lifetime; transient `429` enters a `15s` cooldown and `503` enters a `5s` cooldown.
3. **AST Validator (`src/compiler/astValidator.js`):**
   - Verifies condition grammar (`all`, `any`, `not`, leaf `{fact, op, value}`), nesting bounds, operator allowlist, strict operand types (integers for numeric ops, arrays for `in`/`not_in`, string arrays for `contains_any`), valid `then.decision`, `then.reason`, `then.freeze` (only `true` on `DECLINE`), and boolean `stop`.
4. **Deterministic Fallback Parser (`src/compiler/fallbackParser.js`):**
   - If all LLM providers fail, time out, or no API keys are configured, a deterministic parser built directly on *Rule Language §1.7 & §2* parses outcome clauses, boolean grouping, masked quoted literals/lists, enum shorthands, all 36 `event.*` fields, built-in fact phrasings (`confirmed_fraud`, `first_seen_days`, `geo_is_home`, `is_new`), and all 49 features—giving strict precedence to `equals` / `is equal to` over bare `is` so inner `"is"` clauses never mis-split.
   - Only if both the LLM race and deterministic fallback fail does the service emit `422 {"error":"COMPILATION_FAILED"}`.

### Strict Evaluation Semantics (`src/engine/ruleEvaluator.js`)

- **Operators:** `eq`, `neq`, `gt`, `gte`, `lt`, `lte`, `in`, `not_in`, `contains_any`, `is_missing`.
- **Boolean & Missing Safety:** Every condition evaluates strictly to `true` or `false` and never throws. Missing, `null`, undefined keywords, or type-mismatched values return `false` for every operator except `is_missing` — including `neq` and `not_in`. A surrounding `not` flips `false` to `true`.
- **Strict JSON Types:** Booleans are not numbers (`true !== 1`); strings are compared case-sensitively without trimming for `eq`/`neq`/`in`/`not_in`; integers exceeding 32 bits are handled safely.
- **Unicode Memo Matching (`contains_any`):** Both the memo and every target string undergo `.normalize("NFC").toLowerCase()` so English, Bangla, and Banglish substrings match accurately.
- **Multi-Rule Outcome Merging (`combineOutcome`):** When multiple rules match without `stop: true`, the highest-severity decision wins (`DECLINE > HOLD > APPROVE`), `reason_codes` preserves unique non-`NONE` reasons in evaluation order (defaulting to `["NONE"]`), and `matched_rules` lists all matched IDs in evaluation order.

---

## Fact & Feature Engine

Implemented in `src/features/`, covering the entire *Rule Language §2* Keyword Table:

- **36 Event Fields (`event.*`):** Dotted-path lookup on the current event (`event.type`, `event.amount`, `event.customer.*`, `event.counterparty.*`, `event.merchant.*`, `event.beneficiary.*`, `event.memo`, etc.). Array indexing is disallowed; empty string `""` is treated as present; `null`/absent is missing. Never echoed in `response.facts`.
- **8 Built-In Facts (`src/features/builtinFacts.js`):**
  - `account.balance` — available balance of `account_id` just before the current money-out event.
  - `txn.hour` — Dhaka clock hour (`0–23`) parsed directly from `ts` (`+06:00`), independent of host server timezone.
  - `txn.geo_is_home` — exact equality `event.geo === event.customer.home_geo` on money-out events carrying `geo`.
  - `txn.amount_pct_of_monthly_avg` — `floor(amount * 100 / max(1, avg_monthly_out))` computed using `BigInt` to avoid precision loss on large integers.
  - `counterparty.is_new` — `first_seen === null` (`TRANSFER` only).
  - `counterparty.first_seen_days` — Dhaka calendar day difference between `event.ts` and `counterparty.first_seen` (`TRANSFER` only).
  - `counterparty.confirmed_fraud` — whether analysts issued a `FRAUD` verdict on an earlier transfer to `counterparty.account_id` (`TRANSFER` only).
  - `counterparty.mins_since_beneficiary_add` — `floor((curTs - prevTs) / 60)` since the customer last added `counterparty.account_id` via `BENEFICIARY_ADD` (`TRANSFER` only).
- **49 Historical Features (`f.*` in `src/features/featureDefs.js`):**
  - Covers every count, sum, max, distinct-count, latest-value, and `mins_since_*` feature across every published window (`f.out_count_{10,15,20,25,30}m`, `f.out_cnt_60m`, `f.out_sum_{15,30,60,90}m`, `f.out_sum_30m_inc`, `f.failed_logins_{20,30,45,60}m`, `f.failed_25m`, `f.card_*`, `f.cash_*`, `f.agents_90m`, `f.bills_20m`, `f.senders_15m`, `f.cp_senders_30m`, `f.payers_60m`, `f.senders_to_cp_60m`, `f.dev_*`, `f.devices_60m`, `f.cust_amt_60m`, `f.out_new_sum_90m`, `f.tr_max_60m`, `f.last_*`, `f.new_device`, `f.mins_since_*`).
  - Computed directly against `session.history` (every valid, non-duplicate event already processed in the night, regardless of its decision or which ruleset was active when it arrived).
  - Inclusive window boundaries `[t - W*60, t]`, strict `keyPath` matching (returns `null` if the current event lacks the key), exact `includeCurrent` semantics, type-tagged distinct counting (`${typeof val}:${String(val)}`), and exact empty-set return values (`0` or `null`).

---

## Ordering, Idempotency & Concurrency

Handled in `src/sequencer.js` and `src/utils/canonicalJson.js`:

1. **Idempotency & Payload Verification:**
   - Computes a canonical key-sorted JSON fingerprint (`payloadKey`, excluding `received_at` so network-delayed redeliveries match cleanly).
   - Checks `session.processed` first: identical payload returns the exact stored `{ status, body }` immediately; differing payload returns `409 {"error":"PAYLOAD_MISMATCH"}`.
   - Checks `session.buffer` (events parked behind a gap or mid-compilation): identical payload joins `entry.waiters` so both HTTP requests receive the exact same response when processed; differing payload returns `409 {"error":"PAYLOAD_MISMATCH"}`.
2. **Stale Sequence Detection:**
   - If `seq < session.nextExpectedSeq` (and not in `processed`), the slot was already skipped due to a gap timeout → immediately returns `409 {"error":"STALE_SEQ"}`.
3. **Out-of-Order Buffering & Gap Timeout:**
   - Events with `seq > nextExpectedSeq` are buffered and their HTTP response Promises wait until missing earlier `seq`s arrive.
   - When `session.buffer.size > 0` and `nextExpectedSeq` is missing, a single timer of `session.config.gap_timeout_ms` (`1500ms`) starts.
   - If the missing event arrives before `1500ms`, the timer is cleared and all contiguous buffered events drain immediately in `seq` order.
   - If the timer fires, `nextExpectedSeq` advances to the smallest buffered `seq`, skipping the dropped event(s), and draining resumes immediately.
4. **Concurrency Safety:**
   - `drainSession` acquires `session.processing = true` so only one event per session mutates ledger/history/rulesets at a time.
   - An internal `safeFallback` guard catches any unexpected runtime error so a `seq` can never deadlock the session queue or stall an HTTP response past 8 seconds.

---

## Project Structure

```text
.
├── src/
│   ├── index.js                   # Express server, /health & /decide routes, keep-alive & graceful shutdown
│   ├── constants.js               # Event types, enums, operators, severity order, ACK template
│   ├── validator.js               # Stateless request validator (all 400 error checks)
│   ├── sessionStore.js            # Per-session isolated state store & post-SESSION_END compaction
│   ├── sequencer.js               # Reorder buffer, 1500ms gap timer, idempotency, serial drain queue
│   ├── engine/
│   │   ├── pipeline.js            # 7-step bank decision pipeline, ledger, holds, freezes, verdicts
│   │   └── ruleEvaluator.js       # Strict JSON-typed AST condition evaluator
│   ├── features/
│   │   ├── builtinFacts.js        # 8 built-in facts (Dhaka clock, BigInt pct, beneficiary timing)
│   │   ├── featureDefs.js         # Declarative definitions for all 49 f.* features
│   │   └── featureEngine.js       # Event field resolver, feature aggregator, response.facts builder
│   ├── compiler/
│   │   ├── ruleCompiler.js        # Global rule-text cache, batched + per-rule parallel LLM race, fallback
│   │   ├── providers.js           # Gemini & Groq HTTP clients + circuit breaker
│   │   ├── keywordCatalog.js      # Single & batch compiler prompts with full §1.7 conventions & §2 keyword table
│   │   ├── astValidator.js        # Strict compiled AST schema & type validator
│   │   └── fallbackParser.js      # Deterministic §1.7/§2 rule-based English parser fallback
│   └── utils/
│       ├── canonicalJson.js       # Deterministic key-sorted JSON serializer for idempotency
│       └── time.js                # Strict Dhaka (+06:00) timestamp validation & calendar/hour math
├── problem_set/
│   ├── Night_Watch_Problem_Statement.pdf
│   ├── Night_Watch_Rule_Language.pdf
│   └── Night_Watch_Night_0.json   # Practice night (P-03) with expected deliveries & responses
├── Dockerfile                     # Production Node 22 Alpine container image
├── railway.json                   # Railway deployment config (1 replica, no sleep, /health check)
├── .env.example                   # Environment variable template
└── package.json
```

---

## Configuration

Copy `.env.example` to `.env` and configure your provider API keys:

| Variable | Default | Description |
|---|---|---|
| `PORT` | `3000` | HTTP listen port (`0.0.0.0`). |
| `GEMINI_API_KEY` | — | Google Gemini API key. Omit or leave placeholder to disable Gemini slot. |
| `GEMINI_MODEL` | `gemini-3.6-flash` | Gemini model ID (set to `off`/`none`/`disabled` to disable slot). |
| `GEMINI_THINKING` | `MINIMAL` | Gemini thinking level (`MINIMAL`, `LOW`, `MEDIUM`, `HIGH`). |
| `GEMINI_BASE_URL` | `https://generativelanguage.googleapis.com` | Optional Gemini API base URL override. |
| `GROQ_API_KEY` | — | Shared Groq API key used by Groq slots A and B. |
| `GROQ_MODEL_A` | `qwen/qwen3.8-27b` | First Groq model in the parallel compiler race (`off` to disable). |
| `GROQ_MODEL_B` | `openai/gpt-oss-120b` | Second Groq model in the parallel compiler race (`off` to disable). |
| `GROQ_API_KEY_A` | *(falls back to `GROQ_API_KEY`)* | Optional dedicated Groq API key for Slot A. |
| `GROQ_API_KEY_B` | *(falls back to `GROQ_API_KEY`)* | Optional dedicated Groq API key for Slot B. |
| `GROQ_BASE_URL` | `https://api.groq.com` | Optional Groq API base URL override. |
| `LLM_TOTAL_BUDGET_MS` | `4000` (`5500` in `.env.example`) | Hard timeout budget (ms) for the parallel LLM race before falling back to the deterministic parser. |

> **Note:** If no LLM API keys are configured, the service automatically runs using the deterministic fallback parser (`src/compiler/fallbackParser.js`).

---

## Running Locally

### Prerequisites

- **Node.js `>= 22.0.0`** (uses built-in `fetch` and native ESM)

### Start the Server

```bash
npm install
cp .env.example .env
# Edit .env and add GEMINI_API_KEY and/or GROQ_API_KEY
npm start
```

The server binds to `0.0.0.0:3000` (or `PORT`).

### Smoke Test

```bash
# 1. Health check
curl -s http://localhost:3000/health
# -> {"status":"ok"}

# 2. Send SESSION_START (from Night 0)
curl -s -X POST http://localhost:3000/decide \
  -H "Content-Type: application/json" \
  -d '{
    "session_id": "S-014",
    "seq": 1,
    "type": "SESSION_START",
    "ts": "2026-12-10T22:30:00+06:00",
    "received_at": "2026-12-10T22:30:00+06:00",
    "config": {
      "night_start": "2026-12-10T22:30:00+06:00",
      "night_end": "2026-12-11T04:00:00+06:00",
      "hold_capacity_per_hour": 5,
      "gap_timeout_ms": 1500,
      "accounts": [
        { "account_id": "A-113", "customer_id": "C-113", "balance": 80000 }
      ],
      "rules": {
        "version": "R-1",
        "default": { "decision": "APPROVE", "reason": "NONE" },
        "rules": [
          {
            "id": "R-ATO-02",
            "priority": 10,
            "enabled": true,
            "text": "If the customer'\''s SIM was swapped 60 minutes ago or less, and it'\''s a transfer to a payee they have never paid before, and on top of both of those either the amount is 50000 Taka or more or the account has already sent 1 or more outgoing payments (transfers, MFS cash-outs, card payments or bill payments) in the 10 minutes before this one, then decline it as an account takeover, freeze the account, and don'\''t check any further rules."
          }
        ]
      }
    }
  }'
# -> {"decision":"ACK","reason_codes":["NONE"],"matched_rules":[],"actions":[]}
```

---

## Deployment (Docker & Railway)

Because Night Watch maintains in-memory per-session state, reorder buffers, and `1500ms` gap timers, it **must run as a single persistent replica** (never stateless serverless or multi-replica load-balanced without sticky routing).

### Docker

```bash
docker build -t night-watch .
docker run -p 3000:3000 --env-file .env night-watch
```

### Railway

**Live Service URL:** `https://ruet-hackthon-preli-production-822b6861.up.railway.app`

```bash
curl -s https://ruet-hackthon-preli-production-822b6861.up.railway.app/health
# -> {"status":"ok"}
```

`railway.json` is pre-configured for the 48-hour evaluation window:

- **Builder:** `DOCKERFILE` (`node:22-alpine`, production dependencies only)
- **Replicas:** `1` (`numReplicas: 1`) to preserve in-memory session isolation & sequencing
- **Always-On:** `sleepApplication: false` to stay awake across the entire 48-hour evaluation window
- **Healthcheck:** `GET /health` (`healthcheckTimeout: 30`)
- **HTTP Keep-Alive Tuning:** `server.keepAliveTimeout = 65000` and `server.headersTimeout = 66000` prevent reverse-proxy 502s during rapid grader waves, with graceful `SIGTERM`/`SIGINT` shutdown.
