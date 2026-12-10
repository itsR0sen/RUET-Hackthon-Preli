/**
 * Complete Keyword Registry from Night Watch Rule Language §2.
 * Every event type, event field, built-in fact, and feature spec is defined here.
 */

export const ALL_EVENT_TYPES = new Set([
  "ANALYST_VERDICT",
  "BENEFICIARY_ADD",
  "BILL_PAY",
  "CARD_TXN",
  "DEVICE_CHANGE",
  "LOGIN",
  "MFS_CASHOUT",
  "PASSWORD_RESET",
  "REMITTANCE_IN",
  "RULES_UPDATE",
  "SALARY_CREDIT",
  "SESSION_END",
  "SESSION_START",
  "SIM_SWAP",
  "TRANSFER",
]);

export const MONEY_IN_TYPES = new Set(["SALARY_CREDIT", "REMITTANCE_IN"]);
export const MONEY_OUT_TYPES = new Set(["TRANSFER", "MFS_CASHOUT", "CARD_TXN", "BILL_PAY"]);
export const MONEY_TYPES = new Set([...MONEY_IN_TYPES, ...MONEY_OUT_TYPES]);

export const VALID_RAILS = new Set(["NPSB", "BEFTN", "RTGS", "INTERNAL"]);
export const VALID_ENTRY_MODES = new Set(["ONLINE", "POS"]);
export const VALID_VERDICTS = new Set(["FRAUD", "LEGIT"]);
export const VALID_SEGMENTS = new Set([
  "STUDENT",
  "SALARIED",
  "BUSINESS",
  "ELDERLY",
  "EXPAT_FAMILY",
  "GENERAL",
]);
export const VALID_AGE_BANDS = new Set(["18-25", "26-35", "36-45", "46-59", "60+"]);

export const VALID_DECISIONS = new Set(["APPROVE", "HOLD", "DECLINE"]);
export const VALID_REASONS = new Set([
  "ACCOUNT_TAKEOVER",
  "MULE_ACTIVITY",
  "SOCIAL_ENGINEERING_SCAM",
  "CARD_TESTING",
  "DORMANT_REACTIVATION",
  "NONE",
]);

export const VALID_OPERATORS = new Set([
  "eq",
  "neq",
  "gt",
  "gte",
  "lt",
  "lte",
  "in",
  "not_in",
  "contains_any",
  "is_missing",
]);

export const EVENT_FIELD_KEYWORDS = new Set([
  "event.type",
  "event.amount",
  "event.account_id",
  "event.customer.id",
  "event.customer.segment",
  "event.customer.age_band",
  "event.customer.account_age_days",
  "event.customer.last_active_days",
  "event.customer.avg_monthly_out",
  "event.customer.home_geo",
  "event.geo",
  "event.device_id",
  "event.rail",
  "event.memo",
  "event.counterparty.account_id",
  "event.counterparty.bank",
  "event.counterparty.name",
  "event.counterparty.first_seen",
  "event.agent_id",
  "event.card_id",
  "event.merchant.id",
  "event.merchant.category",
  "event.merchant.country",
  "event.entry_mode",
  "event.biller_category",
  "event.source",
  "event.source_country",
  "event.success",
  "event.old_device_id",
  "event.new_device_id",
  "event.method",
  "event.beneficiary.account_id",
  "event.beneficiary.bank",
  "event.beneficiary.name",
  "event.ref_seq",
  "event.verdict",
]);

export const BUILTIN_FACT_KEYWORDS = new Set([
  "account.balance",
  "txn.hour",
  "txn.geo_is_home",
  "txn.amount_pct_of_monthly_avg",
  "counterparty.is_new",
  "counterparty.first_seen_days",
  "counterparty.confirmed_fraud",
  "counterparty.mins_since_beneficiary_add",
]);

const OUT_TYPES = ["TRANSFER", "MFS_CASHOUT", "CARD_TXN", "BILL_PAY"];

