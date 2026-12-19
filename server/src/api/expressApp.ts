import fs from "node:fs";
import path from "node:path";
import express, { type Express, type Request, type Response } from "express";
import {
  handleCancelImport,
  handleConfirmImport,
  handlePreviewFlexSync,
  handlePreviewXml,
  handleGetCalendar,
  handleGetPortfolio,
  handleGetSettings,
  handleGetSymbolLedger,
  handleHealth,
  handleImportXml,
  handleListImports,
  handleSaveFlexCredentials,
  handleSetCutoffDate,
  handleSyncFlex,
  type ApiContext,
  type ApiResult,
} from "./handlers.ts";

function sendResult(res: Response, result: ApiResult): void {
  res.status(result.status).json(result.body);
}

function queryCutoff(req: Request): string | undefined {
  const val = req.query.cutoffDate;
  return typeof val === "string" ? val : undefined;
}

export function createExpressApp(ctx: ApiContext, webDistDir?: string): Express {
  const app = express();
  app.disable("x-powered-by");

  app.use(express.json({ limit: "30mb" }));
  app.use(express.text({ type: ["application/xml", "text/xml"], limit: "30mb" }));

  app.get("/api/health", (_req, res) => {
    sendResult(res, handleHealth(ctx));
  });

  app.get("/api/settings", (_req, res) => {
    sendResult(res, handleGetSettings(ctx));
  });

  app.put("/api/settings/cutoff-date", (req, res) => {
    sendResult(res, handleSetCutoffDate(ctx, req.body));
  });

  app.get("/api/portfolio", (req, res) => {
    sendResult(res, handleGetPortfolio(ctx, queryCutoff(req)));
  });

  app.get("/api/calendar", (req, res) => {
    sendResult(res, handleGetCalendar(ctx, queryCutoff(req)));
  });

  app.get("/api/symbols/:underlyingConid/ledger", (req, res) => {
    const conid = String(req.params.underlyingConid ?? "");
    sendResult(res, handleGetSymbolLedger(ctx, conid, queryCutoff(req)));
  });

  app.get("/api/imports", (_req, res) => {
    sendResult(res, handleListImports(ctx));
  });

  app.post("/api/imports/xml", (req, res) => {
    sendResult(res, handleImportXml(ctx, req.body));
  });

  app.put("/api/settings/flex-credentials", (req, res) => {
    sendResult(res, handleSaveFlexCredentials(ctx, req.body));
  });

  app.post("/api/imports/preview", (req, res) => {
    try {
      sendResult(res, handlePreviewXml(ctx, req.body));
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : "Unexpected preview error" });
    }
  });

  app.post("/api/imports/confirm", (req, res) => {
    try {
      sendResult(res, handleConfirmImport(ctx, req.body));
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : "Unexpected import error" });
    }
  });

  app.delete("/api/imports/pending/:pendingId", (req, res) => {
    sendResult(res, handleCancelImport(ctx, String(req.params.pendingId ?? "")));
  });

  app.post("/api/sync/flex/preview", async (_req, res) => {
    try {
      sendResult(res, await handlePreviewFlexSync(ctx));
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : "Unexpected sync error" });
    }
  });

  app.post("/api/sync/flex", async (_req, res) => {
    try {
      sendResult(res, await handleSyncFlex(ctx));
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Unexpected sync error";
      res.status(500).json({ error: msg });
    }
  });

  if (webDistDir && fs.existsSync(webDistDir)) {
    app.use(express.static(webDistDir));
    app.get("/{*splat}", (_req, res) => {
      res.sendFile(path.join(webDistDir, "index.html"));
    });
  }

  return app;
}
