import { randomUUID } from "node:crypto";
import path from "node:path";
import express, { type Express } from "express";
import { readEnvFile, readFlexConfig, type AppConfig } from "../config.ts";
import { ledgerDirectory, openLocalRepository, readLedgers } from "../db/local.ts";
import { createExpressApp, serveWeb } from "./expressApp.ts";
import type { ApiContext } from "./handlers.ts";

export function createLocalApp(config: AppConfig, envPath: string, webDistDir?: string) {
  const ledgers = readLedgers(config.dataDir);
  const app = express();
  app.disable("x-powered-by");
  app.use("/api", (req, res, next) => {
    res.set("Cache-Control", "no-store");
    if (!["127.0.0.1", "localhost"].includes(req.hostname) ||
        req.get("Sec-Fetch-Site") === "cross-site") {
      res.sendStatus(403);
      return;
    }
    next();
  });
  app.get("/api/ledgers", (_req, res) => res.json(ledgers));
  if (!ledgers.length) {
    app.use("/api", (req, res, next) => {
      if (req.get("X-Ledger-Session")) {
        res.status(403).json({ error: "账本模式已变更，请刷新页面" });
        return;
      }
      next();
    });
    const repo = openLocalRepository(config, { kind: "standalone" });
    app.use(createExpressApp({ repo, config, envPath }, webDistDir));
    return { app, close: () => repo.close() };
  }

  const contexts = new Map<string, ApiContext>();
  const repos: ReturnType<typeof openLocalRepository>[] = [];
  for (const ledger of ledgers) {
    const repo = openLocalRepository(config, { kind: "ledger", ...ledger });
    repos.push(repo);
    const dir = ledgerDirectory(config.dataDir, ledger.ledgerId);
    const file = path.join(dir, ".env");
    const env = readEnvFile(file);
    contexts.set(ledger.ledgerId, {
      repo, envPath: file,
      config: { ...config, dataDir: dir, dbPath: path.join(dir, "ibkr.db"),
        archiveDir: path.join(dir, "raw_xml"), defaultCutoffDate: null,
        ...readFlexConfig(env) },
    });
  }

  // Only the local operator can configure the catalog. A tab receives a random
  // handle, never a filesystem path or permission to choose a scope per request.
  const sessions = new Map<string, { api: Express; context: ApiContext }>();
  app.post("/api/ledger-session", express.json(), (req, res) => {
    const owner = contexts.get(req.body?.ledgerId);
    if (!owner || !req.is("application/json")) {
      res.sendStatus(403);
      return;
    }
    const previous = req.get("X-Ledger-Session");
    if (previous) sessions.delete(previous);
    if (sessions.size >= 32) sessions.delete(sessions.keys().next().value!);
    const token = randomUUID();
    const context: ApiContext = {
      repo: owner.repo, envPath: owner.envPath,
      get config() { return owner.config; },
      set config(value) { owner.config = value; },
      pendingImports: new Map(),
      invalidateLedgerPreviews() {
        for (const entry of sessions.values()) {
          if (entry.context.repo === owner.repo) entry.context.pendingImports?.clear();
        }
      },
    };
    sessions.set(token, { api: createExpressApp(context), context });
    res.json({ token });
  });
  app.use((req, res, next) => {
    if (!req.path.startsWith("/api/")) return next();
    const session = sessions.get(req.get("X-Ledger-Session") ?? "");
    if (!session) {
      res.status(403).json({ error: "请刷新页面重新选择账本" });
      return;
    }
    session.api(req, res, next);
  });
  serveWeb(app, webDistDir);
  return { app, close: () => repos.forEach(repo => repo.close()) };
}