/** @type {Record<string, object>} */
export const FEATURE_SPECS = {
  "f.agents_90m": {
    kind: "distinct",
    field: "agent_id",
    types: ["MFS_CASHOUT"],
    key: "account_id",
    windowMin: 90,
    includeCurrent: true,
    empty: 0,
  },
  "f.bills_20m": {
    kind: "count",
    types: ["BILL_PAY"],
    key: "account_id",
    windowMin: 20,
    includeCurrent: false,
    empty: 0,
  },
  "f.card_30m": {
    kind: "count",
    types: ["CARD_TXN"],
    key: "card_id",
    windowMin: 30,
    includeCurrent: false,
    empty: 0,
  },
  "f.card_cnt_5m": {
    kind: "count",
    types: ["CARD_TXN"],
    key: "card_id",
    windowMin: 5,
    includeCurrent: false,
    empty: 0,
  },
  "f.card_count_10m": {
    kind: "count",
    types: ["CARD_TXN"],
    key: "card_id",
    windowMin: 10,
    includeCurrent: false,
    empty: 0,
  },
  "f.card_max_120m": {
    kind: "max",
    field: "amount",
    types: ["CARD_TXN"],
    key: "card_id",
    windowMin: 120,
    includeCurrent: true,
    empty: null,
  },
  "f.card_max_30m": {
    kind: "max",
    field: "amount",
    types: ["CARD_TXN"],
    key: "card_id",
    windowMin: 30,
    includeCurrent: false,
    empty: null,
  },
  "f.card_txn_15m": {
    kind: "count",
    types: ["CARD_TXN"],
    key: "card_id",
    windowMin: 15,
    includeCurrent: false,
    empty: 0,
  },
  "f.cash_count_60m": {
    kind: "count",
    types: ["MFS_CASHOUT"],
    key: "customer.id",
    windowMin: 60,
    includeCurrent: false,
    empty: 0,
  },
  "f.cash_max_45m": {
    kind: "max",
    field: "amount",
    types: ["MFS_CASHOUT"],
    key: "account_id",
    windowMin: 45,
    includeCurrent: false,
    empty: null,
  },
  "f.cashouts_10m": {
    kind: "count",
    types: ["MFS_CASHOUT"],
    key: "account_id",
    windowMin: 10,
    includeCurrent: false,
    empty: 0,
  },
  "f.cp_senders_30m": {
    kind: "distinct",
    field: "account_id",
    types: ["TRANSFER"],
    key: "counterparty.account_id",
    windowMin: 30,
    includeCurrent: true,
    empty: 0,
  },
  "f.cust_amt_60m": {
    kind: "sum",
    field: "amount",
    types: ["TRANSFER", "LOGIN"],
    key: "customer.id",
    windowMin: 60,
    includeCurrent: false,
    empty: 0,
  },
  "f.dev_big_60m": {
    kind: "count",
    types: ["TRANSFER", "MFS_CASHOUT"],
    key: "device_id",
    windowMin: 60,
    includeCurrent: false,
    filter: (e) => typeof e.amount === "number" && e.amount >= 10000,
    empty: 0,
  },
  "f.dev_fail_30m": {
    kind: "count",
    types: ["LOGIN"],
    key: "device_id",
    windowMin: 30,
    includeCurrent: false,
    filter: (e) => e.success === false,
    empty: 0,
  },
  "f.dev_people_60m": {
    kind: "distinct",
    field: "customer.id",
    types: ["LOGIN", "TRANSFER"],
    key: "device_id",
    windowMin: 60,
    includeCurrent: false,
    empty: 0,
  },
  "f.devices_60m": {
    kind: "distinct",
    field: "device_id",
    types: ["LOGIN"],
    key: "customer.id",
    windowMin: 60,
    includeCurrent: false,
    empty: 0,
  },
  "f.failed_25m": {
    kind: "count",
    types: ["LOGIN"],
    key: "customer.id",
    windowMin: 25,
    includeCurrent: false,
    filter: (e) => e.success === false,
    empty: 0,
  },
  "f.last_memo": {
    kind: "last_field",
    field: "memo",
    types: ["TRANSFER"],
    key: "account_id",
    empty: null,
  },
  "f.last_out_memo": {
    kind: "last_field",
    field: "memo",
    types: ["TRANSFER", "MFS_CASHOUT"],
    key: "account_id",
    empty: null,
  },
  "f.last_reset_method": {
    kind: "last_field",
    field: "method",
    types: ["PASSWORD_RESET"],
    key: "customer.id",
    empty: null,
  },
  "f.mins_since_device_change": {
    kind: "mins_since",
    types: ["DEVICE_CHANGE"],
    key: "customer.id",
    empty: null,
  },
  "f.mins_since_fail": {
    kind: "mins_since",
    types: ["LOGIN"],
    key: "customer.id",
    filter: (e) => e.success === false,
    empty: null,
  },
  "f.mins_since_login": {
    kind: "mins_since",
    types: ["LOGIN"],
    key: "customer.id",
    filter: (e) => e.success === true,
    empty: null,
  },
  "f.mins_since_out": {
    kind: "mins_since",
    types: OUT_TYPES,
    key: "account_id",
    empty: null,
  },
  "f.mins_since_reset": {
    kind: "mins_since",
    types: ["PASSWORD_RESET"],
    key: "customer.id",
    empty: null,
  },
  "f.mins_since_sim_swap": {
    kind: "mins_since",
    types: ["SIM_SWAP"],
    key: "customer.id",
    empty: null,
  },
  "f.new_device": {
    kind: "last_field",
    field: "new_device_id",
    types: ["DEVICE_CHANGE"],
    key: "customer.id",
    empty: null,
  },
  "f.out_cnt_60m": {
    kind: "count",
    types: OUT_TYPES,
    key: "account_id",
    windowMin: 60,
    includeCurrent: false,
    empty: 0,
  },
  "f.out_new_sum_90m": {
    kind: "sum",
    field: "amount",
    types: ["TRANSFER"],
    key: "account_id",
    windowMin: 90,
    includeCurrent: false,
    filter: (e) => !e.counterparty || e.counterparty.first_seen === null || e.counterparty.first_seen === undefined,
    empty: 0,
  },
  "f.out_sum_30m_inc": {
    kind: "sum",
    field: "amount",
    types: OUT_TYPES,
    key: "account_id",
    windowMin: 30,
    includeCurrent: true,
    empty: 0,
  },
  "f.payers_60m": {
    kind: "distinct",
    field: "account_id",
    types: ["TRANSFER"],
    key: "counterparty.account_id",
    windowMin: 60,
    includeCurrent: false,
    empty: 0,
  },
  "f.senders_15m": {
    kind: "distinct",
    field: "account_id",
    types: ["TRANSFER"],
    key: "counterparty.account_id",
    windowMin: 15,
    includeCurrent: true,
    empty: 0,
  },
  "f.senders_to_cp_60m": {
    kind: "distinct",
    field: "account_id",
    types: ["TRANSFER"],
    key: "counterparty.account_id",
    windowMin: 60,
    includeCurrent: true,
    empty: 0,
  },
  "f.small_card_10m": {
    kind: "count",
    types: ["CARD_TXN"],
    key: "card_id",
    windowMin: 10,
    includeCurrent: false,
    filter: (e) => typeof e.amount === "number" && e.amount <= 100,
    empty: 0,
  },
  "f.tr_max_60m": {
    kind: "max",
    field: "amount",
    types: ["TRANSFER"],
    key: "account_id",
    windowMin: 60,
    includeCurrent: false,
    empty: null,
  },
};

