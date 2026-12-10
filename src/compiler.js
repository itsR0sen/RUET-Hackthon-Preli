/**
 * Spoken-English Rule Compiler (Rule Language §1.1–1.8, §2).
 * Translates English rule texts into validated executable ASTs via LLM
 * with in-memory per-rule caching, batched ruleset compilation (saving RPM),
 * deterministic outcome guardrails (RL §1.7), strict AST validation,
 * smart key failover, and 1-shot validation repair.
 */

import {
  isKnownFactKeyword,
  VALID_DECISIONS,
  VALID_OPERATORS,
  VALID_REASONS,
} from "./keywords.js";
import { isPlainObject, isStrictInt } from "./validate.js";

/** @type {Map<string, { when: object, then: object, stop: boolean }>} */
const RULE_CACHE = new Map();
/** @type {Map<string, Promise<{ when: object, then: object, stop: boolean }>>} */
const IN_FLIGHT_COMPILES = new Map();
/** @type {Map<string, number>} key -> cooldown expiry epoch ms */
const KEY_COOLDOWNS = new Map();

const SYSTEM_PROMPT = `You are an exact compiler for Byte City Bank's Night Watch Rule Language.
Convert English fraud rule(s) into JSON following this exact compiled rule shape:
{
  "when": <condition>,
  "then": {
    "decision": "APPROVE" | "HOLD" | "DECLINE",
    "reason": "ACCOUNT_TAKEOVER" | "MULE_ACTIVITY" | "SOCIAL_ENGINEERING_SCAM" | "CARD_TESTING" | "DORMANT_REACTIVATION" | "NONE",
    "freeze": true | false
  },
  "stop": true | false
}

Condition grammar:
- Leaf: { "fact": "<keyword>", "op": "<op>", "value": <val> }
- All:  { "all": [ <condition>, ... ] }
- Any:  { "any": [ <condition>, ... ] }
- Not:  { "not": <condition> }

Operators (<op>):
- eq, neq (same JSON type; "is not equal to" / "is something other than" -> neq)
- gt ("more than X"), gte ("X or more", "at least X"), lt ("less than X"), lte ("X or less", "no more than X") — value MUST be an integer
- in ("is one of"), not_in ("is none of", even for 1-element list like 'is none of these: "BD"' -> not_in: ["BD"]) — value MUST be an array
- contains_any ("contains any of these, ignoring case: ...") — value MUST be an array of strings
- is_missing ("is missing or null") — value is true

Critical conventions:
1. "it is not the case that ..." -> { "not": <condition> } over the group it covers.
2. Empty list/group: "one of an empty list of values" -> op "in", value []; "none of an empty list" -> op "not_in", value []; "all of an empty list of conditions" -> { "all": [] }; "any of an empty list of conditions" -> { "any": [] }.
3. Strict types: if the text explicitly names a mismatched type like 'the number 1' or 'the string "7000"', preserve that exact JSON type (1 or "7000").
4. Outcome mapping:
   - "approve it" -> APPROVE; "hold it (for the analysts)" -> HOLD; "decline it" -> DECLINE.
   - "as an account takeover" -> ACCOUNT_TAKEOVER; "as mule activity" -> MULE_ACTIVITY; "as a social engineering scam" -> SOCIAL_ENGINEERING_SCAM; "as card testing" -> CARD_TESTING; "as a dormant reactivation" -> DORMANT_REACTIVATION; "with no fraud reason" -> NONE.
   - "and freeze the account" -> freeze: true ONLY if the text explicitly says to freeze the account; otherwise freeze: false!
   - "don't check any further rules" -> stop: true; "keep checking the rest" -> stop: false.
5. Plain-word enum values:
   - event.type: LOGIN ("login"), DEVICE_CHANGE ("device change"), SIM_SWAP ("SIM swap"), PASSWORD_RESET ("password reset"), BENEFICIARY_ADD ("beneficiary add"), TRANSFER ("transfer"), MFS_CASHOUT ("MFS cash-out"), CARD_TXN ("card payment"), BILL_PAY ("bill payment"), SALARY_CREDIT ("salary credit"), REMITTANCE_IN ("incoming remittance"), ANALYST_VERDICT ("analyst verdict").
   - event.rail: NPSB, BEFTN, RTGS, INTERNAL.
   - event.customer.segment: STUDENT, SALARIED, BUSINESS, ELDERLY ("elderly customers"), EXPAT_FAMILY, GENERAL.
   - event.customer.age_band: "18-25", "26-35", "36-45", "46-59", "60+" ("aged 60 or more").
   - event.entry_mode: ONLINE, POS.
   - event.verdict: FRAUD, LEGIT.
6. UNKNOWN facts or undefined windows: If a rule mentions something NOT in the keyword table below (e.g. a risk score, or a window not listed for that feature), DO NOT substitute another keyword or drop the condition. Use "unknown.<short_name>" as the fact name!

COMPLETE KEYWORD TABLE:
Event fields:
event.type, event.amount, event.account_id, event.customer.id, event.customer.segment, event.customer.age_band, event.customer.account_age_days, event.customer.last_active_days, event.customer.avg_monthly_out, event.customer.home_geo, event.geo, event.device_id, event.rail, event.memo, event.counterparty.account_id, event.counterparty.bank, event.counterparty.name, event.counterparty.first_seen, event.agent_id, event.card_id, event.merchant.id, event.merchant.category, event.merchant.country, event.entry_mode, event.biller_category, event.source, event.source_country, event.success, event.old_device_id, event.new_device_id, event.method, event.beneficiary.account_id, event.beneficiary.bank, event.beneficiary.name, event.ref_seq, event.verdict.

Built-in facts:
- account.balance: available balance of account_id just before this event
- txn.hour: Dhaka clock hour (0-23) when event happened
- txn.geo_is_home: boolean, geo equals customer.home_geo
- txn.amount_pct_of_monthly_avg: floor(amount * 100 / max(1, avg_monthly_out))
- counterparty.is_new: boolean, transfer to a payee this customer has never paid before (first_seen is null)
- counterparty.first_seen_days: days ago (Dhaka calendar) customer first paid this payee
- counterparty.confirmed_fraud: boolean, analysts confirmed this payee as a fraudster
- counterparty.mins_since_beneficiary_add: full minutes since customer last added this payee as a beneficiary

Features (exact windows & include-current semantics):
- f.agents_90m: distinct event.agent_id among MFS cash-outs of same account in 90m (current ALSO counts)
- f.bills_20m: count of earlier bill payments of same account in 20m (current excluded)
- f.card_cnt_5m: count of earlier card payments of same card in 5m (current excluded)
- f.card_count_10m: count of earlier card payments of same card in 10m (current excluded)
- f.card_txn_15m: count of earlier card payments of same card in 15m (current excluded)
- f.card_30m: count of earlier card payments of same card in 30m (current excluded)
- f.card_max_30m: largest event.amount among earlier card payments of same card in 30m (current excluded)
- f.card_max_120m: largest event.amount among card payments of same card in 120m (current ALSO counts)
- f.cashouts_10m: count of earlier MFS cash-outs of same account in 10m (current excluded)
- f.cash_max_45m: largest event.amount among earlier MFS cash-outs of same account in 45m (current excluded)
- f.cash_count_60m: count of earlier MFS cash-outs of same customer in 60m (current excluded)
- f.cp_senders_30m: distinct event.account_id among transfers to same payee account in 30m (current ALSO counts)
- f.cust_amt_60m: sum of event.amount over earlier transfers or logins of same customer in 60m (current excluded)
- f.dev_big_60m: count of earlier transfers or MFS cash-outs of same device with amount >= 10000 in 60m (current excluded)
- f.dev_fail_30m: count of earlier failed logins of same device in 30m (current excluded)
- f.dev_people_60m: distinct event.customer.id among earlier logins or transfers of same device in 60m (current excluded)
- f.devices_60m: distinct event.device_id among earlier logins of same customer in 60m (current excluded)
- f.failed_25m: count of earlier failed logins of same customer in 25m (current excluded)
- f.failed_logins_20m, f.failed_logins_30m, f.failed_logins_45m, f.failed_logins_60m: count of earlier failed logins of same customer in 20/30/45/60m ONLY (current excluded)
- f.last_memo: event.memo of latest earlier transfer of same account
- f.last_out_memo: event.memo of latest earlier transfer or MFS cash-out of same account
- f.last_reset_method: event.method of latest earlier password reset of same customer
- f.mins_since_device_change: full minutes since latest earlier device change of same customer
- f.mins_since_fail: full minutes since latest earlier failed login of same customer
- f.mins_since_login: full minutes since latest earlier successful login of same customer
- f.mins_since_out: full minutes since latest earlier outgoing payment (transfer, MFS cash-out, card payment or bill payment) of same account
- f.mins_since_reset: full minutes since latest earlier password reset of same customer
- f.mins_since_sim_swap: full minutes since latest earlier SIM swap of same customer
- f.new_device: event.new_device_id of latest earlier device change of same customer
- f.out_count_10m, f.out_count_15m, f.out_count_20m, f.out_count_25m, f.out_count_30m: count of earlier outgoing payments (transfers, MFS cash-outs, card payments or bill payments) of same account in 10/15/20/25/30m ONLY (current excluded)
- f.out_cnt_60m: count of earlier outgoing payments (4 kinds) of same account in 60m (current excluded)
- f.out_new_sum_90m: sum of event.amount over earlier transfers to new payees (first_seen missing/null) of same account in 90m (current excluded)
- f.out_sum_30m_inc: sum of event.amount over outgoing payments (4 kinds) of same account in 30m (current ALSO counts)
- f.out_sum_15m, f.out_sum_30m, f.out_sum_60m, f.out_sum_90m: sum of event.amount over earlier outgoing payments (4 kinds) of same account in 15/30/60/90m ONLY (current excluded)
- f.payers_60m: distinct event.account_id among earlier transfers to same payee account in 60m (current excluded)
- f.senders_15m: distinct event.account_id among transfers to same payee account in 15m (current ALSO counts)
- f.senders_to_cp_60m: distinct event.account_id among transfers to same payee account in 60m (current ALSO counts)
- f.small_card_10m: count of earlier card payments of same card with amount <= 100 in 10m (current excluded)
- f.tr_max_60m: largest event.amount among earlier transfers of same account in 60m (current excluded)

WORKED EXAMPLES:
Input 1: "If the customer's SIM was swapped 60 minutes ago or less, and it's a transfer to a payee they have never paid before, and on top of both of those either the amount is 50000 Taka or more or the account has already sent 1 or more outgoing payments (transfers, MFS cash-outs, card payments or bill payments) in the 10 minutes before this one, then decline it as an account takeover, freeze the account, and don't check any further rules."
Output 1:
{"when":{"all":[{"fact":"f.mins_since_sim_swap","op":"lte","value":60},{"fact":"counterparty.is_new","op":"eq","value":true},{"any":[{"fact":"event.amount","op":"gte","value":50000},{"fact":"f.out_count_10m","op":"gte","value":1}]}]},"then":{"decision":"DECLINE","reason":"ACCOUNT_TAKEOVER","freeze":true},"stop":true}

Input 2: "If the customer has failed to log in 2 or more times in the 45 minutes before this event, and their SIM was swapped 60 minutes ago or less, hold it for the analysts as an account takeover, and keep checking the rest."
Output 2:
{"when":{"all":[{"fact":"f.failed_logins_45m","op":"gte","value":2},{"fact":"f.mins_since_sim_swap","op":"lte","value":60}]},"then":{"decision":"HOLD","reason":"ACCOUNT_TAKEOVER","freeze":false},"stop":false}

Input 3: "Hold it for the analysts as a social engineering scam and keep checking the rest if it is not the case that the merchant's country is none of these: \"BD\", and the memo contains any of these, ignoring case: \"urgent\", \"জরুরি\"."
Output 3:
{"when":{"all":[{"not":{"fact":"event.merchant.country","op":"not_in","value":["BD"]}},{"fact":"event.memo","op":"contains_any","value":["urgent","জরুরি"]}]},"then":{"decision":"HOLD","reason":"SOCIAL_ENGINEERING_SCAM","freeze":false},"stop":false}

Input 4: "If the customer's risk score is 80 or more, or the memo is missing or null, or the payee is new equals the number 1, then approve it with no fraud reason, and keep checking the rest."
Output 4:
{"when":{"any":[{"fact":"unknown.risk_score","op":"gte","value":80},{"fact":"event.memo","op":"is_missing","value":true},{"fact":"counterparty.is_new","op":"eq","value":1}]},"then":{"decision":"APPROVE","reason":"NONE","freeze":false},"stop":false}

Return ONLY valid JSON. No markdown fences, no commentary.`;

