/**
 * Evaluates a compiled ConditionNode against a fact resolver with strict JSON typing.
 * Rule Language §1.3 & §1.4:
 * - Every condition returns strictly true or false.
 * - Missing, null, or type-mismatched facts evaluate to false for ALL operators except is_missing
 *   (including neq and not_in). A surrounding `not` turns false into true.
 */
export function evaluateCondition(node, resolveFact) {
  if (!node || typeof node !== "object") return false;

  if ("all" in node) {
    if (!Array.isArray(node.all)) return false;
    return node.all.every((child) => evaluateCondition(child, resolveFact));
  }

  if ("any" in node) {
    if (!Array.isArray(node.any)) return false;
    return node.any.some((child) => evaluateCondition(child, resolveFact));
  }

  if ("not" in node) {
    return !evaluateCondition(node.not, resolveFact);
  }

  const { fact, op, value } = node;
  const actual = resolveFact(fact);

  if (op === "is_missing") {
    return actual === undefined || actual === null;
  }

  if (actual === undefined || actual === null) {
    return false;
  }

  switch (op) {
    case "eq":
      return typeof actual === typeof value && actual === value;

    case "neq":
      return typeof actual === typeof value && actual !== value;

    case "gt":
      return typeof actual === "number" && typeof value === "number" && actual > value;

    case "gte":
      return typeof actual === "number" && typeof value === "number" && actual >= value;

    case "lt":
      return typeof actual === "number" && typeof value === "number" && actual < value;

    case "lte":
      return typeof actual === "number" && typeof value === "number" && actual <= value;

    case "in":
      return (
        Array.isArray(value) &&
        value.some((item) => typeof item === typeof actual && item === actual)
      );

    case "not_in":
      return (
        Array.isArray(value) &&
        value.every((item) => !(typeof item === typeof actual && item === actual))
      );

    case "contains_any": {
      if (typeof actual !== "string" || !Array.isArray(value)) return false;
      const normActual = actual.normalize("NFC").toLowerCase();
      return value.some(
        (item) =>
          typeof item === "string" &&
          normActual.includes(item.normalize("NFC").toLowerCase())
      );
    }

    default:
      return false;
  }
}
