function isConfigured(val, placeholder) {
  return typeof val === "string" && val.trim().length > 0 && val.trim() !== placeholder;
}

class HttpStatusError extends Error {
  constructor(status, message) {
    super(message);
    this.name = "HttpStatusError";
    this.status = status;
  }
}

const VALID_THINKING_LEVELS = new Set(["MINIMAL", "LOW", "MEDIUM", "HIGH"]);

function parseThinkingLevel(val) {
  if (typeof val !== "string") return null;
  const upper = val.trim().toUpperCase();
  return VALID_THINKING_LEVELS.has(upper) ? upper : null;
}

async function callGemini({ model, apiKey, baseUrl, thinkingLevel }, systemPrompt, ruleText, signal) {
  const endpoint = `${baseUrl.replace(/\/+$/, "")}/v1beta/models/${encodeURIComponent(model)}:generateContent`;
  const generationConfig = {
    temperature: 0,
    responseMimeType: "application/json",
  };
  if (thinkingLevel) {
    generationConfig.thinkingConfig = { thinkingLevel };
  }

  const res = await fetch(endpoint, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-goog-api-key": apiKey,
    },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: systemPrompt }] },
      contents: [{ role: "user", parts: [{ text: ruleText }] }],
      generationConfig,
    }),
    signal,
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    throw new HttpStatusError(res.status, `HTTP ${res.status}: ${errText.slice(0, 200)}`);
  }

  const data = await res.json();
  const parts = data?.candidates?.[0]?.content?.parts;
  if (!Array.isArray(parts)) {
    throw new Error("Empty Gemini response parts");
  }

  // Join all non-thought text parts (handles thinking models and multi-part responses)
  const text = parts
    .filter((p) => !p.thought && typeof p.text === "string")
    .map((p) => p.text)
    .join("");
  if (!text) {
    throw new Error("No non-thought text part in Gemini response");
  }
  return text;
}

async function callGroq({ model, apiKey, baseUrl }, systemPrompt, ruleText, signal) {
  const endpoint = `${baseUrl.replace(/\/+$/, "")}/openai/v1/chat/completions`;
  const res = await fetch(endpoint, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model,
      temperature: 0,
      response_format: { type: "json_object" },
      messages: [
        { role: "system", content: systemPrompt },
        { role: "user", content: ruleText },
      ],
    }),
    signal,
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    throw new HttpStatusError(res.status, `HTTP ${res.status}: ${errText.slice(0, 200)}`);
  }

  const data = await res.json();
  const content = data?.choices?.[0]?.message?.content;
  if (typeof content !== "string" || content.length === 0) {
    throw new Error("Empty Groq response content");
  }
  return content;
}

/**
 * Wraps a provider with a lightweight circuit breaker:
 * - HTTP 401/403/404: disables permanently (bad key or deprecated/invalid model ID)
 * - HTTP 429 with `limit: 0`: disables permanently (model has zero quota on current tier)
 * - HTTP 429 (transient rate limit): cools down for 15s
 * - HTTP 503 (temporary high demand): cools down for 5s so sibling providers handle the burst
 */
function wrapWithCircuitBreaker(name, rawCall) {
  let disabledUntil = 0;

  return {
    name,
    async call(sys, text, signal) {
      const now = Date.now();
      if (now < disabledUntil) {
        const reason = disabledUntil === Infinity ? "permanently disabled (auth/model/zero-quota error)" : "temporary cooldown";
        throw new Error(`Skipped (${reason})`);
      }

      try {
        return await rawCall(sys, text, signal);
      } catch (err) {
        if (err instanceof HttpStatusError) {
          if (err.status === 401 || err.status === 403 || err.status === 404) {
            disabledUntil = Infinity;
            console.error(`[providers] Disabling ${name} permanently after HTTP ${err.status}: ${err.message}`);
          } else if (err.status === 429) {
            if (/limit:\s*0\b/i.test(err.message)) {
              disabledUntil = Infinity;
              console.error(`[providers] Disabling ${name} permanently (zero quota / limit: 0): ${err.message}`);
            } else {
              disabledUntil = Date.now() + 15_000;
              console.warn(`[providers] Cooling down ${name} for 15s after HTTP 429`);
            }
          } else if (err.status === 503) {
            disabledUntil = Date.now() + 5_000;
            console.warn(`[providers] Cooling down ${name} for 5s after HTTP 503 (high demand)`);
          }
        }
        throw err;
      }
    },
  };
}

