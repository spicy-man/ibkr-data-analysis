import crypto from "node:crypto";
import fs from "node:fs";
import type { AppConfig } from "../config.ts";
import { isValidIsoDate } from "../config.ts";
import type { AnalysisRepository } from "../db/analysisRepository.ts";
import { buildDailyCalendar, buildSymbolLedger } from "../engine/calendarLedger.ts";
import { computePortfolioCostBasis } from "../engine/costBasis.ts";
import { FlexParseError } from "../parser/flexXml.ts";
import { fetchFlexStatement, FlexApiError } from "../sync/flexClient.ts";

export interface ApiResult {
  readonly status: number;
  readonly body: unknown;
}

export interface ApiContext {
  readonly repo: AnalysisRepository;
  config: AppConfig;
  readonly envPath?: string;
  invalidateLedgerPreviews?: () => void;
  pendingImports?: Map<string, PendingImport>;
  readonly flexFetch?: () => Promise<Buffer>;
  readonly equityFetch?: () => Promise<Buffer>;
}

export interface PendingImport {
  readonly owner: AnalysisRepository;
  readonly buffer: Buffer;
  readonly sourceType: "manual_file" | "flex_api";
  readonly createdAt: number;
}

const COOLDOWN_SETTING_KEY = "flex_cooldown_until";
const NAV_COOLDOWN_SETTING_KEY = "nav_flex_cooldown_until";
const COOLDOWN_MS = 30 * 60 * 1000;

async function activeCooldownUntil(ctx: ApiContext): Promise<string | null> {
  const raw = await ctx.repo.getSetting(COOLDOWN_SETTING_KEY);
  if (!raw) return null;
  return Date.parse(raw) > Date.now() ? raw : null;
}

