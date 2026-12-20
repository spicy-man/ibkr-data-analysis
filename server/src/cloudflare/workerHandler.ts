import { D1AnalysisRepository, type D1DatabaseLike } from "../db/d1Repository.ts";
import { buildDailyCalendar, buildSymbolLedger } from "../engine/calendarLedger.ts";
import { computePortfolioCostBasis } from "../engine/costBasis.ts";
import { FlexParseError } from "../parser/flexXml.ts";
import { fetchFlexStatement, FlexApiError } from "../sync/flexClient.ts";

export interface CloudflareAnalysisEnv {
  readonly ANALYSIS_DB?: D1DatabaseLike;
  readonly DB?: D1DatabaseLike;
  readonly IBKR_ENCRYPTION_KEY?: string;
  readonly SESSION_SECRET?: string;
  readonly APP_PASSWORD?: string;
  readonly IBKR_FLEX_TOKEN?: string;
  readonly IBKR_FLEX_QUERY_ID?: string;
  readonly IBKR_ANALYSIS_FLEX_TOKEN?: string;
  readonly IBKR_ANALYSIS_FLEX_QUERY_ID?: string;
  readonly IBKR_NAV_FLEX_TOKEN?: string;
  readonly IBKR_NAV_FLEX_QUERY_ID?: string;
  readonly DEFAULT_CUTOFF_DATE?: string;
  readonly [key: string]: unknown;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const CUTOFF_SETTING_KEY = "cutoff_date";
const COOLDOWN_SETTING_KEY = "flex_cooldown_until";
const NAV_COOLDOWN_SETTING_KEY = "nav_flex_cooldown_until";
const COOLDOWN_MS = 30 * 60 * 1000;
const PENDING_TTL_MS = 30 * 60 * 1000;
const MAX_BODY_BYTES = 25 * 1024 * 1024;

function isValidIsoDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}

function normalizeLedgerId(raw: string | null | undefined): string | null {
  const trimmed = (raw ?? "").trim() || "default";
  if (!/^[a-zA-Z0-9_-]{1,64}$/.test(trimmed)) return null;
  return trimmed;
}

function ledgerEnvSuffix(ledgerId: string): string {
  if (ledgerId === "default") return "";
  return `_${ledgerId.replace(/[^a-zA-Z0-9]+/g, "_").toUpperCase()}`;
}

function maskSecret(val: string): string {
  const s = val.trim();
  if (!s) return "";
  if (s.length <= 4) return "*".repeat(s.length);
  return `${"*".repeat(Math.max(2, s.length - 4))}${s.slice(-4)}`;
}

function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]!);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function fromBase64Url(str: string): Uint8Array<ArrayBuffer> {
  const normalized = String(str || "").replace(/-/g, "+").replace(/_/g, "/");
  const padded = normalized + "=".repeat((4 - (normalized.length % 4)) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(new ArrayBuffer(binary.length));
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function getEncryptionSecret(env: CloudflareAnalysisEnv): string {
  for (const item of [env.IBKR_ENCRYPTION_KEY, env.SESSION_SECRET, env.APP_PASSWORD]) {
    if (typeof item === "string" && item.trim()) return item.trim();
  }
  return "";
}

async function deriveAesKey(env: CloudflareAnalysisEnv): Promise<CryptoKey> {
  const secret = getEncryptionSecret(env);
  if (!secret) {
    throw new Error("服务端未配置 SESSION_SECRET 或 IBKR_ENCRYPTION_KEY，无法加密保存密钥。");
  }
  const keyMaterial = await crypto.subtle.digest("SHA-256", encoder.encode(`ibkr-cred-v1:${secret}`));
  return crypto.subtle.importKey("raw", keyMaterial, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
}

async function encryptCredentials(
  env: CloudflareAnalysisEnv,
  payload: { token: string; queryId: string },
): Promise<{ ciphertext: string; iv: string }> {
  const key = await deriveAesKey(env);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const plaintext = encoder.encode(JSON.stringify(payload));
  const encrypted = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, plaintext));
  return { ciphertext: toBase64Url(encrypted), iv: toBase64Url(iv) };
}

async function decryptCredentials(
  env: CloudflareAnalysisEnv,
  ciphertext: string,
  iv: string,
): Promise<{ token: string; queryId: string }> {
  const key = await deriveAesKey(env);
  const plainBuf = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: fromBase64Url(iv) },
    key,
    fromBase64Url(ciphertext),
  );
  const parsed = JSON.parse(decoder.decode(plainBuf)) as { token?: unknown; queryId?: unknown };
  if (!parsed || typeof parsed.token !== "string" || typeof parsed.queryId !== "string") {
    throw new Error("已保存的 IBKR 密钥结构无效。");
  }
  return { token: parsed.token.trim(), queryId: parsed.queryId.trim() };
}

