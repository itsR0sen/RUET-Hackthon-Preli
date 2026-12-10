// Toggle if duplicate detection should include received_at.
// [ASSUMPTION] Spec says received_at is network-delayed and unused by rules/pipeline,
// so redelivered copies may carry a different received_at.
const IGNORE_RECEIVED_AT_FOR_IDEMPOTENCY = true;

function sortValue(value) {
  if (value === null || typeof value !== "object") {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map(sortValue);
  }
  const sorted = {};
  const keys = Object.keys(value).sort();
  for (const key of keys) {
    if (value[key] !== undefined) {
      sorted[key] = sortValue(value[key]);
    }
  }
  return sorted;
}

/**
 * Deterministic key-sorted JSON serialization.
 */
export function canonicalJson(value) {
  return JSON.stringify(sortValue(value));
}

/**
 * Computes canonical payload identity key for an event.
 */
export function payloadKey(event) {
  if (!IGNORE_RECEIVED_AT_FOR_IDEMPOTENCY || !event || typeof event !== "object") {
    return canonicalJson(event);
  }
  const { received_at: _ignored, ...rest } = event;
  return canonicalJson(rest);
}
