import crypto from "node:crypto";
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
  pendingImports?: Map<string, PendingImport>;
  readonly flexFetch?: () => Promise<Buffer>;
}

export interface PendingImport {
  readonly buffer: Buffer;
  readonly sourceType: "manual_file" | "flex_api";
  readonly createdAt: number;
}

const COOLDOWN_SETTING_KEY = "flex_cooldown_until";
const COOLDOWN_MS = 30 * 60 * 1000;

function activeCooldownUntil(ctx: ApiContext): string | null {
  const raw = ctx.repo.getSetting(COOLDOWN_SETTING_KEY);
  if (!raw) return null;
  return Date.parse(raw) > Date.now() ? raw : null;
}

function cooldownResult(until: string): ApiResult {
  const hhmm = new Date(until).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" });
  return {
    status: 429,
    body: {
      error: `IBKR 因失败请求过多暂时限制了你的 Token，请等到 ${hhmm} 之后再试。期间可在 IBKR 网页手动下载 XML，用「导入历史 XML」导入。`,
      code: "COOLDOWN",
      cooldownUntil: until,
    },
  };
}

function flexErrorResult(ctx: ApiContext, err: FlexApiError): ApiResult {
  if (err.code === "1025") {
    const until = new Date(Date.now() + COOLDOWN_MS).toISOString();
    ctx.repo.setSetting(COOLDOWN_SETTING_KEY, until);
    return cooldownResult(until);
  }
  return { status: 502, body: { error: err.message, code: err.code } };
}

const PENDING_TTL_MS = 30 * 60 * 1000;
const PENDING_MAX = 20;

function stagePending(ctx: ApiContext, buffer: Buffer, sourceType: PendingImport["sourceType"]): string {
  const map = (ctx.pendingImports ??= new Map());
  const now = Date.now();
  for (const [id, p] of map) {
    if (now - p.createdAt > PENDING_TTL_MS) map.delete(id);
  }
  while (map.size >= PENDING_MAX) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
  const id = crypto.randomUUID();
  map.set(id, { buffer, sourceType, createdAt: now });
  return id;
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
      flexCooldownUntil: activeCooldownUntil(ctx),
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
  const cooling = activeCooldownUntil(ctx);
  if (cooling) return cooldownResult(cooling);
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
    if (err instanceof FlexApiError) return flexErrorResult(ctx, err);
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

function extractXml(xmlInput: unknown): string | null {
  if (typeof xmlInput === "string") return xmlInput.trim() ? xmlInput : null;
  if (xmlInput && typeof xmlInput === "object" && "xml" in xmlInput) {
    const c = (xmlInput as { xml?: unknown }).xml;
    if (typeof c === "string" && c.trim()) return c;
  }
  return null;
}

export function handlePreviewXml(ctx: ApiContext, xmlInput: unknown): ApiResult {
  const xml = extractXml(xmlInput);
  if (!xml) return { status: 400, body: { error: "Missing XML payload" } };
  try {
    const buffer = Buffer.from(xml, "utf8");
    const preview = ctx.repo.previewFlexXml(buffer);
    const pendingId = stagePending(ctx, buffer, "manual_file");
    return { status: 200, body: { pendingId, preview } };
  } catch (err) {
    if (err instanceof FlexParseError) return { status: 400, body: { error: err.message } };
    throw err;
  }
}

export async function handlePreviewFlexSync(ctx: ApiContext): Promise<ApiResult> {
  const cooling = activeCooldownUntil(ctx);
  if (cooling) return cooldownResult(cooling);
  try {
    const buffer = ctx.flexFetch
      ? await ctx.flexFetch()
      : await fetchFlexStatement({ token: ctx.config.flexToken, queryId: ctx.config.flexQueryId });
    const preview = ctx.repo.previewFlexXml(buffer);
    const pendingId = stagePending(ctx, buffer, "flex_api");
    return { status: 200, body: { pendingId, preview } };
  } catch (err) {
    if (err instanceof FlexApiError) return flexErrorResult(ctx, err);
    if (err instanceof FlexParseError) return { status: 502, body: { error: err.message } };
    throw err;
  }
}

export function handleConfirmImport(ctx: ApiContext, body: unknown): ApiResult {
  const b = (body ?? {}) as { pendingId?: unknown; overwrite?: unknown };
  const pendingId = typeof b.pendingId === "string" ? b.pendingId : "";
  const pending = ctx.pendingImports?.get(pendingId);
  if (!pending) {
    return { status: 404, body: { error: "预览已过期或不存在，请重新获取" } };
  }
  try {
    const summary = ctx.repo.importFlexXml(pending.buffer, pending.sourceType, {
      overwrite: b.overwrite === true,
    });
    ctx.pendingImports?.delete(pendingId);
    return { status: 200, body: summary };
  } catch (err) {
    if (err instanceof FlexParseError) return { status: 400, body: { error: err.message } };
    throw err;
  }
}

export function handleCancelImport(ctx: ApiContext, pendingId: string): ApiResult {
  ctx.pendingImports?.delete(pendingId);
  return { status: 200, body: { ok: true } };
}
