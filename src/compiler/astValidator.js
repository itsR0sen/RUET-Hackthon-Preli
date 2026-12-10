import { DECISIONS, FRAUD_REASONS, OPERATORS } from "../constants.js";

function isPlainObject(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function validateCondition(node, depth, errors) {
  if (depth > 8) {
    errors.push("Condition exceeds maximum nesting depth");
    return;
  }
  if (!isPlainObject(node)) {
    errors.push("Condition node must be an object");
    return;
  }

  const keys = Object.keys(node);
  if ("all" in node) {
    if (keys.length !== 1 || !Array.isArray(node.all)) {
      errors.push("Invalid 'all' condition node");
      return;
    }
    for (const child of node.all) validateCondition(child, depth + 1, errors);
    return;
  }

  if ("any" in node) {
    if (keys.length !== 1 || !Array.isArray(node.any)) {
      errors.push("Invalid 'any' condition node");
      return;
    }
    for (const child of node.any) validateCondition(child, depth + 1, errors);
    return;
  }

  if ("not" in node) {
    if (keys.length !== 1) {
      errors.push("Invalid 'not' condition node");
      return;
    }
    validateCondition(node.not, depth + 1, errors);
    return;
  }

  // Leaf node
  if (typeof node.fact !== "string" || node.fact.length === 0) {
    errors.push("Leaf 'fact' must be a non-empty string");
    return;
  }
  if (typeof node.op !== "string" || !OPERATORS.has(node.op)) {
    errors.push(`Invalid operator '${String(node.op)}' on fact '${node.fact}'`);
    return;
  }

  const { op, value } = node;
  if (op === "is_missing") {
    return;
  }

  if (value === undefined) {
    errors.push(`Missing 'value' for operator '${op}' on fact '${node.fact}'`);
    return;
  }

  if (op === "gt" || op === "gte" || op === "lt" || op === "lte") {
    if (typeof value !== "number" || !Number.isInteger(value)) {
      errors.push(`Operator '${op}' requires an integer value on fact '${node.fact}'`);
    }
  } else if (op === "in" || op === "not_in") {
    if (!Array.isArray(value)) {
      errors.push(`Operator '${op}' requires an array value on fact '${node.fact}'`);
    }
  } else if (op === "contains_any") {
    if (!Array.isArray(value) || !value.every((v) => typeof v === "string")) {
      errors.push(`Operator 'contains_any' requires an array of strings on fact '${node.fact}'`);
    }
  } else if (op === "eq" || op === "neq") {
    const t = typeof value;
    if (t !== "string" && t !== "number" && t !== "boolean") {
      errors.push(`Operator '${op}' requires string, number, or boolean on fact '${node.fact}'`);
    } else if (t === "number" && !Number.isInteger(value)) {
      errors.push(`Operator '${op}' numeric value must be an integer on fact '${node.fact}'`);
    }
  }
}

/**
 * Validates and normalizes a compiled rule AST.
 * Returns { ok: true, rule } or { ok: false, errors: string[] }.
 */
export function validateAst(rawRule) {
  const errors = [];
  if (!isPlainObject(rawRule)) {
    return { ok: false, errors: ["Compiled rule must be an object"] };
  }

  if (!("when" in rawRule)) {
    errors.push("Missing 'when' condition");
  } else {
    validateCondition(rawRule.when, 1, errors);
  }

  if (!isPlainObject(rawRule.then)) {
    errors.push("Missing 'then' object");
  } else {
    const { decision, reason, freeze } = rawRule.then;
    if (typeof decision !== "string" || !DECISIONS.has(decision)) {
      errors.push(`Invalid then.decision '${String(decision)}'`);
    }
    if (typeof reason !== "string" || !FRAUD_REASONS.has(reason)) {
      errors.push(`Invalid then.reason '${String(reason)}'`);
    }
    if (freeze !== undefined && typeof freeze !== "boolean") {
      errors.push("then.freeze must be boolean when provided");
    }
  }

  if (typeof rawRule.stop !== "boolean") {
    errors.push("'stop' must be boolean");
  }

  if (errors.length > 0) {
    return { ok: false, errors };
  }

  const normalized = {
    when: rawRule.when,
    then: {
      decision: rawRule.then.decision,
      reason: rawRule.then.reason,
      freeze: rawRule.then.decision === "DECLINE" ? Boolean(rawRule.then.freeze) : false,
    },
    stop: rawRule.stop,
  };

  return { ok: true, rule: normalized };
}
