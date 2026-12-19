import crypto from "node:crypto";
import fs from "node:fs";
import type { AppConfig } from "../config.ts";
import { isValidIsoDate } from "../config.ts";
import type { AnalysisRepository } from "../db/analysisRepository.ts";
import { buildDailyCalendar, buildSymbolLedger } from "../engine/calendarLedger.ts";
import { canSimulate, type SimulationRequest, type PortfolioSummary } from "../../../shared/src/types.ts";
import { summarizeActivity } from "../engine/costBasis.ts";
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
}

export interface PendingImport {
  readonly revision: string;
  readonly owner: AnalysisRepository;
  readonly buffer: Buffer;
  readonly sourceType: "manual_file" | "flex_api";
  readonly createdAt: number;
}

const COOLDOWN_SETTING_KEY = "flex_cooldown_until";
const COOLDOWN_MS = 30 * 60 * 1000;

async function activeCooldownUntil(ctx: ApiContext): Promise<string | null> {
  const raw = await ctx.repo.getSetting(COOLDOWN_SETTING_KEY);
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

async function flexErrorResult(ctx: ApiContext, err: FlexApiError, queryId: string): Promise<ApiResult> {
  if (err.code === "1025") {
    if (queryId !== ctx.config.flexQueryId) {
      return { status: 429, body: { error: "原查询受到限流，当前查询已切换", code: err.code } };
    }
    const until = new Date(Date.now() + COOLDOWN_MS).toISOString();
    await ctx.repo.setSetting(COOLDOWN_SETTING_KEY, until);
    return cooldownResult(until);
  }
  return { status: 502, body: { error: err.message, code: err.code } };
}

const PENDING_TTL_MS = 30 * 60 * 1000;
const PENDING_MAX = 20;

function stagePending(ctx: ApiContext, buffer: Buffer, sourceType: PendingImport["sourceType"], revision: string): string {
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
  map.set(id, { owner: ctx.repo, buffer, revision, sourceType, createdAt: now });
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
  return {
    status: 200,
    body: {
      ok: true,
      host: ctx.config.host,
      hasNavCredentials: Boolean(ctx.config.navToken && ctx.config.navQueryId &&
        /^[A-Za-z0-9]+$/.test(ctx.config.navToken) && /^\d+$/.test(ctx.config.navQueryId)),
      hasFlexCredentials:
        Boolean(ctx.config.flexToken && ctx.config.flexToken !== "your_flex_token_here") &&
        Boolean(ctx.config.flexQueryId && ctx.config.flexQueryId !== "your_flex_query_id_here"),
      importCount: (await ctx.repo.listImports()).length,
      flexCooldownUntil: await activeCooldownUntil(ctx),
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
  const summary = summarizeActivity(await ctx.repo.readActivity(effectiveCutoff ?? undefined), effectiveCutoff);
  if (summary.integrity?.unavailable) return { status: 409, body: { ...summary,
    error: "缺少可信持仓快照，请核对导入区段。旧库请先使用 rebuild-copy 重建副本" } };
  return { status: 200, body: summary };
}

// The browser runs the scenario math locally. Re-read the authorized ledger for
// both modes and never accept a client-provided cost, direction or status.
export async function handleSimulationBasis(ctx: ApiContext, payload: unknown): Promise<ApiResult> {
  const input = payload as Partial<SimulationRequest> | null;
  if (!input || !["single", "batches"].includes(input.kind ?? "") ||
      typeof input.underlyingConid !== "string" || !input.version)
    return { status: 400, body: { error: "推演参数不完整" } };
  const result = await handleGetPortfolio(ctx);
  const summary = result.body as PortfolioSummary;
  const row = summary.openPositions.find(r => r.underlyingConid === input.underlyingConid);
  if (result.status !== 200 || summary.version !== input.version || !row || !canSimulate(row))
    return { status: 409, body: { error: "持仓或统计区间已变化，或该标的暂不能推演，请刷新",
      status: row?.status ?? summary.status, reasons: row?.reasons ?? summary.integrity?.issues } };
  return { status: 200, body: { version: summary.version, cutoffDate: summary.cutoffDate, asOfDate: summary.asOfDate, row } };
}

export async function handleGetCalendar(ctx: ApiContext, cutoffOverride?: string): Promise<ApiResult> {
  const { cutoffDate, error } = await resolveCutoffDate(ctx, cutoffOverride);
  if (error) return error;

  const effectiveCutoff = cutoffDate || null;
  const data = await ctx.repo.readActivity(effectiveCutoff ?? undefined);
  const { trades, cash, integrity } = data;
  const version = integrity?.version ?? "";
  const included = (account: string, date: string) => date <= (integrity?.snapshotDates[account] ?? "");
  const entries = buildDailyCalendar(trades.filter(t => included(t.accountId, t.tradeDate)),
    cash.filter(c => included(c.accountId, c.reportDate)), effectiveCutoff);
  const excluded = buildDailyCalendar(trades.filter(t => !included(t.accountId, t.tradeDate)),
    cash.filter(c => !included(c.accountId, c.reportDate)), effectiveCutoff);
  return { status: 200, body: { cutoffDate: effectiveCutoff, entries, excluded, version, integrity } };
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
  const data = await ctx.repo.readActivity(effectiveCutoff ?? undefined);
  const { trades, cash, integrity } = data;
  const version = integrity?.version ?? "";
  const all = buildSymbolLedger(underlyingConid.trim(), trades, cash, effectiveCutoff);
  const events = all.filter(e => e.eventDate <= (integrity?.snapshotDates[e.accountId] ?? ""));
  const excluded = all.filter(e => e.eventDate > (integrity?.snapshotDates[e.accountId] ?? ""));
  return {
    status: 200,
    body: { underlyingConid: underlyingConid.trim(), cutoffDate: effectiveCutoff, events, excluded, version, integrity },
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
  const token = typeof b.token === "string" ? b.token.trim() : "";
  const queryId = typeof b.queryId === "string" ? b.queryId.trim() : "";
  if (!/^[A-Za-z0-9]+$/.test(token) || !/^\d+$/.test(queryId)) {
    return { status: 400, body: { error: "Token 须为字母数字，Query ID 须为纯数字" } };
  }
  // Older clients omitted purpose and only supported analysis.
  const purpose = b.purpose === undefined ? "analysis" : b.purpose;
  if (purpose !== "analysis" && purpose !== "nav") {
    return { status: 400, body: { error: "未知的 Flex 查询用途" } };
  }
  const existing = ctx.envPath && fs.existsSync(ctx.envPath) ? fs.readFileSync(ctx.envPath, "utf8") : "";
  const prefix = purpose === "nav" ? "IBKR_NAV_FLEX_" : "IBKR_FLEX_";
  let next = upsertEnvVar(existing, prefix + "TOKEN", token);
  next = upsertEnvVar(next, prefix + "QUERY_ID", queryId);
  if (purpose === "nav") {
    if (ctx.envPath) writeCredentials(ctx.envPath, next);
    ctx.config = { ...ctx.config, navToken: token, navQueryId: queryId };
    return { status: 200, body: { ok: true } };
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
    const preview = await ctx.repo.previewFlexXml(buffer, ctx.config.defaultCutoffDate);
    const pendingId = stagePending(ctx, buffer, "manual_file", preview.revision);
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
    const preview = await ctx.repo.previewFlexXml(buffer, ctx.config.defaultCutoffDate);
    const pendingId = stagePending(ctx, buffer, "flex_api", preview.revision);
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
    const preview = await ctx.repo.previewFlexXml(pending.buffer, ctx.config.defaultCutoffDate);
    if (preview.revision !== pending.revision) {
      const nextId = stagePending(ctx, pending.buffer, pending.sourceType, preview.revision);
      return { status: 409, body: { error: "账本已更新，请重新确认", pendingId: nextId, preview } };
    }
    const summary = await ctx.repo.importFlexXml(pending.buffer, pending.sourceType, {
      revision: preview.revision,
      overwrite: typeof b.overwrite === "boolean" ? b.overwrite : undefined,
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