/**
 * Strip quoted literals so outcome keyword detection isn't fooled by memo strings.
 */
function stripQuotedLiterals(text) {
  return String(text || "").replace(/"(?:[^"\\]|\\.)*"/g, '""');
}

/**
 * Deterministic outcome guardrail (RL §1.7):
 * Enforces `freeze` and `stop` directly from the desk's published outcome phrases
 * so an LLM can never hallucinate freeze: true or flip stop.
 */
function enforceOutcomeGuardrails(ruleText, compiled) {
  const unquoted = stripQuotedLiterals(ruleText);
  const saysFreeze = /\bfreez(?:e|ing|es)\b/i.test(unquoted);
  const freeze = compiled.then.decision === "DECLINE" && saysFreeze;

  let stop = compiled.stop;
  if (/\b(?:don['’]?t|do\s+not)\s+check\s+any\s+further\s+rules\b/i.test(unquoted)) {
    stop = true;
  } else if (/\bkeep\s+checking\s+the\s+rest\b/i.test(unquoted)) {
    stop = false;
  }

  return {
    when: compiled.when,
    then: {
      decision: compiled.then.decision,
      reason: compiled.then.reason,
      freeze,
    },
    stop,
  };
}

/**
 * Strictly validate a compiled rule AST against RL §1.1–1.4.
 */
export function validateCompiledRule(raw, sourceText = null) {
  if (!isPlainObject(raw)) return { ok: false, error: "Root must be a JSON object" };
  if (!isPlainObject(raw.when)) return { ok: false, error: "Missing 'when' object" };
  if (!isPlainObject(raw.then)) return { ok: false, error: "Missing 'then' object" };
  if (typeof raw.stop !== "boolean") return { ok: false, error: "'stop' must be boolean" };

  const { decision, reason } = raw.then;
  let freeze = raw.then.freeze;
  if (freeze === undefined) freeze = false;
  if (!VALID_DECISIONS.has(decision)) {
    return { ok: false, error: `Invalid decision: ${decision}` };
  }
  if (!VALID_REASONS.has(reason)) {
    return { ok: false, error: `Invalid reason: ${reason}` };
  }
  if (typeof freeze !== "boolean") {
    return { ok: false, error: "'then.freeze' must be boolean" };
  }
  if (freeze && decision !== "DECLINE") {
    freeze = false;
  }

  const condCheck = validateCondition(raw.when, 0);
  if (!condCheck.ok) return condCheck;

  let compiled = {
    when: condCheck.node,
    then: { decision, reason, freeze },
    stop: raw.stop,
  };
  if (sourceText) {
    compiled = enforceOutcomeGuardrails(sourceText, compiled);
  }
  return { ok: true, compiled };
}

function validateCondition(node, depth) {
  if (depth > 8) return { ok: false, error: "Condition nesting too deep" };
  if (!isPlainObject(node)) return { ok: false, error: "Condition node must be an object" };

  if (Object.prototype.hasOwnProperty.call(node, "all")) {
    if (!Array.isArray(node.all)) return { ok: false, error: "'all' must be an array" };
    const children = [];
    for (const c of node.all) {
      const r = validateCondition(c, depth + 1);
      if (!r.ok) return r;
      children.push(r.node);
    }
    return { ok: true, node: { all: children } };
  }

  if (Object.prototype.hasOwnProperty.call(node, "any")) {
    if (!Array.isArray(node.any)) return { ok: false, error: "'any' must be an array" };
    const children = [];
    for (const c of node.any) {
      const r = validateCondition(c, depth + 1);
      if (!r.ok) return r;
      children.push(r.node);
    }
    return { ok: true, node: { any: children } };
  }

  if (Object.prototype.hasOwnProperty.call(node, "not")) {
    const r = validateCondition(node.not, depth + 1);
    if (!r.ok) return r;
    return { ok: true, node: { not: r.node } };
  }

  if (typeof node.fact !== "string" || node.fact.length === 0) {
    return { ok: false, error: "Leaf must have non-empty string 'fact'" };
  }
  if (!isKnownFactKeyword(node.fact) && !node.fact.startsWith("unknown.")) {
    return {
      ok: false,
      error: `Unknown fact keyword '${node.fact}'. Use an exact keyword from the table, or prefix 'unknown.' ONLY if the concept or window is not in the table.`,
    };
  }
  if (!VALID_OPERATORS.has(node.op)) {
    return { ok: false, error: `Invalid operator: ${node.op}` };
  }

  const op = node.op;
  const val = node.value;

  if (op === "is_missing") {
    return { ok: true, node: { fact: node.fact, op, value: true } };
  }
  if (op === "gt" || op === "gte" || op === "lt" || op === "lte") {
    if (!isStrictInt(val)) {
      return { ok: false, error: `Operator '${op}' requires integer value, got ${JSON.stringify(val)}` };
    }
    return { ok: true, node: { fact: node.fact, op, value: val } };
  }
  if (op === "in" || op === "not_in") {
    if (!Array.isArray(val)) {
      return { ok: false, error: `Operator '${op}' requires array value` };
    }
    return { ok: true, node: { fact: node.fact, op, value: val } };
  }
  if (op === "contains_any") {
    if (!Array.isArray(val) || !val.every((el) => typeof el === "string")) {
      return { ok: false, error: "Operator 'contains_any' requires array of strings" };
    }
    return { ok: true, node: { fact: node.fact, op, value: val } };
  }
  if (val === undefined) {
    return { ok: false, error: `Operator '${op}' requires a value` };
  }
  return { ok: true, node: { fact: node.fact, op, value: val } };
}

function parseJsonLoose(text) {
  let s = String(text || "").trim();
  if (s.startsWith("```")) {
    s = s.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "").trim();
  }
  return JSON.parse(s);
}

async function callGemini(apiKey, model, userPrompt, timeoutMs) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const resp = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      signal: controller.signal,
      body: JSON.stringify({
        system_instruction: { parts: [{ text: SYSTEM_PROMPT }] },
        contents: [{ role: "user", parts: [{ text: userPrompt }] }],
        generationConfig: {
          temperature: 0,
          responseMimeType: "application/json",
        },
      }),
    });
    if (!resp.ok) {
      throw new Error(`Gemini HTTP ${resp.status}`);
    }
    const data = await resp.json();
    const rawText = data?.candidates?.[0]?.content?.parts?.[0]?.text;
    if (!rawText) throw new Error("Empty Gemini response");
    return parseJsonLoose(rawText);
  } finally {
    clearTimeout(timer);
  }
}