function envStr(env: CloudflareAnalysisEnv, key: string): string {
  const val = env[key];
  return typeof val === "string" ? val.trim() : "";
}

interface ResolvedFlexCredentials {
  readonly analysisToken: string;
  readonly analysisQueryId: string;
  readonly navToken: string;
  readonly navQueryId: string;
}

async function readAnalysisDbCred(
  env: CloudflareAnalysisEnv,
  ledgerId: string,
  purpose: "analysis" | "nav",
): Promise<{ token: string; queryId: string } | null> {
  if (!env.ANALYSIS_DB) return null;
  try {
    const row = await env.ANALYSIS_DB
      .prepare("SELECT ciphertext, iv FROM analysis_credentials WHERE ledger_id = ? AND purpose = ?")
      .bind(ledgerId, purpose)
      .first<{ ciphertext?: string; iv?: string }>();
    if (row?.ciphertext && row?.iv) {
      return await decryptCredentials(env, row.ciphertext, row.iv);
    }
  } catch {
    // Missing table or decrypt mismatch falls through safely.
  }
  return null;
}

async function readMainDbNavCred(
  env: CloudflareAnalysisEnv,
  ledgerId: string,
): Promise<{ token: string; queryId: string } | null> {
  if (!env.DB) return null;
  try {
    const row = await env.DB
      .prepare("SELECT ciphertext, iv FROM ibkr_credentials WHERE ledger_id = ?")
      .bind(ledgerId)
      .first<{ ciphertext?: string; iv?: string }>();
    if (row?.ciphertext && row?.iv) {
      return await decryptCredentials(env, row.ciphertext, row.iv);
    }
  } catch {
    // Missing table or decrypt mismatch falls through safely.
  }
  return null;
}

async function resolveCredentials(env: CloudflareAnalysisEnv, ledgerId: string): Promise<ResolvedFlexCredentials> {
  const [analysisDb, navDb, mainNavDb] = await Promise.all([
    readAnalysisDbCred(env, ledgerId, "analysis"),
    readAnalysisDbCred(env, ledgerId, "nav"),
    readMainDbNavCred(env, ledgerId),
  ]);

  const suffix = ledgerEnvSuffix(ledgerId);
  const isDefault = ledgerId === "default";
  const envSharedToken = envStr(env, `IBKR_FLEX_TOKEN${suffix}`) || envStr(env, "IBKR_FLEX_TOKEN");
  const envNavToken = envStr(env, `IBKR_NAV_FLEX_TOKEN${suffix}`) || (isDefault ? envStr(env, "IBKR_NAV_FLEX_TOKEN") : "") || envSharedToken;
  const envNavQuery =
    envStr(env, `IBKR_NAV_FLEX_QUERY_ID${suffix}`) ||
    envStr(env, `IBKR_FLEX_QUERY_ID${suffix}`) ||
    (isDefault ? envStr(env, "IBKR_NAV_FLEX_QUERY_ID") || envStr(env, "IBKR_FLEX_QUERY_ID") : "");
  const envAnalysisToken = envStr(env, `IBKR_ANALYSIS_FLEX_TOKEN${suffix}`) || (isDefault ? envStr(env, "IBKR_ANALYSIS_FLEX_TOKEN") : "") || envSharedToken;
  const envAnalysisQuery =
    envStr(env, `IBKR_ANALYSIS_FLEX_QUERY_ID${suffix}`) ||
    (isDefault ? envStr(env, "IBKR_ANALYSIS_FLEX_QUERY_ID") : "");

  const navToken = navDb?.token || mainNavDb?.token || envNavToken || analysisDb?.token || "";
  const navQueryId = navDb?.queryId || mainNavDb?.queryId || envNavQuery || "";
  const analysisToken = analysisDb?.token || envAnalysisToken || navToken || "";
  const analysisQueryId = analysisDb?.queryId || envAnalysisQuery || "";

  return {
    analysisToken: /^[A-Za-z0-9]+$/.test(analysisToken) ? analysisToken : "",
    analysisQueryId: /^\d+$/.test(analysisQueryId) ? analysisQueryId : "",
    navToken: /^[A-Za-z0-9]+$/.test(navToken) ? navToken : "",
    navQueryId: /^\d+$/.test(navQueryId) ? navQueryId : "",
  };
}