async function activeNavCooldownUntil(ctx: ApiContext): Promise<string | null> {
  const raw = await ctx.repo.getSetting(NAV_COOLDOWN_SETTING_KEY);
  if (!raw) return null;
  const sep = raw.indexOf("|");
  if (sep <= 0) return null;
  const queryId = raw.slice(0, sep);
  const until = raw.slice(sep + 1);
  if (queryId !== ctx.config.navQueryId) return null;
  return Date.parse(until) > Date.now() ? until : null;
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

async function flexErrorResult(
  ctx: ApiContext,
  err: FlexApiError,
  queryId: string,
  purpose: "analysis" | "nav" = "analysis",
): Promise<ApiResult> {
  if (err.code === "1025") {
    const activeQueryId = purpose === "nav" ? ctx.config.navQueryId : ctx.config.flexQueryId;
    if (queryId !== activeQueryId) {
      return { status: 429, body: { error: "原查询受到限流，当前查询已切换", code: err.code } };
    }
    const until = new Date(Date.now() + COOLDOWN_MS).toISOString();
    if (purpose === "nav") {
      await ctx.repo.setSetting(NAV_COOLDOWN_SETTING_KEY, `${queryId}|${until}`);
    } else {
      await ctx.repo.setSetting(COOLDOWN_SETTING_KEY, until);
    }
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
    if (now - p.createdAt >= PENDING_TTL_MS) map.delete(id);
  }
  while (map.size >= PENDING_MAX) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
  const id = crypto.randomUUID();
  map.set(id, { owner: ctx.repo, buffer, sourceType, createdAt: now });
  return id;
}

const CUTOFF_SETTING_KEY = "cutoff_date";

async function resolveCutoffDate(
  ctx: ApiContext,
  override: string | undefined,
): Promise<{ cutoffDate: string | null; error?: ApiResult }> {
  if (override !== undefined && override !== "") {
    if (!isValidIsoDate(override)) {
      return {
        cutoffDate: null,
        error: { status: 400, body: { error: "Invalid cutoffDate: expected YYYY-MM-DD" } },
      };
    }
    return { cutoffDate: override };
  }
  const stored = await ctx.repo.getSetting(CUTOFF_SETTING_KEY);
  return { cutoffDate: stored ?? ctx.config.defaultCutoffDate };
}

export async function handleHealth(ctx: ApiContext): Promise<ApiResult> {
  const analysisToken =
    ctx.config.flexToken && ctx.config.flexToken !== "your_flex_token_here" && /^[A-Za-z0-9]+$/.test(ctx.config.flexToken)
      ? ctx.config.flexToken
      : "";
  const navToken =
    (ctx.config.navToken && /^[A-Za-z0-9]+$/.test(ctx.config.navToken) ? ctx.config.navToken : "") || analysisToken;
  return {
    status: 200,
    body: {
      ok: true,
      host: ctx.config.host,
      hasFlexToken: Boolean(analysisToken || navToken),
      hasNavCredentials: Boolean(navToken && ctx.config.navQueryId && /^\d+$/.test(ctx.config.navQueryId)),
      hasFlexCredentials:
        Boolean(analysisToken) &&
        Boolean(ctx.config.flexQueryId && ctx.config.flexQueryId !== "your_flex_query_id_here"),
      importCount: (await ctx.repo.listImports()).length,
      flexCooldownUntil: await activeCooldownUntil(ctx),
      navCooldownUntil: await activeNavCooldownUntil(ctx),
    },
  };
}

export async function handleGetSettings(ctx: ApiContext): Promise<ApiResult> {
  return {
    status: 200,
    body: {
      cutoffDate: await ctx.repo.getSetting(CUTOFF_SETTING_KEY) ?? ctx.config.defaultCutoffDate,
    },
  };
}

export async function handleSetCutoffDate(ctx: ApiContext, payload: unknown): Promise<ApiResult> {
  if (!payload || typeof payload !== "object") {
    return { status: 400, body: { error: "Expected JSON object body" } };
  }
  const raw = (payload as { cutoffDate?: unknown }).cutoffDate;
  if (raw === null || raw === "") {
    await ctx.repo.setSetting(CUTOFF_SETTING_KEY, "");
    return { status: 200, body: { cutoffDate: null } };
  }
  if (typeof raw !== "string" || !isValidIsoDate(raw)) {
    return { status: 400, body: { error: "cutoffDate must be null or YYYY-MM-DD" } };
  }
  await ctx.repo.setSetting(CUTOFF_SETTING_KEY, raw);
  return { status: 200, body: { cutoffDate: raw } };
}

export async function handleGetPortfolio(ctx: ApiContext, cutoffOverride?: string): Promise<ApiResult> {
  const { cutoffDate, error } = await resolveCutoffDate(ctx, cutoffOverride);
  if (error) return error;

  const effectiveCutoff = cutoffDate || null;
  const { positions, trades, cash, equitySummaries } = await ctx.repo.readActivity(effectiveCutoff ?? undefined);
  const summary = computePortfolioCostBasis(positions, trades, cash, effectiveCutoff, equitySummaries);
  return { status: 200, body: summary };
}

export async function handleGetCalendar(ctx: ApiContext, cutoffOverride?: string): Promise<ApiResult> {
  const { cutoffDate, error } = await resolveCutoffDate(ctx, cutoffOverride);
  if (error) return error;

  const effectiveCutoff = cutoffDate || null;
  const { trades, cash } = await ctx.repo.readActivity(effectiveCutoff ?? undefined, false);
  const entries = buildDailyCalendar(trades, cash, effectiveCutoff);
  return { status: 200, body: { cutoffDate: effectiveCutoff, entries } };
}

export async function handleGetSymbolLedger(
  ctx: ApiContext,
  underlyingConid: string,
  cutoffOverride?: string,
): Promise<ApiResult> {
  if (!underlyingConid.trim()) {
    return { status: 400, body: { error: "Missing underlyingConid" } };
  }
  const { cutoffDate, error } = await resolveCutoffDate(ctx, cutoffOverride);
  if (error) return error;

  const effectiveCutoff = cutoffDate || null;
  const { trades, cash } = await ctx.repo.readActivity(effectiveCutoff ?? undefined, false);
  const events = buildSymbolLedger(underlyingConid.trim(), trades, cash, effectiveCutoff);
  return {
    status: 200,
    body: { underlyingConid: underlyingConid.trim(), cutoffDate: effectiveCutoff, events },
  };
}

export async function handleListImports(ctx: ApiContext): Promise<ApiResult> {
  return { status: 200, body: { imports: await ctx.repo.listImports() } };
}

export async function handleDeleteImport(ctx: ApiContext, id: string, body: unknown): Promise<ApiResult> {
  const sha = (body as { sha256?: unknown } | null)?.sha256;
  if (!/^[1-9]\d*$/.test(id) || !Number.isSafeInteger(Number(id)) ||
      typeof sha !== "string" || !/^[a-f0-9]{64}$/.test(sha)) {
    return { status: 400, body: { error: "删除请求无效，请刷新后重试" } };
  }
  if (!ctx.repo.deleteImport) return { status: 501, body: { error: "当前账本不支持删除" } };
  try {
    if (!await ctx.repo.deleteImport(Number(id), sha)) {
      return { status: 404, body: { error: "导入记录已变更，请刷新后重试" } };
    }
    ctx.invalidateLedgerPreviews?.();
    for (const [key, pending] of ctx.pendingImports ?? []) {
      if (pending.owner === ctx.repo) ctx.pendingImports?.delete(key);
    }
    return { status: 200, body: { ok: true } };
  } catch {
    return { status: 409, body: { error: "未能安全删除，请检查本地归档、历史覆盖冲突或数据库状态" } };
  }
}

export async function handleImportXml(ctx: ApiContext, xmlInput: unknown): Promise<ApiResult> {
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
    const summary = await ctx.repo.importFlexXml(xmlString, "manual_file");
    return { status: 200, body: summary };
  } catch (err) {
    if (err instanceof FlexParseError) {
      return { status: 400, body: { error: err.message } };
    }
    throw err;
  }
}

