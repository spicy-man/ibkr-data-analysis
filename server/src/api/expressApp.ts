import fs from "node:fs";
import path from "node:path";
import express, { type Express, type NextFunction, type Request, type Response } from "express";
import {
  handleCancelImport,
  handleDeleteImport,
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
  handleSyncEquity,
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

  // Body-parser errors can include excerpts of credential values.
  app.use((err: { status?: number }, _req: Request, res: Response, _next: NextFunction) => {
    res.status(err.status === 413 ? 413 : 400).json({ error: "请求正文格式错误或过大" });
  });

  app.use("/api/sync/flex", (req, res, next) => {
    if ([req.body?.purpose, req.query.purpose].some(value => value !== undefined && value !== "analysis")) {
      res.status(400).json({ error: "此入口仅支持持仓分析" });
      return;
    }
    next();
  });

  app.get("/api/health", async (_req, res) => {
    sendResult(res, await handleHealth(ctx));
  });

  app.get("/api/settings", async (_req, res) => {
    sendResult(res, await handleGetSettings(ctx));
  });

  app.put("/api/settings/cutoff-date", async (req, res) => {
    sendResult(res, await handleSetCutoffDate(ctx, req.body));
  });

  app.get("/api/portfolio", async (req, res) => {
    sendResult(res, await handleGetPortfolio(ctx, queryCutoff(req)));
  });

  app.get("/api/calendar", async (req, res) => {
    sendResult(res, await handleGetCalendar(ctx, queryCutoff(req)));
  });

  app.get("/api/symbols/:underlyingConid/ledger", async (req, res) => {
    const conid = String(req.params.underlyingConid ?? "");
    sendResult(res, await handleGetSymbolLedger(ctx, conid, queryCutoff(req)));
  });

  app.get("/api/imports", async (_req, res) => {
    sendResult(res, await handleListImports(ctx));
  });

  app.delete("/api/imports/:id", async (req, res) => {
    sendResult(res, await handleDeleteImport(ctx, req.params.id, req.body));
  });

  app.post("/api/imports/xml", async (req, res) => {
    sendResult(res, await handleImportXml(ctx, req.body));
  });

  app.put("/api/settings/flex-credentials", async (req, res) => {
    if (req.query.purpose !== undefined) {
      res.status(400).json({ error: "请仅在请求正文指定查询用途" });
      return;
    }
    try {
      sendResult(res, await handleSaveFlexCredentials(ctx, req.body));
    } catch {
      res.status(500).json({ error: "保存 Flex 凭证或更新冷却状态失败" });
    }
  });

  app.post("/api/imports/preview", async (req, res) => {
    try {
      sendResult(res, await handlePreviewXml(ctx, req.body));
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : "Unexpected preview error" });
    }
  });

  app.post("/api/imports/confirm", async (req, res) => {
    try {
      sendResult(res, await handleConfirmImport(ctx, req.body));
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

  app.post("/api/sync/equity", async (_req, res) => {
    try {
      sendResult(res, await handleSyncEquity(ctx));
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Unexpected equity sync error";
      res.status(500).json({ error: msg });
    }
  });

  serveWeb(app, webDistDir);
  return app;
}

export function serveWeb(app: Express, webDistDir?: string) {
  if (webDistDir && fs.existsSync(webDistDir)) {
    app.use(express.static(webDistDir));
    app.get("/{*splat}", (_req, res) => {
      res.sendFile(path.join(webDistDir, "index.html"));
    });
  }

}