function isDisabledModel(val) {
  return !isConfigured(val, "") || /^(none|off|disabled)$/i.test(val.trim());
}

function buildGeminiSlot({ env, modelVar, legacyModelVar, defaultModel, thinkingVar, legacyThinkingVar, defaultThinking, baseUrl }) {
  const rawModel = env[modelVar] !== undefined
    ? env[modelVar]
    : env[legacyModelVar] !== undefined
      ? env[legacyModelVar]
      : defaultModel;
  if (isDisabledModel(rawModel)) {
    return null;
  }

  const apiKey = isConfigured(env.GEMINI_API_KEY, "your_gemini_key")
    ? env.GEMINI_API_KEY.trim()
    : null;
  if (!apiKey) {
    return null;
  }

  const rawThinking = env[thinkingVar] !== undefined
    ? env[thinkingVar]
    : env[legacyThinkingVar] !== undefined
      ? env[legacyThinkingVar]
      : defaultThinking;
  const model = rawModel.trim();
  const thinkingLevel = parseThinkingLevel(rawThinking);
  const label = thinkingLevel ? `gemini:${model}(${thinkingLevel})` : `gemini:${model}`;

  return wrapWithCircuitBreaker(label, (sys, text, sig) =>
    callGemini({ model, apiKey, baseUrl, thinkingLevel }, sys, text, sig)
  );
}

function buildGroqSlot({ env, modelVar, legacyModelVar, defaultModel, keyVar, fallbackKey, baseUrl }) {
  const rawModel = env[modelVar] !== undefined
    ? env[modelVar]
    : legacyModelVar && env[legacyModelVar] !== undefined
      ? env[legacyModelVar]
      : defaultModel;
  if (isDisabledModel(rawModel)) {
    return null;
  }

  const apiKey = isConfigured(env[keyVar], "your_groq_key")
    ? env[keyVar].trim()
    : isConfigured(fallbackKey, "your_groq_key")
      ? fallbackKey.trim()
      : null;
  if (!apiKey) {
    return null;
  }

  const model = rawModel.trim();
  return wrapWithCircuitBreaker(`groq:${model}`, (sys, text, sig) =>
    callGroq({ model, apiKey, baseUrl }, sys, text, sig)
  );
}

/**
 * Builds the configured LLM provider race list from environment variables.
 * Default 3-model race:
 *   1. Gemini: gemini-4-hydrogen (MEDIUM thinking)
 *   2. Groq A: llama-3.3-70b-versatile
 *   3. Groq B: openai/gpt-oss-120b
 */
export function buildProviders(env = process.env) {
  const providers = [];
  const geminiBaseUrl = env.GEMINI_BASE_URL || "https://generativelanguage.googleapis.com";
  const groqBaseUrl = env.GROQ_BASE_URL || "https://api.groq.com";
  const groqKey = env.GROQ_API_KEY;

  const gemini = buildGeminiSlot({
    env,
    modelVar: "GEMINI_MODEL",
    legacyModelVar: "GEMINI_MODEL_A",
    defaultModel: "gemini-4-hydrogen",
    thinkingVar: "GEMINI_THINKING",
    legacyThinkingVar: "GEMINI_THINKING_A",
    defaultThinking: "MEDIUM",
    baseUrl: geminiBaseUrl,
  });
  if (gemini) providers.push(gemini);

  const groqA = buildGroqSlot({
    env,
    modelVar: "GROQ_MODEL_A",
    legacyModelVar: "GROQ_MODEL",
    defaultModel: "llama-3.3-70b-versatile",
    keyVar: "GROQ_API_KEY_A",
    fallbackKey: groqKey,
    baseUrl: groqBaseUrl,
  });
  if (groqA) providers.push(groqA);

  const groqB = buildGroqSlot({
    env,
    modelVar: "GROQ_MODEL_B",
    defaultModel: "openai/gpt-oss-120b",
    keyVar: "GROQ_API_KEY_B",
    fallbackKey: groqKey,
    baseUrl: groqBaseUrl,
  });
  if (groqB) providers.push(groqB);

  return providers;
}