async function activeCooldownUntil(repo: D1AnalysisRepository): Promise<string | null> {
  const raw = await repo.getSetting(COOLDOWN_SETTING_KEY);
  if (!raw) return null;
  return Date.parse(raw) > Date.now() ? raw : null;
}

async function hashQueryId(queryId: string): Promise<string> {
  const buf = await crypto.subtle.digest("SHA-256", encoder.encode(`nav-q:${queryId}`));
  return toBase64Url(new Uint8Array(buf)).slice(0, 24);
}

async function activeNavCooldownUntil(repo: D1AnalysisRepository, navQueryId: string): Promise<string | null> {
  if (!navQueryId) return null;
  const raw = await repo.getSetting(NAV_COOLDOWN_SETTING_KEY);
  if (!raw) return null;
  const sep = raw.indexOf("|");
  if (sep <= 0) return null;
  const storedKey = raw.slice(0, sep);
  const until = raw.slice(sep + 1);
  if (storedKey !== await hashQueryId(navQueryId)) return null;
  return Date.parse(until) > Date.now() ? until : null;
}

function cooldownResponse(until: string): Response {
  const hhmm = new Date(until).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" });
  return jsonResponse(
    {
      error: `IBKR 因失败请求过多暂时限制了你的 Token，请等到 ${hhmm} 之后再试。期间可在 IBKR 网页手动下载 XML，用「导入历史 XML」导入。`,
      code: "COOLDOWN",
      cooldownUntil: until,
    },
    429,
  );
}

async function flexErrorResponse(
  repo: D1AnalysisRepository,
  err: FlexApiError,
  queryId: string,
  purpose: "analysis" | "nav" = "analysis",
): Promise<Response> {
  if (err.code === "1025") {
    const until = new Date(Date.now() + COOLDOWN_MS).toISOString();
    if (purpose === "nav") {
      await repo.setSetting(NAV_COOLDOWN_SETTING_KEY, `${await hashQueryId(queryId)}|${until}`);
    } else {
      await repo.setSetting(COOLDOWN_SETTING_KEY, until);
    }
    return cooldownResponse(until);
  }
  return jsonResponse({ error: err.message, code: err.code }, 502);
}

async function resolveCutoffDate(
  repo: D1AnalysisRepository,
  env: CloudflareAnalysisEnv,
  override: string | null,
): Promise<{ cutoffDate: string | null; error?: Response }> {
  if (override !== null && override !== "") {
    if (!isValidIsoDate(override)) {
      return { cutoffDate: null, error: jsonResponse({ error: "Invalid cutoffDate: expected YYYY-MM-DD" }, 400) };
    }
    return { cutoffDate: override };
  }
  const stored = await repo.getSetting(CUTOFF_SETTING_KEY);
  if (stored === "") return { cutoffDate: null };
  const envDefault = envStr(env, "DEFAULT_CUTOFF_DATE");
  const fallback = envDefault && isValidIsoDate(envDefault) ? envDefault : null;
  return { cutoffDate: stored ?? fallback };
}

async function readTextLimited(request: Request): Promise<{ ok: true; text: string } | { ok: false; response: Response }> {
  const contentLength = Number(request.headers.get("Content-Length"));
  if (Number.isFinite(contentLength) && contentLength > MAX_BODY_BYTES) {
    return { ok: false, response: jsonResponse({ error: "请求正文过大" }, 413) };
  }
  let text: string;
  try {
    text = await request.text();
  } catch {
    return { ok: false, response: jsonResponse({ error: "请求正文读取失败" }, 400) };
  }
  if (encoder.encode(text).length > MAX_BODY_BYTES) {
    return { ok: false, response: jsonResponse({ error: "请求正文过大" }, 413) };
  }
  return { ok: true, text };
}