export async function handleSyncFlex(ctx: ApiContext): Promise<ApiResult> {
  const cooling = await activeCooldownUntil(ctx);
  if (cooling) return cooldownResult(cooling);
  const { flexQueryId: queryId } = ctx.config;
  try {
    const xmlBuffer = ctx.flexFetch
      ? await ctx.flexFetch()
      : await fetchFlexStatement({
          token: ctx.config.flexToken,
          queryId,
        });
    const summary = await ctx.repo.importFlexXml(xmlBuffer, "flex_api");
    return { status: 200, body: summary };
  } catch (err) {
    if (err instanceof FlexApiError) return flexErrorResult(ctx, err, queryId);
    if (err instanceof FlexParseError) {
      return { status: 502, body: { error: err.message } };
    }
    throw err;
  }
}

export async function handleSyncEquity(ctx: ApiContext): Promise<ApiResult> {
  const cooling = await activeNavCooldownUntil(ctx);
  if (cooling) return cooldownResult(cooling);
  if (!ctx.repo.importEquityXml) {
    return { status: 501, body: { error: "当前账本不支持净清算同步" } };
  }
  const token = ctx.config.navToken || ctx.config.flexToken;
  const queryId = ctx.config.navQueryId;
  try {
    const xmlBuffer = ctx.equityFetch
      ? await ctx.equityFetch()
      : await fetchFlexStatement({ token, queryId });
    const summary = await ctx.repo.importEquityXml(xmlBuffer);
    return { status: 200, body: summary };
  } catch (err) {
    if (err instanceof FlexApiError) return flexErrorResult(ctx, err, queryId, "nav");
    if (err instanceof FlexParseError) {
      return { status: 502, body: { error: err.message } };
    }
    throw err;
  }
}

function upsertEnvVar(content: string, key: string, value: string): string {
  const re = new RegExp(`^[ \\t]*${key}[ \\t]*=.*$`, "gm");
  const line = `${key}=${value}`;
  if (re.test(content)) return content.replace(re, () => line);
  return content + (content === "" || content.endsWith("\n") ? "" : "\n") + line + "\n";
}

// Tabs share a repository and credential file. Never interleave a second save
// with an asynchronous cooldown reset or its rollback.
const saving = new WeakSet<AnalysisRepository>();

export async function handleSaveFlexCredentials(ctx: ApiContext, body: unknown): Promise<ApiResult> {
  if (saving.has(ctx.repo)) return { status: 409, body: { error: "当前账本正在保存配置，请稍后重试" } };
  saving.add(ctx.repo);
  try {
    return await saveCredentials(ctx, body);
  } finally {
    saving.delete(ctx.repo);
  }
}