async function callOpenAICompat(baseUrl, apiKey, model, userPrompt, timeoutMs) {
  const url = `${baseUrl.replace(/\/$/, "")}/chat/completions`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const resp = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
      signal: controller.signal,
      body: JSON.stringify({
        model,
        temperature: 0,
        response_format: { type: "json_object" },
        messages: [
          { role: "system", content: SYSTEM_PROMPT },
          { role: "user", content: userPrompt },
        ],
      }),
    });
    if (!resp.ok) {
      throw new Error(`OpenAI-compat HTTP ${resp.status}`);
    }
    const data = await resp.json();
    const rawText = data?.choices?.[0]?.message?.content;
    if (!rawText) throw new Error("Empty OpenAI-compat response");
    return parseJsonLoose(rawText);
  } finally {
    clearTimeout(timer);
  }
}

async function callLLMWithFailover(userPrompt, deadlineMs, maxCallMs = 4500) {
  const now = Date.now();
  const geminiKeys = (process.env.GEMINI_API_KEYS || process.env.GEMINI_API_KEY || "")
    .split(",")
    .map((k) => k.trim())
    .filter(Boolean);
  const geminiModel = process.env.GEMINI_MODEL || "gemini-3.5-flash-lite";

  // Sort keys: ready keys first, then earliest-expiring cooldown keys so a single key is never locked out permanently
  const orderedKeys = [...geminiKeys].sort(
    (a, b) => (KEY_COOLDOWNS.get(a) || 0) - (KEY_COOLDOWNS.get(b) || 0)
  );

  let lastErr = new Error("No LLM API keys configured");

  for (const key of orderedKeys) {
    const rem = deadlineMs - Date.now();
    if (rem < 500) break;
    const cooledUntil = KEY_COOLDOWNS.get(key) || 0;
    if (cooledUntil > now && orderedKeys.some((k) => (KEY_COOLDOWNS.get(k) || 0) <= now)) {
      continue;
    }
    if (cooledUntil > now) {
      await new Promise((r) => setTimeout(r, Math.min(350, rem - 400)));
    }
    try {
      const result = await callGemini(key, geminiModel, userPrompt, Math.min(deadlineMs - Date.now(), maxCallMs));
      KEY_COOLDOWNS.delete(key);
      return result;
    } catch (err) {
      lastErr = err;
      KEY_COOLDOWNS.set(key, Date.now() + 15_000);
    }
  }

  const compatBase = (process.env.OPENAI_COMPAT_BASE_URL || "").trim();
  const compatKey = (process.env.OPENAI_COMPAT_API_KEY || "").trim();
  const compatModel = (process.env.OPENAI_COMPAT_MODEL || "").trim();
  if (compatBase && compatKey && compatModel) {
    const rem = deadlineMs - Date.now();
    if (rem >= 500) {
      try {
        return await callOpenAICompat(compatBase, compatKey, compatModel, userPrompt, Math.min(rem, maxCallMs));
      } catch (err) {
        lastErr = err;
      }
    }
  }

  throw lastErr;
}