async function readJsonBody(request: Request): Promise<{ ok: true; body: unknown } | { ok: false; response: Response }> {
  const raw = await readTextLimited(request);
  if (!raw.ok) return raw;
  if (!raw.text.trim()) return { ok: true, body: {} };
  try {
    return { ok: true, body: JSON.parse(raw.text) };
  } catch {
    return { ok: false, response: jsonResponse({ error: "请求正文格式错误" }, 400) };
  }
}

async function stagePendingImport(
  db: D1DatabaseLike,
  ledgerId: string,
  xmlText: string,
  sourceType: "manual_file" | "flex_api",
): Promise<string> {
  const now = Date.now();
  const expiredBefore = now - PENDING_TTL_MS;
  const pendingId = crypto.randomUUID();
  await db.batch([
    db.prepare("DELETE FROM pending_imports WHERE ledger_id = ? AND created_at <= ?").bind(ledgerId, expiredBefore),
    db
      .prepare(
        "INSERT INTO pending_imports (pending_id, ledger_id, source_type, xml_text, created_at) VALUES (?, ?, ?, ?, ?)",
      )
      .bind(pendingId, ledgerId, sourceType, xmlText, now),
  ]);
  return pendingId;
}

export async function handleIbkrAnalysisRequest(
  request: Request,
  env: CloudflareAnalysisEnv,
  apiPrefix = "/ibkr/api",
): Promise<Response> {
  try {
    return await routeIbkrAnalysisRequest(request, env, apiPrefix);
  } catch {
    return jsonResponse({ error: "云端持仓分析服务内部错误，请稍后重试" }, 500);
  }
}

