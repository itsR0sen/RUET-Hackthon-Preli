export const EVENT_TYPES = new Set([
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

export const MONEY_IN_TYPES = new Set([
  "SALARY_CREDIT",
  "REMITTANCE_IN",
]);

export const MONEY_OUT_TYPES = new Set([
  "TRANSFER",
  "MFS_CASHOUT",
  "CARD_TXN",
  "BILL_PAY",
]);

export const MONEY_TYPES = new Set([
  ...MONEY_IN_TYPES,
  ...MONEY_OUT_TYPES,
]);

export const CUSTOMER_EVENT_TYPES = new Set([
  "BENEFICIARY_ADD",
  "BILL_PAY",
  "CARD_TXN",
  "DEVICE_CHANGE",
  "LOGIN",
  "MFS_CASHOUT",
  "PASSWORD_RESET",
  "REMITTANCE_IN",
  "SALARY_CREDIT",
  "SIM_SWAP",
  "TRANSFER",
]);

export const RAILS = new Set(["NPSB", "BEFTN", "RTGS", "INTERNAL"]);

export const ENTRY_MODES = new Set(["ONLINE", "POS"]);

export const VERDICTS = new Set(["FRAUD", "LEGIT"]);

export const SEGMENTS = new Set([
  "STUDENT",
  "SALARIED",
  "BUSINESS",
  "ELDERLY",
  "EXPAT_FAMILY",
  "GENERAL",
]);

export const AGE_BANDS = new Set(["18-25", "26-35", "36-45", "46-59", "60+"]);

export const DECISIONS = new Set(["APPROVE", "HOLD", "DECLINE"]);

export const DECISION_SEVERITY = Object.freeze({
  APPROVE: 1,
  HOLD: 2,
  DECLINE: 3,
});

export const FRAUD_REASONS = new Set([
  "ACCOUNT_TAKEOVER",
  "MULE_ACTIVITY",
  "SOCIAL_ENGINEERING_SCAM",
  "CARD_TESTING",
  "DORMANT_REACTIVATION",
  "NONE",
]);

export const OPERATORS = new Set([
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

export const ACK_RESPONSE = Object.freeze({
  decision: "ACK",
  reason_codes: ["NONE"],
  matched_rules: [],
  actions: [],
});
