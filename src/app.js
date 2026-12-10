/**
 * Express Application Factory (GET /health and POST /decide).
 */

import express from "express";
import { SessionManager } from "./session.js";
import { validateEventShape } from "./validate.js";
import { compileRuleset as defaultCompileRuleset } from "./compiler.js";

export function createApp({ compileRuleset = defaultCompileRuleset } = {}) {
  const app = express();
  const manager = new SessionManager({ compileRuleset });

  app.get("/health", (_req, res) => {
    res.status(200).json({ status: "ok" });
  });

  app.post(
    "/decide",
    express.raw({ type: "*/*", limit: "2mb" }),
    async (req, res) => {
      try {
        const rawBuf = req.body;
        const rawText = Buffer.isBuffer(rawBuf)
          ? rawBuf.toString("utf8")
          : typeof rawBuf === "string"
            ? rawBuf
            : "";

        let parsed;
        try {
          parsed = JSON.parse(rawText);
        } catch {
          return res.status(400).json({ error: "MALFORMED_JSON" });
        }

        const validation = validateEventShape(parsed);
        if (!validation.ok) {
          return res.status(validation.status).json({ error: validation.error });
        }

        const reply = await manager.handleEvent(parsed, validation.tsSec);
        return res.status(reply.status).json(reply.body);
      } catch (err) {
        console.error("[decide] unexpected error:", err?.message || err);
        return res.status(500).json({ error: "INTERNAL_ERROR" });
      }
    }
  );

  return { app, manager };
}
