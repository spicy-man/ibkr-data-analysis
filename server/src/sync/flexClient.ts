/**
 * Read-only IBKR Flex Web Service client (SendRequest + GetStatement).
 * Never logs or exposes Flex Token or Query ID in error messages.
 */

const SEND_REQUEST_URL =
  "https://gdcdyn.interactivebrokers.com/Universal/servlet/FlexStatementService.SendRequest";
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
  /** GetStatement 轮询间隔（毫秒），默认沿用 retryDelayMs，否则 10 秒 */
  readonly pollIntervalMs?: number;
  /** GetStatement 最多轮询次数，默认 18 次（约 3 分钟） */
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

export async function fetchFlexStatement(options: FlexClientOptions): Promise<Buffer> {
  const token = options.token.trim();
  const queryId = options.queryId.trim();
  assertConfigured(token, queryId);

  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const maxRetries = options.maxRetries ?? 5;
  const retryDelayMs = options.retryDelayMs ?? 3000;
  const sleep = options.sleepImpl ?? defaultSleep;
  const pollIntervalMs = options.pollIntervalMs ?? options.retryDelayMs ?? 10_000;
  const maxPolls = options.maxPolls ?? 18;

  const sendUrl = new URL(SEND_REQUEST_URL);
  sendUrl.searchParams.set("t", token);
  sendUrl.searchParams.set("q", queryId);
  sendUrl.searchParams.set("v", "3");

  let reqXml = "";
  for (let attempt = 0; ; attempt += 1) {
    const reqResp = await fetchImpl(sendUrl.toString(), {
      method: "GET",
      headers: { "User-Agent": DEFAULT_USER_AGENT },
    });
    if (!reqResp.ok) {
      throw new FlexApiError(`Flex SendRequest failed with HTTP ${reqResp.status}`);
    }
    reqXml = await reqResp.text();
    if (extractTag(reqXml, "Status") === "Success") break;
    const code = extractTag(reqXml, "ErrorCode");
    const msg = extractTag(reqXml, "ErrorMessage") ?? "Unknown SendRequest error";
    if (code && RETRYABLE_ERROR_CODES.has(code) && attempt < maxRetries) {
      await sleep(retryDelayMs * (attempt + 1));
      continue;
    }
    throw new FlexApiError(`Flex SendRequest failed (${code ?? "no-code"}): ${msg}`, code);
  }

  const refCode = extractTag(reqXml, "ReferenceCode");
  const getBaseUrl = extractTag(reqXml, "Url");
  if (!refCode || !getBaseUrl) {
    throw new FlexApiError("Flex SendRequest response missing ReferenceCode or Url");
  }

  if (!getBaseUrl.startsWith("https://gdcdyn.interactivebrokers.com/")) {
    throw new FlexApiError("Refusing unexpected non-IBKR statement download URL");
  }

  for (let attempt = 0; attempt <= maxPolls; attempt += 1) {
    const getUrl = new URL(getBaseUrl);
    getUrl.searchParams.set("q", refCode);
    getUrl.searchParams.set("t", token);
    getUrl.searchParams.set("v", "3");

    const stmtResp = await fetchImpl(getUrl.toString(), {
      method: "GET",
      headers: { "User-Agent": DEFAULT_USER_AGENT },
    });
    if (!stmtResp.ok) {
      throw new FlexApiError(`Flex GetStatement failed with HTTP ${stmtResp.status}`);
    }

    const bodyText = await stmtResp.text();
    if (bodyText.includes("<FlexQueryResponse")) {
      return Buffer.from(bodyText, "utf8");
    }

    const status = extractTag(bodyText, "Status");
    const code = extractTag(bodyText, "ErrorCode");
    const msg = extractTag(bodyText, "ErrorMessage") ?? "Unexpected GetStatement response";
    if (status === "Fail" && code && RETRYABLE_ERROR_CODES.has(code) && attempt < maxPolls) {
      await sleep(pollIntervalMs);
      continue;
    }
    throw new FlexApiError(`Flex GetStatement failed (${code ?? "no-code"}): ${msg}`, code);
  }

  throw new FlexApiError("Flex GetStatement exhausted retry attempts");
}
