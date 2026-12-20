import { isValidIsoDate } from "../config.ts";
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
  handleSimulationBasis,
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

  app.post("/api/recovery-preview", async (req, res) => {
    const cutoff = req.body?.cutoffDate;
    if (!ctx.repo.previewRecovery || !req.is("application/json") ||
        (cutoff != null && (typeof cutoff !== "string" || !isValidIsoDate(cutoff)))) {
      res.status(400).json({ error: "副本请求无效" });
      return;
    }
    try {
      res.json(await ctx.repo.previewRecovery(ctx.config.defaultCutoffDate, cutoff));
    } catch {
      res.status(409).json({ error: "无法重建副本，请检查本地归档完整性、分户范围和历史覆盖决定。原库未切换。" });
    }
  });

  app.post("/api/reconciliation", async (req, res) => {
    const confirm = req.body?.confirm;
    if (!ctx.repo.reconcile || !req.is("application/json") ||
        (confirm !== undefined && (typeof confirm !== "string" || !/^[a-f0-9]{64}$/.test(confirm)))) {
      res.status(400).json({ error: "核对请求无效" });
      return;
    }
    try {
      res.json(await ctx.repo.reconcile(ctx.config.defaultCutoffDate, confirm));
    } catch {
      res.status(409).json({ error: "核对未通过，请检查归档完整性、差异和当前版本后重新核对" });
    }
  });

  app.post("/api/simulation-basis", async (req, res) => {
    sendResult(res, await handleSimulationBasis(ctx, req.body));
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
    try {
      sendResult(res, await handleImportXml(ctx, req.body));
    } catch {
      res.status(500).json({ error: "报表导入失败，请检查本地归档与账本" });
    }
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
    } catch {
      res.status(500).json({ error: "报表处理失败，请检查本地归档与账本" });
    }
  });

  app.post("/api/imports/confirm", async (req, res) => {
    try {
      sendResult(res, await handleConfirmImport(ctx, req.body));
    } catch {
      res.status(500).json({ error: "报表处理失败，请检查本地归档与账本" });
    }
  });

  app.delete("/api/imports/pending/:pendingId", (req, res) => {
    sendResult(res, handleCancelImport(ctx, String(req.params.pendingId ?? "")));
  });

  app.post("/api/sync/flex/preview", async (_req, res) => {
    try {
      sendResult(res, await handlePreviewFlexSync(ctx));
    } catch {
      res.status(500).json({ error: "报表处理失败，请检查本地归档与账本" });
    }
  });

  app.post("/api/sync/flex", async (_req, res) => {
    try {
      sendResult(res, await handleSyncFlex(ctx));
    } catch {
      res.status(500).json({ error: "报表处理失败，请检查本地归档与账本" });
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