function writeCredentials(file: string, content: string): void {
  const temp = file + "." + crypto.randomUUID() + ".tmp";
  try {
    fs.writeFileSync(temp, content, { mode: 0o600, flag: "wx" });
    fs.renameSync(temp, file);
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

async function saveCredentials(ctx: ApiContext, body: unknown): Promise<ApiResult> {
  const b = (body ?? {}) as { purpose?: unknown; token?: unknown; queryId?: unknown };
  // Older clients omitted purpose and only supported analysis.
  const purpose = b.purpose === undefined ? "analysis" : b.purpose;
  if (purpose !== "analysis" && purpose !== "nav") {
    return { status: 400, body: { error: "未知的 Flex 查询用途" } };
  }
  const rawToken = typeof b.token === "string" ? b.token.trim() : "";
  const rawQueryId = typeof b.queryId === "string" ? b.queryId.trim() : "";
  const savedFlexToken =
    ctx.config.flexToken && ctx.config.flexToken !== "your_flex_token_here" ? ctx.config.flexToken : "";
  const savedFlexQueryId =
    ctx.config.flexQueryId && ctx.config.flexQueryId !== "your_flex_query_id_here" ? ctx.config.flexQueryId : "";
  const token =
    rawToken ||
    (purpose === "nav" ? ctx.config.navToken || savedFlexToken : savedFlexToken || ctx.config.navToken);
  const queryId = rawQueryId || (purpose === "nav" ? ctx.config.navQueryId : savedFlexQueryId);
  if (!/^[A-Za-z0-9]+$/.test(token) || !/^\d+$/.test(queryId)) {
    return { status: 400, body: { error: "Token 须为字母数字，Query ID 须为纯数字" } };
  }
  const existing = ctx.envPath && fs.existsSync(ctx.envPath) ? fs.readFileSync(ctx.envPath, "utf8") : "";
  const prefix = purpose === "nav" ? "IBKR_NAV_FLEX_" : "IBKR_FLEX_";
  let next = upsertEnvVar(existing, prefix + "TOKEN", token);
  next = upsertEnvVar(next, prefix + "QUERY_ID", queryId);
  if (purpose === "nav") {
    if (ctx.envPath) writeCredentials(ctx.envPath, next);
    ctx.config = { ...ctx.config, navToken: token, navQueryId: queryId };
    const navCooldownUntil = await activeNavCooldownUntil(ctx);
    return { status: 200, body: { ok: true, navCooldownUntil } };
  }
  const changed = queryId !== ctx.config.flexQueryId;
  const flexCooldownUntil = changed ? null : await activeCooldownUntil(ctx);
  if (ctx.envPath) writeCredentials(ctx.envPath, next);
  if (changed) {
    try {
      await ctx.repo.setSetting(COOLDOWN_SETTING_KEY, "");
    } catch {
      if (ctx.envPath) writeCredentials(ctx.envPath, existing);
      return { status: 500, body: { error: "重置冷却失败，请重试" } };
    }
  }
  ctx.config = { ...ctx.config, flexToken: token, flexQueryId: queryId };
  return { status: 200, body: { ok: true, flexCooldownUntil } };
}

function extractXml(xmlInput: unknown): string | null {
  if (typeof xmlInput === "string") return xmlInput.trim() ? xmlInput : null;
  if (xmlInput && typeof xmlInput === "object" && "xml" in xmlInput) {
    const c = (xmlInput as { xml?: unknown }).xml;
    if (typeof c === "string" && c.trim()) return c;
  }
  return null;
}

export async function handlePreviewXml(ctx: ApiContext, xmlInput: unknown): Promise<ApiResult> {
  const xml = extractXml(xmlInput);
  if (!xml) return { status: 400, body: { error: "Missing XML payload" } };
  try {
    const buffer = Buffer.from(xml, "utf8");
    const preview = await ctx.repo.previewFlexXml(buffer);
    const pendingId = stagePending(ctx, buffer, "manual_file");
    return { status: 200, body: { pendingId, preview } };
  } catch (err) {
    if (err instanceof FlexParseError) return { status: 400, body: { error: err.message } };
    throw err;
  }
}

export async function handlePreviewFlexSync(ctx: ApiContext): Promise<ApiResult> {
  const cooling = await activeCooldownUntil(ctx);
  if (cooling) return cooldownResult(cooling);
  const { flexQueryId: queryId } = ctx.config;
  try {
    const buffer = ctx.flexFetch
      ? await ctx.flexFetch()
      : await fetchFlexStatement({ token: ctx.config.flexToken, queryId });
    const preview = await ctx.repo.previewFlexXml(buffer);
    const pendingId = stagePending(ctx, buffer, "flex_api");
    return { status: 200, body: { pendingId, preview } };
  } catch (err) {
    if (err instanceof FlexApiError) return flexErrorResult(ctx, err, queryId);
    if (err instanceof FlexParseError) return { status: 502, body: { error: err.message } };
    throw err;
  }
}

export async function handleConfirmImport(ctx: ApiContext, body: unknown): Promise<ApiResult> {
  const b = (body ?? {}) as { pendingId?: unknown; overwrite?: unknown };
  const pendingId = typeof b.pendingId === "string" ? b.pendingId : "";
  const pending = ctx.pendingImports?.get(pendingId);
  if (!pending || pending.owner !== ctx.repo || Date.now() - pending.createdAt >= PENDING_TTL_MS) {
    if (pending?.owner === ctx.repo) ctx.pendingImports?.delete(pendingId);
    return { status: 404, body: { error: "预览已过期或不存在，请重新获取" } };
  }
  ctx.pendingImports?.delete(pendingId);
  try {
    const summary = await ctx.repo.importFlexXml(pending.buffer, pending.sourceType, {
      overwrite: b.overwrite === true,
    });
    return { status: 200, body: summary };
  } catch (err) {
    if (ctx.pendingImports && ctx.pendingImports.size < PENDING_MAX &&
        Date.now() - pending.createdAt < PENDING_TTL_MS) {
      ctx.pendingImports.set(pendingId, pending);
    }
    if (err instanceof FlexParseError) return { status: 400, body: { error: err.message } };
    throw err;
  }
}

export function handleCancelImport(ctx: ApiContext, pendingId: string): ApiResult {
  if (ctx.pendingImports?.get(pendingId)?.owner === ctx.repo) ctx.pendingImports.delete(pendingId);
  return { status: 200, body: { ok: true } };
}
