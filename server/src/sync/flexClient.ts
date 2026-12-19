/**
 * Read-only IBKR Flex Web Service client (SendRequest + GetStatement).
 * Never logs or exposes Flex Token or Query ID in error messages.
 */

const FLEX_BASE = "https://ndcdyn.interactivebrokers.com/AccountManagement/FlexWebService";
const DEFAULT_USER_AGENT = "ibkr-data-analysis/0.2.0";

const RETRYABLE_ERROR_CODES = new Set(["1019", "1001"]);

export class FlexApiError extends Error {
  readonly code: string | null;

  constructor(message: string, code: string | null = null) {
    super(message);
    this.name = "FlexApiError";
    this.code = code;
  }
}

export interface FlexClientOptions {
  readonly token: string;
  readonly queryId: string;
  readonly fetchImpl?: typeof fetch;
  readonly maxRetries?: number;
  readonly retryDelayMs?: number;
  /** GetStatement 轮询间隔（毫秒），默认沿用 retryDelayMs，否则 15 秒 */
  readonly pollIntervalMs?: number;
  /** GetStatement 首次请求后的最多重试次数，默认 12 次（约 3 分钟） */
  readonly maxPolls?: number;
  readonly sleepImpl?: (ms: number) => Promise<void>;
}

function extractTag(xml: string, tagName: string): string | null {
  const re = new RegExp(`<${tagName}>([\\s\\S]*?)<\\/${tagName}>`);
  const match = re.exec(xml);
  return match?.[1]?.trim() ?? null;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function assertConfigured(token: string, queryId: string): void {
  if (!token || token === "your_flex_token_here") {
    throw new FlexApiError("IBKR_FLEX_TOKEN is not configured in local .env");
  }
  if (!queryId || queryId === "your_flex_query_id_here") {
    throw new FlexApiError("IBKR_FLEX_QUERY_ID is not configured in local .env");
  }
}

type Stage = "SendRequest" | "GetStatement";

// Never forward upstream messages, network errors or URLs containing credentials.
function serviceError(stage: Stage, code: string | null): FlexApiError {
  const hints: Record<string, string> = {
    "1010": "请改用 Activity Flex Query",
    "1012": "Token 已过期",
    "1013": "请检查 IP 限制",
    "1014": "请检查 Query ID",
    "1015": "Token 无效",
    "1018": "请求过于频繁，请稍后再试",
    "1019": "报表仍在生成，请稍后再试",
    "1025": "失败次数过多",
  };
  const safeCode = code && /^\d{4}$/.test(code) ? code : null;
  const hint = safeCode ? hints[safeCode] ?? "IBKR 请求失败" : "请检查 Flex 查询是否输出 XML";
  return new FlexApiError(`Flex ${stage} (${safeCode ?? "no-code"}): ${hint}`, safeCode);
}

async function requestXml(stage: Stage, token: string, query: string, fetchImpl: typeof fetch): Promise<string> {
  const url = new URL(`${FLEX_BASE}/${stage}`);
  url.search = new URLSearchParams({ t: token, q: query, v: "3" }).toString();
  const signal = AbortSignal.timeout(30_000);
  try {
    const response = await fetchImpl(url.toString(), {
      headers: { "User-Agent": DEFAULT_USER_AGENT },
      redirect: "error",
      signal,
    });
    if (!response.ok) throw new FlexApiError(`Flex ${stage} HTTP ${response.status}`);
    return await response.text();
  } catch (err) {
    if (err instanceof FlexApiError) throw err;
    const timeout = signal.aborted || (err instanceof Error && err.name === "TimeoutError");
    throw new FlexApiError(`Flex ${stage} ${timeout ? "请求超时" : "网络请求失败"}`);
  }
}

export async function fetchFlexStatement(options: FlexClientOptions): Promise<Buffer> {
  const token = options.token.trim();
  const queryId = options.queryId.trim();
  assertConfigured(token, queryId);

  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const maxRetries = options.maxRetries ?? 5;
  const retryDelayMs = options.retryDelayMs ?? 3000;
  const sleep = options.sleepImpl ?? defaultSleep;
  const pollIntervalMs = options.pollIntervalMs ?? options.retryDelayMs ?? 15_000;
  const maxPolls = options.maxPolls ?? 12;

  let refCode: string;
  for (let attempt = 0; ; attempt += 1) {
    const xml = await requestXml("SendRequest", token, queryId, fetchImpl);
    if (extractTag(xml, "Status") === "Success") {
      // IBKR specifies that the Url field must be ignored.
      const reference = extractTag(xml, "ReferenceCode");
      if (!reference) throw new FlexApiError("Flex SendRequest missing ReferenceCode");
      refCode = reference;
      break;
    }
    const code = extractTag(xml, "ErrorCode");
    if (!code || !RETRYABLE_ERROR_CODES.has(code) || attempt >= maxRetries) {
      throw serviceError("SendRequest", code);
    }
    await sleep(retryDelayMs * (attempt + 1));
  }

  for (let attempt = 0; ; attempt += 1) {
    const body = await requestXml("GetStatement", token, refCode, fetchImpl);
    if (body.includes("<FlexQueryResponse")) return Buffer.from(body, "utf8");

    const code = extractTag(body, "ErrorCode");
    // Explicit errors (especially 1025) take precedence over status text.
    const pending = code
      ? RETRYABLE_ERROR_CODES.has(code)
      : extractTag(body, "Status") === "StatementGenerating" ||
        /statement generation in progress/i.test(extractTag(body, "ErrorMessage") ?? body);
    if (!pending) throw serviceError("GetStatement", code);
    if (attempt >= maxPolls) {
      throw new FlexApiError("Flex GetStatement 等待报表超时，请稍后再试", code);
    }
    await sleep(pollIntervalMs);
  }
}
