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
 * - HTTP 401/403/404: disables permanently (bad key or bad model ID)
 * - HTTP 429: cools down for 15s to avoid hammering a rate-limited quota
 */
function wrapWithCircuitBreaker(name, rawCall) {
  let disabledUntil = 0;

  return {
    name,
    async call(sys, text, signal) {
      const now = Date.now();
      if (now < disabledUntil) {
        const reason = disabledUntil === Infinity ? "permanently disabled (auth/model error)" : "rate-limit cooldown";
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
            disabledUntil = Date.now() + 15_000;
            console.warn(`[providers] Cooling down ${name} for 15s after HTTP 429`);
          }
        }
        throw err;
      }
    },
  };
}

/**
 * Builds the configured LLM provider race list from environment variables.
 */
export function buildProviders(env = process.env) {
  const providers = [];
  const geminiBaseUrl = env.GEMINI_BASE_URL || "https://generativelanguage.googleapis.com";
  const groqBaseUrl = env.GROQ_BASE_URL || "https://api.groq.com";

  const geminiKey = env.GEMINI_API_KEY;
  if (isConfigured(geminiKey, "your_gemini_key")) {
    if (isConfigured(env.GEMINI_MODEL_A, "")) {
      const model = env.GEMINI_MODEL_A.trim();
      const thinkingLevel = parseThinkingLevel(env.GEMINI_THINKING_A);
      const apiKey = isConfigured(env.GEMINI_API_KEY_A, "") ? env.GEMINI_API_KEY_A.trim() : geminiKey.trim();
      const label = thinkingLevel ? `gemini:${model}(${thinkingLevel})` : `gemini:${model}`;
      providers.push(
        wrapWithCircuitBreaker(label, (sys, text, sig) =>
          callGemini({ model, apiKey, baseUrl: geminiBaseUrl, thinkingLevel }, sys, text, sig)
        )
      );
    }
    if (isConfigured(env.GEMINI_MODEL_B, "")) {
      const model = env.GEMINI_MODEL_B.trim();
      const thinkingLevel = parseThinkingLevel(env.GEMINI_THINKING_B);
      const apiKey = isConfigured(env.GEMINI_API_KEY_B, "") ? env.GEMINI_API_KEY_B.trim() : geminiKey.trim();
      const label = thinkingLevel ? `gemini:${model}(${thinkingLevel})` : `gemini:${model}`;
      providers.push(
        wrapWithCircuitBreaker(label, (sys, text, sig) =>
          callGemini({ model, apiKey, baseUrl: geminiBaseUrl, thinkingLevel }, sys, text, sig)
        )
      );
    }
  }

  if (isConfigured(env.GROQ_API_KEY, "your_groq_key") && isConfigured(env.GROQ_MODEL, "")) {
    const model = env.GROQ_MODEL.trim();
    const apiKey = env.GROQ_API_KEY.trim();
    providers.push(
      wrapWithCircuitBreaker(`groq:${model}`, (sys, text, sig) =>
        callGroq({ model, apiKey, baseUrl: groqBaseUrl }, sys, text, sig)
      )
    );
  }

  return providers;
}
