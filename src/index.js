import "dotenv/config";
import express from "express";
import { createRuleCompiler } from "./compiler/ruleCompiler.js";
import { processEvent } from "./engine/pipeline.js";
import { handleEvent } from "./sequencer.js";
import { sessionStore } from "./sessionStore.js";
import { validateRequest } from "./validator.js";

const app = express();
app.disable("x-powered-by");

const ruleCompiler = createRuleCompiler(process.env);

app.get("/health", (_req, res) => {
  res.status(200).json({ status: "ok" });
});

app.post(
  "/decide",
  express.text({ type: () => true, limit: "2mb" }),
  async (req, res, next) => {
    try {
      let body;
      if (typeof req.body === "string") {
        try {
          body = JSON.parse(req.body);
        } catch {
          return res.status(400).json({ error: "MALFORMED_JSON" });
        }
      } else {
        return res.status(400).json({ error: "MALFORMED_JSON" });
      }

      const validationErr = validateRequest(body, sessionStore);
      if (validationErr) {
        return res.status(validationErr.status).json(validationErr.body);
      }

      const result = await handleEvent(body, sessionStore, (session, event) =>
        processEvent(session, event, ruleCompiler)
      );

      return res.status(result.status).json(result.body);
    } catch (err) {
      return next(err);
    }
  }
);

app.use((err, _req, res, _next) => {
  if (
    err &&
    (err.type === "entity.too.large" ||
      err.type === "encoding.unsupported" ||
      err instanceof SyntaxError)
  ) {
    return res.status(400).json({ error: "MALFORMED_JSON" });
  }
  console.error("[server] Unexpected error:", err);
  return res.status(500).json({ error: "INTERNAL" });
});

process.on("unhandledRejection", (reason) => {
  console.error("[process] Unhandled Rejection:", reason);
});

process.on("uncaughtException", (err) => {
  console.error("[process] Uncaught Exception:", err);
});

const port = Number(process.env.PORT) || 3000;
const server = app.listen(port, "0.0.0.0", () => {
  console.log(`[server] Night Watch listening on 0.0.0.0:${port}`);
});

// Keep-alive slightly above common reverse-proxy idle timeouts (60s) to prevent spurious 502s
server.keepAliveTimeout = 65_000;
server.headersTimeout = 66_000;

for (const sig of ["SIGTERM", "SIGINT"]) {
  process.on(sig, () => {
    console.log(`[server] Received ${sig}, shutting down gracefully...`);
    server.close(() => process.exit(0));
  });
}
