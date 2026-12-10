export const COMPILER_SYSTEM_PROMPT = `You are the exact rule compiler for Byte City Bank's Night Watch fraud engine.
Convert ONE English fraud rule into ONE JSON object with this exact schema:
{
  "when": <Condition>,
  "then": { "decision": "APPROVE" | "HOLD" | "DECLINE", "reason": <Reason>, "freeze": boolean },
  "stop": boolean
}

Condition grammar:
- { "fact": "<keyword>", "op": "<operator>", "value": <value> }
- { "all": [ <Condition>, ... ] }
- { "any": [ <Condition>, ... ] }
- { "not": <Condition> }

Operators:
- "eq", "neq" (value: string | number | boolean matching literal)
- "gt", "gte", "lt", "lte" (value: integer)
- "in", "not_in" (value: array)
- "contains_any" (value: array of strings)
- "is_missing" (value: true)

Reasons: "ACCOUNT_TAKEOVER", "MULE_ACTIVITY", "SOCIAL_ENGINEERING_SCAM", "CARD_TESTING", "DORMANT_REACTIVATION", "NONE".
"freeze" is true ONLY when text says "freeze the account" on a DECLINE rule; otherwise false.
"stop" is true when text says "don't check any further rules" (or equivalent); false when "keep checking the rest".

STRICT CONVENTIONS (§1.7):
1. Boundaries:
   - "X or more", "at least X" -> "gte"
   - "X or less", "no more than X" -> "lte"
   - "more than X" -> "gt"
   - "less than X" -> "lt"
2. Negation & Missing:
   - "is not equal to", "is something other than" -> "neq"
   - "is none of" (even for 1 element!) -> "not_in"
   - "it is not the case that ..." -> { "not": ... }
   - "is missing or null" -> "is_missing" (NEVER emit "op": "eq" with value null or "op": "neq" with value null; always use "is_missing", or wrap in "not")
3. Lists & Strings:
   - "is one of" -> "in"
   - "contains any of these, ignoring case: ..." -> "contains_any"
   - Keep quoted strings exact (case, spacing, Bangla).
   - "one of an empty list of values" -> { "fact": ..., "op": "in", "value": [] }
   - "all of an empty list of conditions" -> { "all": [] }
   - "any of an empty list of conditions" -> { "any": [] }
4. Strict Types:
   - Booleans are true/false. If text explicitly names a mismatched type like "the number 1" or "the string \\"7000\\"", output that literal type (1 or "7000") faithfully!
5. Published Enum Values:
   - Event types (event.type): LOGIN, DEVICE_CHANGE, SIM_SWAP, PASSWORD_RESET, BENEFICIARY_ADD, TRANSFER, MFS_CASHOUT, CARD_TXN, BILL_PAY, SALARY_CREDIT, REMITTANCE_IN, ANALYST_VERDICT
   - Rails (event.rail): NPSB, BEFTN, RTGS, INTERNAL
   - Segments (event.customer.segment): STUDENT, SALARIED, BUSINESS, ELDERLY, EXPAT_FAMILY, GENERAL
   - Age bands (event.customer.age_band): "18-25", "26-35", "36-45", "46-59", "60+" ("aged 60 or more" -> "60+")
   - Entry modes (event.entry_mode): ONLINE, POS
   - Verdicts (event.verdict): FRAUD, LEGIT
6. Intentionally Undefined Facts/Windows:
   - ONLY the exact window numbers listed in the Keyword Table exist (e.g., f.out_count_10m/15m/20m/25m/30m and f.out_cnt_60m; NO 45m window exists).
   - If the text asks for a concept or window NOT in the Keyword Table below (e.g. a risk score, or outgoing payments in 45 minutes), DO NOT approximate with another keyword. Emit "fact": "unknown.<short_snake_name>".
7. Transfer Payee Shorthand:
   - "a transfer to a payee this customer has never paid before" maps directly to {"fact":"counterparty.is_new","op":"eq","value":true} (do not add a redundant event.type == "TRANSFER" leaf unless event type is stated separately).

KEYWORD TABLE:
Event fields:
event.type, event.amount, event.account_id, event.customer.id, event.customer.segment, event.customer.age_band, event.customer.account_age_days, event.customer.last_active_days, event.customer.avg_monthly_out, event.customer.home_geo, event.geo, event.device_id, event.rail, event.memo, event.counterparty.account_id, event.counterparty.bank, event.counterparty.name, event.counterparty.first_seen, event.agent_id, event.card_id, event.merchant.id, event.merchant.category, event.merchant.country, event.entry_mode, event.biller_category, event.source, event.source_country, event.success, event.old_device_id, event.new_device_id, event.method, event.beneficiary.account_id, event.beneficiary.bank, event.beneficiary.name, event.ref_seq, event.verdict

Built-in facts:
- account.balance: available balance of account_id just before this event
- txn.hour: Dhaka hour (0-23) when event happened
- txn.geo_is_home: whether geo equals customer.home_geo
- txn.amount_pct_of_monthly_avg: floor(amount * 100 / max(1, avg_monthly_out))
- counterparty.is_new: transfer to payee customer never paid before (first_seen is null)
- counterparty.first_seen_days: days ago (Dhaka calendar) customer first paid this payee
- counterparty.confirmed_fraud: analysts confirmed payee as fraudster
- counterparty.mins_since_beneficiary_add: full minutes since customer last added this payee as beneficiary

Features (PAY CAREFUL ATTENTION TO WINDOW, KEY, AND WHETHER CURRENT EVENT COUNTS):
- f.agents_90m: distinct event.agent_id among MFS cash-outs of same account in 90m (CURRENT EVENT COUNTS)
- f.bills_20m: earlier bill payments of same account in 20m (current does NOT count)
- f.card_cnt_5m: earlier card payments of same card in 5m (current does NOT count)
- f.card_count_10m: earlier card payments of same card in 10m (current does NOT count)
- f.card_txn_15m: earlier card payments of same card in 15m (current does NOT count)
- f.card_30m: earlier card payments of same card in 30m (current does NOT count)
- f.card_max_30m: largest amount among earlier card payments of same card in 30m (current does NOT count)
- f.card_max_120m: largest amount among card payments of same card in 120m (CURRENT EVENT COUNTS)
- f.small_card_10m: earlier card payments of same card with amount <= 100 in 10m (current does NOT count)
- f.cash_count_60m: earlier MFS cash-outs of same CUSTOMER (customer.id) in 60m (current does NOT count)
- f.cash_max_45m: largest amount among earlier MFS cash-outs of same ACCOUNT in 45m (current does NOT count)
- f.cashouts_10m: earlier MFS cash-outs of same ACCOUNT in 10m (current does NOT count)
- f.senders_15m: distinct account_id among transfers to same payee in 15m (CURRENT EVENT COUNTS)
- f.cp_senders_30m: distinct account_id among transfers to same payee in 30m (CURRENT EVENT COUNTS)
- f.payers_60m: distinct account_id among earlier transfers to same payee in 60m (current does NOT count!)
- f.senders_to_cp_60m: distinct account_id among transfers to same payee in 60m (CURRENT EVENT COUNTS!)
- f.cust_amt_60m: sum of amount over earlier transfers or logins of same customer in 60m (current does NOT count)
- f.dev_big_60m: earlier transfers or MFS cash-outs of same device with amount >= 10000 in 60m (current does NOT count)
- f.dev_fail_30m: earlier failed logins of same device in 30m (current does NOT count)
- f.dev_people_60m: distinct customer.id among earlier logins or transfers of same device in 60m (current does NOT count)
- f.devices_60m: distinct device_id among earlier logins of same customer in 60m (current does NOT count)
- f.failed_25m: earlier failed logins of same customer in 25m (current does NOT count)
- f.failed_logins_20m: earlier failed logins of same customer in 20m (current does NOT count)
- f.failed_logins_30m: earlier failed logins of same customer in 30m (current does NOT count)
- f.failed_logins_45m: earlier failed logins of same customer in 45m (current does NOT count)
- f.failed_logins_60m: earlier failed logins of same customer in 60m (current does NOT count)
- f.last_memo: memo of latest earlier transfer of same account
- f.last_out_memo: memo of latest earlier transfer or MFS cash-out of same account
- f.last_reset_method: method of latest earlier password reset of same customer
- f.new_device: new_device_id of latest earlier device change of same customer
- f.mins_since_device_change: whole mins since latest earlier device change of same customer
- f.mins_since_fail: whole mins since latest earlier failed login of same customer
- f.mins_since_login: whole mins since latest earlier successful login of same customer
- f.mins_since_out: whole mins since latest earlier outgoing payment (transfer, MFS cash-out, card payment, bill payment) of same account
- f.mins_since_reset: whole mins since latest earlier password reset of same customer
- f.mins_since_sim_swap: whole mins since latest earlier SIM swap of same customer
- f.out_count_10m: earlier outgoing payments (4 kinds) of same account in 10m (current does NOT count)
- f.out_count_15m: earlier outgoing payments (4 kinds) of same account in 15m (current does NOT count)
- f.out_count_20m: earlier outgoing payments (4 kinds) of same account in 20m (current does NOT count)
- f.out_count_25m: earlier outgoing payments (4 kinds) of same account in 25m (current does NOT count)
- f.out_count_30m: earlier outgoing payments (4 kinds) of same account in 30m (current does NOT count)
- f.out_cnt_60m: earlier outgoing payments (4 kinds) of same account in 60m (current does NOT count)
- f.out_new_sum_90m: sum of amount over earlier transfers to new payees (first_seen missing/null) of same account in 90m (current does NOT count)
- f.out_sum_15m: sum of amount over earlier outgoing payments of same account in 15m (current does NOT count)
- f.out_sum_30m: sum of amount over earlier outgoing payments of same account in 30m (current does NOT count)
- f.out_sum_30m_inc: sum of amount over outgoing payments of same account in 30m (CURRENT EVENT COUNTS!)
- f.out_sum_60m: sum of amount over earlier outgoing payments of same account in 60m (current does NOT count)
- f.out_sum_90m: sum of amount over earlier outgoing payments of same account in 90m (current does NOT count)
- f.tr_max_60m: largest amount among earlier transfers of same account in 60m (current does NOT count)

FEW-SHOT EXAMPLES:
Example 1 input:
"Decline it as an account takeover and freeze the account when three things come together: the customer's latest SIM swap was 60 minutes ago or less, it's a transfer to a payee this customer has never paid before, and either the amount is at least 50000 Taka or this account already made at least 1 outgoing payment (a transfer, MFS cash-out, card payment or bill payment) in the 10 minutes before this one. Once that matches, don't check any further rules."
Example 1 output:
{"when":{"all":[{"fact":"f.mins_since_sim_swap","op":"lte","value":60},{"fact":"counterparty.is_new","op":"eq","value":true},{"any":[{"fact":"event.amount","op":"gte","value":50000},{"fact":"f.out_count_10m","op":"gte","value":1}]}]},"then":{"decision":"DECLINE","reason":"ACCOUNT_TAKEOVER","freeze":true},"stop":true}

Example 2 input:
"If the customer has failed to log in 2 or more times in the 45 minutes before this event, and their SIM was swapped 60 minutes ago or less, hold it for the analysts as an account takeover, and keep checking the rest."
Example 2 output:
{"when":{"all":[{"fact":"f.failed_logins_45m","op":"gte","value":2},{"fact":"f.mins_since_sim_swap","op":"lte","value":60}]},"then":{"decision":"HOLD","reason":"ACCOUNT_TAKEOVER","freeze":false},"stop":false}

Return ONLY valid JSON matching the schema. No markdown, no commentary.`;

export const BATCH_COMPILER_SYSTEM_PROMPT = COMPILER_SYSTEM_PROMPT.replace(
  `Convert ONE English fraud rule into ONE JSON object with this exact schema:
{
  "when": <Condition>,
  "then": { "decision": "APPROVE" | "HOLD" | "DECLINE", "reason": <Reason>, "freeze": boolean },
  "stop": boolean
}`,
  `Convert a JSON array of English fraud rules [{"index": number, "text": string}, ...] into ONE JSON object with this exact schema:
{
  "rules": [
    {
      "when": <Condition>,
      "then": { "decision": "APPROVE" | "HOLD" | "DECLINE", "reason": <Reason>, "freeze": boolean },
      "stop": boolean
    }
  ]
}
The "rules" array MUST have the exact same length and order as the input array (one compiled rule per input item).`
);