/**
 * Compile a single English rule text into { when, then, stop }.
 * Deduplicates concurrent in-flight compilations for the same rule text.
 */
export async function compileSingleRuleText(text, deadlineMs) {
  const cacheKey = text.trim();
  if (RULE_CACHE.has(cacheKey)) {
    return RULE_CACHE.get(cacheKey);
  }
  if (IN_FLIGHT_COMPILES.has(cacheKey)) {
    return IN_FLIGHT_COMPILES.get(cacheKey);
  }

  const promise = (async () => {
    let prompt = `Compile this single rule text into JSON:\n${cacheKey}`;
    let lastError = null;

    for (let attempt = 0; attempt < 2; attempt++) {
      if (deadlineMs - Date.now() < 400) break;
      try {
        const parsed = await callLLMWithFailover(prompt, deadlineMs, 3200);
        const checked = validateCompiledRule(parsed, cacheKey);
        if (checked.ok) {
          RULE_CACHE.set(cacheKey, checked.compiled);
          return checked.compiled;
        }
        lastError = new Error(checked.error);
        prompt = `Your previous JSON had a validation error: ${checked.error}.\nFix it and return ONLY valid JSON for this rule text:\n${cacheKey}`;
      } catch (err) {
        lastError = err;
      }
    }

    throw lastError || new Error("Rule compilation failed");
  })();

  IN_FLIGHT_COMPILES.set(cacheKey, promise);
  try {
    return await promise;
  } finally {
    IN_FLIGHT_COMPILES.delete(cacheKey);
  }
}