// Expand parameterised features strictly to their allowed windows (RL §2)
for (const n of [20, 30, 45, 60]) {
  FEATURE_SPECS[`f.failed_logins_${n}m`] = {
    kind: "count",
    types: ["LOGIN"],
    key: "customer.id",
    windowMin: n,
    includeCurrent: false,
    filter: (e) => e.success === false,
    empty: 0,
  };
}

for (const n of [10, 15, 20, 25, 30]) {
  FEATURE_SPECS[`f.out_count_${n}m`] = {
    kind: "count",
    types: OUT_TYPES,
    key: "account_id",
    windowMin: n,
    includeCurrent: false,
    empty: 0,
  };
}

for (const n of [15, 30, 60, 90]) {
  FEATURE_SPECS[`f.out_sum_${n}m`] = {
    kind: "sum",
    field: "amount",
    types: OUT_TYPES,
    key: "account_id",
    windowMin: n,
    includeCurrent: false,
    empty: 0,
  };
}

export const FEATURE_KEYWORDS = new Set(Object.keys(FEATURE_SPECS));

export function isKnownFactKeyword(name) {
  return (
    typeof name === "string" &&
    (EVENT_FIELD_KEYWORDS.has(name) ||
      BUILTIN_FACT_KEYWORDS.has(name) ||
      FEATURE_KEYWORDS.has(name))
  );
}

/**
 * Only built-in facts and known f.* features are echoed in response `facts` (PS §8.2).
 * Never echo `event.*` fields or unknown names.
 */
export function isGradableFactKeyword(name) {
  return (
    typeof name === "string" &&
    (BUILTIN_FACT_KEYWORDS.has(name) || FEATURE_KEYWORDS.has(name))
  );
}