async function routeIbkrAnalysisRequest(
  request: Request,
  env: CloudflareAnalysisEnv,
  apiPrefix = "/ibkr/api",
): Promise<Response> {
  if (!env.ANALYSIS_DB) {
    return jsonResponse({ error: "服务端尚未绑定 ANALYSIS_DB 分析数据库。" }, 503);
  }

  const url = new URL(request.url);
  const method = request.method.toUpperCase();
  const subPath = url.pathname.startsWith(apiPrefix) ? url.pathname.slice(apiPrefix.length) : url.pathname;

  if (subPath === "/ledgers" && method === "GET") {
    return jsonResponse([]);
  }

  const ledgerId = normalizeLedgerId(url.searchParams.get("ledger") || request.headers.get("X-Analysis-Ledger"));
  if (!ledgerId) {
    return jsonResponse({ error: "无效的账本标识" }, 400);
  }

  const repo = new D1AnalysisRepository(env.ANALYSIS_DB, ledgerId);

  if (subPath === "/health" && method === "GET") {
    const [creds, imports, flexCooldownUntil] = await Promise.all([
      resolveCredentials(env, ledgerId),
      repo.listImports(),
      activeCooldownUntil(repo),
    ]);
    const navCooldownUntil = await activeNavCooldownUntil(repo, creds.navQueryId);
    return jsonResponse({
      ok: true,
      host: "cloudflare-worker",
      hasFlexToken: Boolean(creds.analysisToken || creds.navToken),
      hasFlexCredentials: Boolean(creds.analysisToken && creds.analysisQueryId),
      hasNavCredentials: Boolean(creds.navToken && creds.navQueryId),
      importCount: imports.length,
      flexCooldownUntil,
      navCooldownUntil,
    });
  }

  if (subPath === "/settings" && method === "GET") {
    const { cutoffDate } = await resolveCutoffDate(repo, env, null);
    return jsonResponse({ cutoffDate });
  }

  if (subPath === "/settings/cutoff-date" && method === "PUT") {
    const parsed = await readJsonBody(request);
    if (!parsed.ok) return parsed.response;
    const payload = parsed.body;
    if (!payload || typeof payload !== "object") {
      return jsonResponse({ error: "Expected JSON object body" }, 400);
    }
    const raw = (payload as { cutoffDate?: unknown }).cutoffDate;
    if (raw === null || raw === "") {
      await repo.setSetting(CUTOFF_SETTING_KEY, "");
      return jsonResponse({ cutoffDate: null });
    }
    if (typeof raw !== "string" || !isValidIsoDate(raw)) {
      return jsonResponse({ error: "cutoffDate must be null or YYYY-MM-DD" }, 400);
    }
    await repo.setSetting(CUTOFF_SETTING_KEY, raw);
    return jsonResponse({ cutoffDate: raw });
  }

  if (subPath === "/portfolio" && method === "GET") {
    const { cutoffDate, error } = await resolveCutoffDate(repo, env, url.searchParams.get("cutoffDate"));
    if (error) return error;
    const effectiveCutoff = cutoffDate || null;
    const { positions, trades, cash, equitySummaries } = await repo.readActivity(effectiveCutoff ?? undefined, true);
    const summary = computePortfolioCostBasis(positions, trades, cash, effectiveCutoff, equitySummaries);
    return jsonResponse(summary);
  }

  if (subPath === "/calendar" && method === "GET") {
    const { cutoffDate, error } = await resolveCutoffDate(repo, env, url.searchParams.get("cutoffDate"));
    if (error) return error;
    const effectiveCutoff = cutoffDate || null;
    const { trades, cash } = await repo.readActivity(effectiveCutoff ?? undefined, false);
    const entries = buildDailyCalendar(trades, cash, effectiveCutoff);
    return jsonResponse({ cutoffDate: effectiveCutoff, entries });
  }

  const symbolMatch = /^\/symbols\/([^/]+)\/ledger$/.exec(subPath);
  if (symbolMatch && method === "GET") {
    let underlyingConid = "";
    try {
      underlyingConid = decodeURIComponent(symbolMatch[1] ?? "").trim();
    } catch {
      return jsonResponse({ error: "Invalid underlyingConid encoding" }, 400);
    }
    if (!underlyingConid) {
      return jsonResponse({ error: "Missing underlyingConid" }, 400);
    }
    const { cutoffDate, error } = await resolveCutoffDate(repo, env, url.searchParams.get("cutoffDate"));
    if (error) return error;
    const effectiveCutoff = cutoffDate || null;
    const { trades, cash } = await repo.readActivity(effectiveCutoff ?? undefined, false);
    const events = buildSymbolLedger(underlyingConid, trades, cash, effectiveCutoff);
    return jsonResponse({ underlyingConid, cutoffDate: effectiveCutoff, events });
  }

  if (subPath === "/imports" && method === "GET") {
    return jsonResponse({ imports: await repo.listImports() });
  }

  if (/^\/imports\/\d+$/.test(subPath) && method === "DELETE") {
    return jsonResponse({ error: "云端模式不归档原始 XML，不支持按批次撤销导入" }, 501);
  }

  if (subPath === "/imports/xml" && method === "POST") {
    const raw = await readTextLimited(request);
    if (!raw.ok) return raw.response;
    let xmlString = raw.text;
    const ct = (request.headers.get("Content-Type") || "").toLowerCase();
    if (ct.includes("application/json")) {
      try {
        const obj = JSON.parse(raw.text) as { xml?: unknown };
        xmlString = typeof obj.xml === "string" ? obj.xml : "";
      } catch {
        return jsonResponse({ error: "请求正文格式错误" }, 400);
      }
    }
    if (!xmlString.trim()) {
      return jsonResponse({ error: "Missing XML payload" }, 400);
    }
    try {
      const summary = await repo.importFlexXml(xmlString, "manual_file");
      return jsonResponse(summary);
    } catch (err) {
      if (err instanceof FlexParseError) return jsonResponse({ error: err.message }, 400);
      throw err;
    }
  }

  if (subPath === "/imports/preview" && method === "POST") {
    const raw = await readTextLimited(request);
    if (!raw.ok) return raw.response;
    let xmlString = raw.text;
    const ct = (request.headers.get("Content-Type") || "").toLowerCase();
    if (ct.includes("application/json")) {
      try {
        const obj = JSON.parse(raw.text) as { xml?: unknown };
        xmlString = typeof obj.xml === "string" ? obj.xml : "";
      } catch {
        return jsonResponse({ error: "请求正文格式错误" }, 400);
      }
    }
    if (!xmlString.trim()) {
      return jsonResponse({ error: "Missing XML payload" }, 400);
    }
    try {
      const preview = await repo.previewFlexXml(xmlString);
      const pendingId = await stagePendingImport(env.ANALYSIS_DB, ledgerId, xmlString, "manual_file");
      return jsonResponse({ pendingId, preview });
    } catch (err) {
      if (err instanceof FlexParseError) return jsonResponse({ error: err.message }, 400);
      throw err;
    }
  }

  if (subPath === "/imports/confirm" && method === "POST") {
    const parsed = await readJsonBody(request);
    if (!parsed.ok) return parsed.response;
    const b = (parsed.body ?? {}) as { pendingId?: unknown; overwrite?: unknown };
    const pendingId = typeof b.pendingId === "string" ? b.pendingId.trim() : "";
    if (!pendingId) {
      return jsonResponse({ error: "预览已过期或不存在，请重新获取" }, 404);
    }
    const row = await env.ANALYSIS_DB
      .prepare("SELECT source_type, xml_text, created_at FROM pending_imports WHERE pending_id = ? AND ledger_id = ?")
      .bind(pendingId, ledgerId)
      .first<{ source_type?: string; xml_text?: string; created_at?: number }>();

    if (!row || !row.xml_text || Date.now() - Number(row.created_at ?? 0) >= PENDING_TTL_MS) {
      await env.ANALYSIS_DB
        .prepare("DELETE FROM pending_imports WHERE pending_id = ? AND ledger_id = ?")
        .bind(pendingId, ledgerId)
        .run();
      return jsonResponse({ error: "预览已过期或不存在，请重新获取" }, 404);
    }

    const sourceType = row.source_type === "flex_api" ? "flex_api" : "manual_file";
    try {
      const summary = await repo.importFlexXml(row.xml_text, sourceType, { overwrite: b.overwrite === true });
      await env.ANALYSIS_DB
        .prepare("DELETE FROM pending_imports WHERE pending_id = ? AND ledger_id = ?")
        .bind(pendingId, ledgerId)
        .run();
      return jsonResponse(summary);
    } catch (err) {
      if (err instanceof FlexParseError) return jsonResponse({ error: err.message }, 400);
      throw err;
    }
  }

  const pendingMatch = /^\/imports\/pending\/([^/]+)$/.exec(subPath);
  if (pendingMatch && method === "DELETE") {
    let pendingId = "";
    try {
      pendingId = decodeURIComponent(pendingMatch[1] ?? "");
    } catch {
      return jsonResponse({ error: "Invalid pendingId encoding" }, 400);
    }
    if (pendingId) {
      await env.ANALYSIS_DB
        .prepare("DELETE FROM pending_imports WHERE pending_id = ? AND ledger_id = ?")
        .bind(pendingId, ledgerId)
        .run();
    }
    return jsonResponse({ ok: true });
  }

  if (subPath === "/settings/flex-credentials" && method === "PUT") {
    if (url.searchParams.has("purpose")) {
      return jsonResponse({ error: "请仅在请求正文指定查询用途" }, 400);
    }
    const parsed = await readJsonBody(request);
    if (!parsed.ok) return parsed.response;
    const b = (parsed.body ?? {}) as { purpose?: unknown; token?: unknown; queryId?: unknown };
    const purpose = b.purpose === undefined ? "analysis" : b.purpose;
    if (purpose !== "analysis" && purpose !== "nav") {
      return jsonResponse({ error: "未知的 Flex 查询用途" }, 400);
    }
    const existing = await resolveCredentials(env, ledgerId);
    const rawToken = typeof b.token === "string" ? b.token.trim() : "";
    const rawQueryId = typeof b.queryId === "string" ? b.queryId.trim() : "";
    const token =
      rawToken || (purpose === "nav" ? existing.navToken || existing.analysisToken : existing.analysisToken || existing.navToken);
    const queryId = rawQueryId || (purpose === "nav" ? existing.navQueryId : existing.analysisQueryId);

    if (!/^[A-Za-z0-9]+$/.test(token) || !/^\d+$/.test(queryId)) {
      return jsonResponse({ error: "Token 须为字母数字，Query ID 须为纯数字" }, 400);
    }

    let encrypted: { ciphertext: string; iv: string };
    try {
      encrypted = await encryptCredentials(env, { token, queryId });
    } catch (err) {
      return jsonResponse({ error: err instanceof Error ? err.message : "密钥加密失败" }, 503);
    }

    const now = new Date().toISOString();
    await env.ANALYSIS_DB
      .prepare(
        `INSERT INTO analysis_credentials (ledger_id, purpose, ciphertext, iv, query_id_hint, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(ledger_id, purpose) DO UPDATE SET
           ciphertext = excluded.ciphertext,
           iv = excluded.iv,
           query_id_hint = excluded.query_id_hint,
           updated_at = excluded.updated_at`,
      )
      .bind(ledgerId, purpose, encrypted.ciphertext, encrypted.iv, maskSecret(queryId), now)
      .run();

    if (purpose === "nav") {
      const navCooldownUntil = await activeNavCooldownUntil(repo, queryId);
      return jsonResponse({ ok: true, navCooldownUntil });
    }

    const changed = queryId !== existing.analysisQueryId;
    if (changed) {
      await repo.setSetting(COOLDOWN_SETTING_KEY, "");
    }
    const flexCooldownUntil = changed ? null : await activeCooldownUntil(repo);
    return jsonResponse({ ok: true, flexCooldownUntil });
  }

  if (subPath === "/sync/flex/preview" && method === "POST") {
    const cooling = await activeCooldownUntil(repo);
    if (cooling) return cooldownResponse(cooling);
    const creds = await resolveCredentials(env, ledgerId);
    if (!creds.analysisToken || !creds.analysisQueryId) {
      return jsonResponse({ error: "尚未配置持仓分析 Flex 凭证，请先在「Flex 配置」中保存。" }, 400);
    }
    try {
      const buffer = await fetchFlexStatement({
        token: creds.analysisToken,
        queryId: creds.analysisQueryId,
        pollIntervalMs: 3_000,
        maxPolls: 8,
      });
      const xmlText = decoder.decode(buffer);
      const preview = await repo.previewFlexXml(xmlText);
      const pendingId = await stagePendingImport(env.ANALYSIS_DB, ledgerId, xmlText, "flex_api");
      return jsonResponse({ pendingId, preview });
    } catch (err) {
      if (err instanceof FlexApiError) return flexErrorResponse(repo, err, creds.analysisQueryId, "analysis");
      if (err instanceof FlexParseError) return jsonResponse({ error: err.message }, 502);
      throw err;
    }
  }

  if (subPath === "/sync/flex" && method === "POST") {
    const cooling = await activeCooldownUntil(repo);
    if (cooling) return cooldownResponse(cooling);
    const creds = await resolveCredentials(env, ledgerId);
    if (!creds.analysisToken || !creds.analysisQueryId) {
      return jsonResponse({ error: "尚未配置持仓分析 Flex 凭证，请先在「Flex 配置」中保存。" }, 400);
    }
    try {
      const buffer = await fetchFlexStatement({
        token: creds.analysisToken,
        queryId: creds.analysisQueryId,
        pollIntervalMs: 3_000,
        maxPolls: 8,
      });
      const summary = await repo.importFlexXml(buffer, "flex_api");
      return jsonResponse(summary);
    } catch (err) {
      if (err instanceof FlexApiError) return flexErrorResponse(repo, err, creds.analysisQueryId, "analysis");
      if (err instanceof FlexParseError) return jsonResponse({ error: err.message }, 502);
      throw err;
    }
  }

  if (subPath === "/sync/equity" && method === "POST") {
    const creds = await resolveCredentials(env, ledgerId);
    const cooling = await activeNavCooldownUntil(repo, creds.navQueryId);
    if (cooling) return cooldownResponse(cooling);
    if (!creds.navToken || !creds.navQueryId) {
      return jsonResponse({ error: "尚未配置 NAV 净清算 Flex 凭证，请先在主看板或「Flex 配置」中保存。" }, 400);
    }
    try {
      const buffer = await fetchFlexStatement({
        token: creds.navToken,
        queryId: creds.navQueryId,
        pollIntervalMs: 3_000,
        maxPolls: 8,
      });
      const summary = await repo.importEquityXml(buffer);
      return jsonResponse(summary);
    } catch (err) {
      if (err instanceof FlexApiError) return flexErrorResponse(repo, err, creds.navQueryId, "nav");
      if (err instanceof FlexParseError) return jsonResponse({ error: err.message }, 502);
      throw err;
    }
  }

  return jsonResponse({ error: "未找到该持仓分析接口" }, 404);
}