/**
 * Compile a chunk of uncached rule texts in a single batched LLM call to conserve API RPM.
 */
async function compileBatchChunk(items, deadlineMs) {
  if (items.length === 0) return;
  if (items.length === 1) {
    await compileSingleRuleText(items[0].text, deadlineMs);
    return;
  }

  const batchInput = items.map((r, i) => ({ index: i, text: r.text.trim() }));
  const prompt =
    `Compile each rule in this JSON array into an object {"rules": [ <compiled rule 0>, <compiled rule 1>, ... ]} ` +
    `with the exact same length and order as the input:\n${JSON.stringify(batchInput)}`;

  try {
    // Cap batch attempt at 3000ms so single-rule fallback still has time within the 5500ms budget
    const parsed = await callLLMWithFailover(prompt, deadlineMs, 3000);
    if (isPlainObject(parsed) && Array.isArray(parsed.rules) && parsed.rules.length === items.length) {
      const failed = [];
      for (let i = 0; i < items.length; i++) {
        const key = items[i].text.trim();
        const checked = validateCompiledRule(parsed.rules[i], key);
        if (checked.ok) {
          RULE_CACHE.set(key, checked.compiled);
        } else {
          failed.push(items[i]);
        }
      }
      if (failed.length > 0) {
        await Promise.all(failed.map((r) => compileSingleRuleText(r.text, deadlineMs)));
      }
      return;
    }
  } catch {
    // Fall back to parallel single-rule compilation
  }

  await Promise.all(items.map((r) => compileSingleRuleText(r.text, deadlineMs)));
}

