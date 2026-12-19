import fs from "node:fs";
import type { AppConfig } from "../config.ts";
import { isValidIsoDate } from "../config.ts";
import type { SQLiteRepository } from "../db/repository.ts";
import { buildDailyCalendar, buildSymbolLedger } from "../engine/calendarLedger.ts";
import { computePortfolioCostBasis } from "../engine/costBasis.ts";
import { FlexParseError } from "../parser/flexXml.ts";
import { fetchFlexStatement, FlexApiError } from "../sync/flexClient.ts";

export interface ApiResult {
  readonly status: number;
  readonly body: unknown;
}

export interface ApiContext {
  readonly repo: SQLiteRepository;
  config: AppConfig;
  readonly envPath?: string;
  readonly flexFetch?: () => Promise<Buffer>;
}

const CUTOFF_SETTING_KEY = "cutoff_date";

function resolveCutoffDate(
  ctx: ApiContext,
  override: string | undefined,
): { cutoffDate: string | null; error?: ApiResult } {
  if (override !== undefined && override !== "") {
    if (!isValidIsoDate(override)) {
      return {
        cutoffDate: null,
        error: { status: 400, body: { error: "Invalid cutoffDate: expected YYYY-MM-DD" } },
      };
    }
    return { cutoffDate: override };
  }
  const stored = ctx.repo.getSetting(CUTOFF_SETTING_KEY);
  return { cutoffDate: stored ?? ctx.config.defaultCutoffDate };
}

export function handleHealth(ctx: ApiContext): ApiResult {
  return {
    status: 200,
    body: {
      ok: true,
      host: ctx.config.host,
      hasFlexCredentials:
        Boolean(ctx.config.flexToken && ctx.config.flexToken !== "your_flex_token_here") &&
        Boolean(ctx.config.flexQueryId && ctx.config.flexQueryId !== "your_flex_query_id_here"),
      importCount: ctx.repo.listImports().length,
    },
  };
}

export function handleGetSettings(ctx: ApiContext): ApiResult {
  return {
    status: 200,
    body: {
      cutoffDate: ctx.repo.getSetting(CUTOFF_SETTING_KEY) ?? ctx.config.defaultCutoffDate,
    },
  };
}

export function handleSetCutoffDate(ctx: ApiContext, payload: unknown): ApiResult {
  if (!payload || typeof payload !== "object") {
    return { status: 400, body: { error: "Expected JSON object body" } };
  }
  const raw = (payload as { cutoffDate?: unknown }).cutoffDate;
  if (raw === null || raw === "") {
    ctx.repo.setSetting(CUTOFF_SETTING_KEY, "");
    return { status: 200, body: { cutoffDate: null } };
  }
  if (typeof raw !== "string" || !isValidIsoDate(raw)) {
    return { status: 400, body: { error: "cutoffDate must be null or YYYY-MM-DD" } };
  }
  ctx.repo.setSetting(CUTOFF_SETTING_KEY, raw);
  return { status: 200, body: { cutoffDate: raw } };
}

export function handleGetPortfolio(ctx: ApiContext, cutoffOverride?: string): ApiResult {
  const { cutoffDate, error } = resolveCutoffDate(ctx, cutoffOverride);
  if (error) return error;

  const effectiveCutoff = cutoffDate || null;
  const positions = ctx.repo.getLatestPositions();
  const trades = ctx.repo.listTrades(effectiveCutoff ?? undefined);
  const cash = ctx.repo.listCashTransactions(effectiveCutoff ?? undefined);
  const summary = computePortfolioCostBasis(positions, trades, cash, effectiveCutoff);
  return { status: 200, body: summary };
}

export function handleGetCalendar(ctx: ApiContext, cutoffOverride?: string): ApiResult {
  const { cutoffDate, error } = resolveCutoffDate(ctx, cutoffOverride);
  if (error) return error;

  const effectiveCutoff = cutoffDate || null;
  const trades = ctx.repo.listTrades(effectiveCutoff ?? undefined);
  const cash = ctx.repo.listCashTransactions(effectiveCutoff ?? undefined);
  const entries = buildDailyCalendar(trades, cash, effectiveCutoff);
  return { status: 200, body: { cutoffDate: effectiveCutoff, entries } };
}

