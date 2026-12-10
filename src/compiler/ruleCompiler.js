import { validateAst } from "./astValidator.js";
import { parseRuleFallback } from "./fallbackParser.js";
import { COMPILER_SYSTEM_PROMPT } from "./keywordCatalog.js";
import { buildProviders } from "./providers.js";

// Custom error thrown when both LLMs and the deterministic fallback fail -> triggers HTTP 422
export class CompilationError extends Error {
  constructor(message) {
    super(message);
    this.name = "CompilationError";
  }
}

// Global caches keyed by exact rule text:
// - ruleTextCache: completed ASTs (0ms lookup, keeps translations consistent across nights)
// - inFlightCompiles: active races (prevents duplicate LLM calls for concurrent identical texts)
const ruleTextCache = new Map();
const inFlightCompiles = new Map();

// Removes optional ```json ... ``` markdown wrappers some models add around JSON
function stripCodeFences(raw) {
  const trimmed = raw.trim();
  if (trimmed.startsWith("```")) {
    return trimmed.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "").trim();
  }
  return trimmed;
}

/**
 * Compiles one English rule string into a validated AST ({ when, then, stop }).
 */
async function compileRuleText(text, providers, budgetMs) {
  // 1. Return immediately if already compiled or share an ongoing compile race
  if (ruleTextCache.has(text)) {
    return ruleTextCache.get(text);
  }
  if (inFlightCompiles.has(text)) {
    return inFlightCompiles.get(text);
  }

  // Wrap work in an async IIFE so concurrent callers can await the exact same Promise
  const promise = (async () => {
    const startMs = Date.now();

    // 2. Race all configured LLM providers in parallel; first valid AST wins
    if (providers.length > 0) {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), budgetMs); // Hard timeout cap for 8s SLA
      const errors = [];

      try {
        // Promise.any resolves on the FIRST provider that returns valid JSON + passes validateAst
        const winner = await Promise.any(
          providers.map(async (p) => {
            const pStart = Date.now();
            try {
              const raw = await p.call(COMPILER_SYSTEM_PROMPT, text, ctrl.signal);
              const parsed = JSON.parse(stripCodeFences(raw));
              const v = validateAst(parsed);
              if (!v.ok) {
                throw new Error(`AST validation failed: ${v.errors.join("; ")}`);
              }
              console.log(`[compiler] Won by ${p.name} in ${Date.now() - pStart}ms`);
              return v.rule;
            } catch (err) {
              // Record why this provider lost so we can log if all providers fail
              const msg = `${p.name}: ${err.message}`;
              errors.push(msg);
              throw new Error(msg);
            }
          })
        );
        ruleTextCache.set(text, winner);
        return winner;
      } catch (_aggErr) {
        // Only reached when EVERY provider fails, times out, or produces invalid ASTs
        console.warn(
          `[compiler] All ${providers.length} LLM providers failed in ${Date.now() - startMs}ms: ${errors.join(" | ")}`
        );
      } finally {
        // Always clear timer and abort slower in-flight LLM requests to save quota
        clearTimeout(timer);
        ctrl.abort();
      }
    }

    // 3. Deterministic rule-based fallback if all LLMs fail (or none are configured)
    const fb = parseRuleFallback(text);
    if (fb.ok) {
      console.log(`[compiler] Compiled via fallback-parser in ${Date.now() - startMs}ms`);
      ruleTextCache.set(text, fb.rule);
      return fb.rule;
    }

    // 4. Everything failed -> pipeline catches this and returns 422 COMPILATION_FAILED
    throw new CompilationError("All LLM providers and deterministic fallback failed to compile rule");
  })();

  // Register promise while running, then clean up inFlightCompiles once settled
  inFlightCompiles.set(text, promise);
  try {
    return await promise;
  } finally {
    inFlightCompiles.delete(text);
  }
}

/**
 * Creates the rule compiler service configured from environment variables.
 */
export function createRuleCompiler(env = process.env) {
  const providers = buildProviders(env);
  const budgetMs = Number(env.LLM_TOTAL_BUDGET_MS) > 0 ? Number(env.LLM_TOTAL_BUDGET_MS) : 4000;

  if (providers.length === 0) {
    console.warn("[compiler] No LLM API keys configured; using deterministic fallback parser only.");
  } else {
    console.log(`[compiler] Configured parallel LLM race: ${providers.map((p) => p.name).join(", ")}`);
  }

  return {
    async compileRuleset(ruleset) {
      // Disabled rules are skipped completely (Rule Language §1.2)
      const enabledRules = (ruleset.rules || []).filter((r) => r.enabled === true);

      // Compile all enabled rules concurrently, each racing the configured providers
      const compiledRules = await Promise.all(
        enabledRules.map(async (r) => {
          const compiledBody = await compileRuleText(r.text, providers, budgetMs);
          return {
            id: r.id,
            priority: r.priority,
            enabled: true,
            when: compiledBody.when,
            then: compiledBody.then,
            stop: compiledBody.stop,
          };
        })
      );

      // Sort evaluation order: priority ascending, tie-break by id in ascending code-point order
      compiledRules.sort((a, b) => {
        if (a.priority !== b.priority) return a.priority - b.priority;
        return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
      });

      return {
        version: ruleset.version,
        default: ruleset.default,
        rules: compiledRules,
      };
    },
  };
}