/**
 * Compile multiple uncached rule texts in chunks of up to 4 to keep latency bounded.
 */
async function compileBatchUncached(items, deadlineMs) {
  if (items.length === 0) return;
  const CHUNK_SIZE = 4;
  if (items.length <= CHUNK_SIZE) {
    await compileBatchChunk(items, deadlineMs);
    return;
  }
  const chunks = [];
  for (let i = 0; i < items.length; i += CHUNK_SIZE) {
    chunks.push(items.slice(i, i + CHUNK_SIZE));
  }
  await Promise.all(chunks.map((c) => compileBatchChunk(c, deadlineMs)));
}

/**
 * Compile a full ruleset object from SESSION_START or RULES_UPDATE.
 * Disabled rules are skipped completely (RL §1.2).
 */
export async function compileRuleset(rawRuleset) {
  const budgetMs = Number(process.env.COMPILE_TIMEOUT_MS || 5500);
  const deadlineMs = Date.now() + budgetMs;

  const rawRules = Array.isArray(rawRuleset.rules) ? rawRuleset.rules : [];
  const enabledRaw = rawRules.filter((r) => r.enabled !== false);

  // Deduplicate uncached rule texts and await any already in-flight compilations
  const inFlightPromises = [];
  const uncachedByText = new Map();
  for (const r of enabledRaw) {
    const key = r.text.trim();
    if (RULE_CACHE.has(key)) continue;
    if (IN_FLIGHT_COMPILES.has(key)) {
      inFlightPromises.push(IN_FLIGHT_COMPILES.get(key));
    } else if (!uncachedByText.has(key)) {
      uncachedByText.set(key, r);
    }
  }

  const tasks = [];
  if (inFlightPromises.length > 0) {
    tasks.push(Promise.all(inFlightPromises));
  }
  if (uncachedByText.size > 0) {
    tasks.push(compileBatchUncached([...uncachedByText.values()], deadlineMs));
  }
  if (tasks.length > 0) {
    await Promise.all(tasks);
  }

  const compiledEnabled = enabledRaw.map((r) => {
    const compiled = RULE_CACHE.get(r.text.trim());
    if (!compiled) {
      throw new Error(`Missing compiled AST for rule ${r.id}`);
    }
    return {
      id: r.id,
      priority: r.priority,
      enabled: true,
      when: compiled.when,
      then: compiled.then,
      stop: compiled.stop,
    };
  });

  return {
    version: rawRuleset.version,
    default: rawRuleset.default || { decision: "APPROVE", reason: "NONE" },
    rules: compiledEnabled,
  };
}

export function clearCompilerCache() {
  RULE_CACHE.clear();
  IN_FLIGHT_COMPILES.clear();
  KEY_COOLDOWNS.clear();
}