export function handleGetSymbolLedger(
  ctx: ApiContext,
  underlyingConid: string,
  cutoffOverride?: string,
): ApiResult {
  if (!underlyingConid.trim()) {
    return { status: 400, body: { error: "Missing underlyingConid" } };
  }
  const { cutoffDate, error } = resolveCutoffDate(ctx, cutoffOverride);
  if (error) return error;

  const effectiveCutoff = cutoffDate || null;
  const trades = ctx.repo.listTrades(effectiveCutoff ?? undefined);
  const cash = ctx.repo.listCashTransactions(effectiveCutoff ?? undefined);
  const events = buildSymbolLedger(underlyingConid.trim(), trades, cash, effectiveCutoff);
  return {
    status: 200,
    body: { underlyingConid: underlyingConid.trim(), cutoffDate: effectiveCutoff, events },
  };
}

export function handleListImports(ctx: ApiContext): ApiResult {
  return { status: 200, body: { imports: ctx.repo.listImports() } };
}

export function handleImportXml(ctx: ApiContext, xmlInput: unknown): ApiResult {
  let xmlString: string | null = null;
  if (typeof xmlInput === "string") {
    xmlString = xmlInput;
  } else if (xmlInput && typeof xmlInput === "object" && "xml" in xmlInput) {
    const candidate = (xmlInput as { xml?: unknown }).xml;
    if (typeof candidate === "string") xmlString = candidate;
  }

  if (!xmlString || !xmlString.trim()) {
    return { status: 400, body: { error: "Missing XML payload" } };
  }

  try {
    const summary = ctx.repo.importFlexXml(xmlString, "manual_file");
    return { status: 200, body: summary };
  } catch (err) {
    if (err instanceof FlexParseError) {
      return { status: 400, body: { error: err.message } };
    }
    throw err;
  }
}

export async function handleSyncFlex(ctx: ApiContext): Promise<ApiResult> {
  try {
    const xmlBuffer = ctx.flexFetch
      ? await ctx.flexFetch()
      : await fetchFlexStatement({
          token: ctx.config.flexToken,
          queryId: ctx.config.flexQueryId,
        });
    const summary = ctx.repo.importFlexXml(xmlBuffer, "flex_api");
    return { status: 200, body: summary };
  } catch (err) {
    if (err instanceof FlexApiError) {
      return { status: 502, body: { error: err.message, code: err.code } };
    }
    if (err instanceof FlexParseError) {
      return { status: 502, body: { error: err.message } };
    }
    throw err;
  }
}

function upsertEnvVar(content: string, key: string, value: string): string {
  const re = new RegExp(`^${key}=.*$`, "m");
  const line = `${key}=${value}`;
  if (re.test(content)) return content.replace(re, () => line);
  return content + (content === "" || content.endsWith("\n") ? "" : "\n") + line + "\n";
}

export function handleSaveFlexCredentials(ctx: ApiContext, body: unknown): ApiResult {
  const b = (body ?? {}) as { token?: unknown; queryId?: unknown };
  const token = typeof b.token === "string" ? b.token.trim() : "";
  const queryId = typeof b.queryId === "string" ? b.queryId.trim() : "";
  if (!/^[A-Za-z0-9]+$/.test(token) || !/^\d+$/.test(queryId)) {
    return { status: 400, body: { error: "Token 须为字母数字，Query ID 须为纯数字" } };
  }
  if (ctx.envPath) {
    const existing = fs.existsSync(ctx.envPath) ? fs.readFileSync(ctx.envPath, "utf8") : "";
    let next = upsertEnvVar(existing, "IBKR_FLEX_TOKEN", token);
    next = upsertEnvVar(next, "IBKR_FLEX_QUERY_ID", queryId);
    fs.writeFileSync(ctx.envPath, next, { mode: 0o600 });
  }
  ctx.config = { ...ctx.config, flexToken: token, flexQueryId: queryId };
  return { status: 200, body: { ok: true } };
}
