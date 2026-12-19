import crypto from "node:crypto";
import fs from "node:fs";
import type {
  AssetCategory,
  CashTransactionRecord,
  ParsedFlexReport,
  ParsedWarning,
  PositionSnapshot,
  TradeRecord,
} from "../../../shared/src/types.ts";
import { formatDecimal, parseDecimal } from "../money.ts";

const REQUIRED_CURRENCY = "USD";
const SUPPORTED_ASSET_CATEGORIES = new Set<string>(["STK", "OPT"]);
const ALLOWED_TRADE_LEVELS = new Set<string>(["", "EXECUTION"]);
const ALLOWED_CASH_LEVELS = new Set<string>(["", "DETAIL"]);

const ATTR_RE = /([A-Za-z_][A-Za-z0-9_:-]*)\s*=\s*"([^"]*)"/g;
const XML_ENTITY_MAP: Readonly<Record<string, string>> = {
  "&amp;": "&",
  "&lt;": "<",
  "&gt;": ">",
  "&quot;": '"',
  "&apos;": "'",
};

export class FlexParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FlexParseError";
  }
}

function decodeXmlEntities(text: string): string {
  return text.replace(/&(amp|lt|gt|quot|apos);/g, (entity) => XML_ENTITY_MAP[entity] ?? entity);
}

function parseAttributes(attrString: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  for (const match of attrString.matchAll(ATTR_RE)) {
    const key = match[1];
    const val = match[2];
    if (key !== undefined && val !== undefined) {
      attrs[key] = decodeXmlEntities(val);
    }
  }
  return attrs;
}

function parseIsoDate(
  raw: string | undefined,
  fieldName: string,
  required = true,
): string | null {
  let text = (raw ?? "").trim();
  if (!text) {
    if (required) {
      throw new FlexParseError(`Missing required date attribute '${fieldName}'`);
    }
    return null;
  }
  if (text.includes(";")) {
    text = text.split(";", 1)[0]?.trim() ?? "";
  }
  if (text.includes(" ")) {
    text = text.split(" ", 1)[0]?.trim() ?? "";
  }
  if (/^\d{8}$/.test(text)) {
    return `${text.slice(0, 4)}-${text.slice(4, 6)}-${text.slice(6, 8)}`;
  }
  if (/^\d{4}-\d{2}-\d{2}$/.test(text)) {
    return text;
  }
  throw new FlexParseError(`Invalid date '${raw}' for attribute '${fieldName}'`);
}

function parseNumericString(
  raw: string | undefined,
  fieldName: string,
  defaultValue?: string,
): string {
  const text = (raw ?? "").trim();
  if (!text) {
    if (defaultValue !== undefined) {
      return defaultValue;
    }
    throw new FlexParseError(`Missing required numeric attribute '${fieldName}'`);
  }
  try {
    return formatDecimal(parseDecimal(text));
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new FlexParseError(`Invalid decimal '${raw}' for attribute '${fieldName}': ${detail}`);
  }
}

function deterministicId(prefix: string, parts: readonly string[]): string {
  const digest = crypto.createHash("sha256").update(parts.join("|"), "utf8").digest("hex");
  return `${prefix}_${digest.slice(0, 24)}`;
}

function resolveUnderlying(
  assetCategory: AssetCategory,
  conid: string,
  symbol: string,
  underlyingConidRaw: string,
  underlyingSymbolRaw: string,
): { underlyingConid: string; underlyingSymbol: string } {
  if (assetCategory === "STK") {
    return { underlyingConid: conid, underlyingSymbol: symbol };
  }
  if (!underlyingConidRaw) {
    throw new FlexParseError(
      `Option '${symbol}' (conid=${conid}) is missing required 'underlyingConid'`,
    );
  }
  return {
    underlyingConid: underlyingConidRaw,
    underlyingSymbol: underlyingSymbolRaw || (symbol.split(/\s+/)[0] ?? symbol),
  };
}

function extractElements(xml: string, tagName: string): Record<string, string>[] {
  const re = new RegExp(`<${tagName}\\b([^>]*?)\\/?>`, "g");
  const rows: Record<string, string>[] = [];
  for (const match of xml.matchAll(re)) {
    rows.push(parseAttributes(match[1] ?? ""));
  }
  return rows;
}

export function parseFlexXml(xmlInput: string | Buffer): ParsedFlexReport {
  const buffer = typeof xmlInput === "string" ? Buffer.from(xmlInput, "utf8") : xmlInput;
  if (buffer.length === 0) {
    throw new FlexParseError("Empty XML payload");
  }
  const xml = buffer.toString("utf8");
  if (!xml.trim()) {
    throw new FlexParseError("Empty XML payload");
  }

  const sha256 = crypto.createHash("sha256").update(buffer).digest("hex");

  const rootMatch = /<FlexQueryResponse\b([^>]*)>/.exec(xml);
  if (!rootMatch || !xml.includes("</FlexQueryResponse>")) {
    throw new FlexParseError("Expected valid <FlexQueryResponse>...</FlexQueryResponse> root");
  }
  const rootAttrs = parseAttributes(rootMatch[1] ?? "");
  const queryName = (rootAttrs.queryName ?? "").trim();
  const generatedAt = (rootAttrs.whenGenerated ?? "").trim();

  const stmtRe = /<FlexStatement\b([^>]*)>([\s\S]*?)<\/FlexStatement>/g;
  const statements = [...xml.matchAll(stmtRe)];
  if (statements.length === 0) {
    throw new FlexParseError("No <FlexStatement> nodes found in FlexQueryResponse");
  }

  const accountIds: string[] = [];
  const accountIdSet = new Set<string>();
  const fromDates: string[] = [];
  const toDates: string[] = [];
  const positions: PositionSnapshot[] = [];
  const trades: TradeRecord[] = [];
  const cashTransactions: CashTransactionRecord[] = [];
  const warnings: ParsedWarning[] = [];

  for (const stmtMatch of statements) {
    const stmtAttrs = parseAttributes(stmtMatch[1] ?? "");
    const stmtBody = stmtMatch[2] ?? "";
    const accountId = (stmtAttrs.accountId ?? "").trim();
    if (!accountId) {
      throw new FlexParseError("<FlexStatement> is missing required 'accountId'");
    }
    if (!accountIdSet.has(accountId)) {
      accountIdSet.add(accountId);
      accountIds.push(accountId);
    }

    const stmtFrom = parseIsoDate(stmtAttrs.fromDate, "fromDate", false);
    const stmtTo = parseIsoDate(stmtAttrs.toDate, "toDate", false);
    if (stmtFrom) fromDates.push(stmtFrom);
    if (stmtTo) toDates.push(stmtTo);

    for (const attrs of extractElements(stmtBody, "OpenPosition")) {
      const level = (attrs.levelOfDetail ?? "").trim().toUpperCase();
      if (level && level !== "SUMMARY") continue;

      const rowAccount = (attrs.accountId ?? "").trim() || accountId;
      const symbol = (attrs.symbol ?? "").trim();
      const currency = (attrs.currency ?? "").trim().toUpperCase();
      const conid = (attrs.conid ?? "").trim();

      if (currency !== REQUIRED_CURRENCY) {
        warnings.push({
          accountId: rowAccount,
          section: "OpenPositions",
          reason: `Skipped non-USD position (currency=${currency || "EMPTY"})`,
          symbol: symbol || null,
          currency: currency || null,
          rawId: conid || null,
        });
        continue;
      }

      const rawCategory = (attrs.assetCategory ?? "").trim().toUpperCase();
      if (!SUPPORTED_ASSET_CATEGORIES.has(rawCategory)) {
        warnings.push({
          accountId: rowAccount,
          section: "OpenPositions",
          reason: `Skipped unsupported assetCategory=${rawCategory || "EMPTY"}`,
          symbol: symbol || null,
          currency,
          rawId: conid || null,
        });
        continue;
      }

      if (!conid) {
        throw new FlexParseError(`OpenPosition for '${symbol}' is missing required 'conid'`);
      }

      const snapshotDate = parseIsoDate(attrs.reportDate, "reportDate", false) ?? stmtTo;
      if (!snapshotDate) {
        throw new FlexParseError(
          `OpenPosition for '${symbol}' is missing both 'reportDate' and statement 'toDate'`,
        );
      }

      const category = rawCategory as AssetCategory;
      const { underlyingConid, underlyingSymbol } = resolveUnderlying(
        category,
        conid,
        symbol,
        (attrs.underlyingConid ?? "").trim(),
        (attrs.underlyingSymbol ?? "").trim(),
      );

      const defaultMult = category === "OPT" ? "100" : "1";
      const strikeRaw = (attrs.strike ?? "").trim();
      positions.push({
        snapshotDate,
        accountId: rowAccount,
        assetCategory: category,
        conid,
        underlyingConid,
        symbol,
        underlyingSymbol,
        quantity: parseNumericString(attrs.position, "position"),
        costBasisMoney: parseNumericString(attrs.costBasisMoney, "costBasisMoney", "0"),
        costBasisPrice: parseNumericString(attrs.costBasisPrice, "costBasisPrice", "0"),
        markPrice: parseNumericString(attrs.markPrice, "markPrice", "0"),
        marketValue: parseNumericString(attrs.positionValue, "positionValue", "0"),
        fifoPnlUnrealized: parseNumericString(attrs.fifoPnlUnrealized, "fifoPnlUnrealized", "0"),
        currency,
        putCall: (attrs.putCall ?? "").trim().toUpperCase() || null,
        strike: strikeRaw ? parseNumericString(strikeRaw, "strike") : null,
        expiry: parseIsoDate(attrs.expiry, "expiry", false),
        multiplier: parseNumericString(attrs.multiplier, "multiplier", defaultMult),
      });
    }

    for (const attrs of extractElements(stmtBody, "Trade")) {
      const level = (attrs.levelOfDetail ?? "").trim().toUpperCase();
      if (!ALLOWED_TRADE_LEVELS.has(level)) continue;

      const rowAccount = (attrs.accountId ?? "").trim() || accountId;
      const symbol = (attrs.symbol ?? "").trim();
      const currency = (attrs.currency ?? "").trim().toUpperCase();
      const rawTradeId = (attrs.tradeID ?? "").trim();

      if (currency !== REQUIRED_CURRENCY) {
        warnings.push({
          accountId: rowAccount,
          section: "Trades",
          reason: `Skipped non-USD trade (currency=${currency || "EMPTY"})`,
          symbol: symbol || null,
          currency: currency || null,
          rawId: rawTradeId || null,
        });
        continue;
      }

      const rawCategory = (attrs.assetCategory ?? "").trim().toUpperCase();
      if (!SUPPORTED_ASSET_CATEGORIES.has(rawCategory)) {
        warnings.push({
          accountId: rowAccount,
          section: "Trades",
          reason: `Skipped unsupported assetCategory=${rawCategory || "EMPTY"}`,
          symbol: symbol || null,
          currency,
          rawId: rawTradeId || null,
        });
        continue;
      }

      const conid = (attrs.conid ?? "").trim();
      if (!conid) {
        throw new FlexParseError(`Trade for '${symbol}' is missing required 'conid'`);
      }

      const category = rawCategory as AssetCategory;
      const { underlyingConid, underlyingSymbol } = resolveUnderlying(
        category,
        conid,
        symbol,
        (attrs.underlyingConid ?? "").trim(),
        (attrs.underlyingSymbol ?? "").trim(),
      );

      const tradeDate = parseIsoDate(attrs.tradeDate, "tradeDate", true);
      if (!tradeDate) throw new FlexParseError("Missing required tradeDate");

      const settleDate = parseIsoDate(
        attrs.settleDateTarget ?? attrs.settleDate,
        "settleDate",
        false,
      );
      const buySell = (attrs.buySell ?? "").trim().toUpperCase();
      const openClose = (attrs.openCloseIndicator ?? "").trim().toUpperCase();
      const quantity = parseNumericString(attrs.quantity, "quantity");
      const tradePrice = parseNumericString(attrs.tradePrice, "tradePrice", "0");
      const proceeds = parseNumericString(attrs.proceeds, "proceeds", "0");
      const ibCommission = parseNumericString(attrs.ibCommission, "ibCommission", "0");
      const fifoPnlRealized = parseNumericString(attrs.fifoPnlRealized, "fifoPnlRealized", "0");
      const notes = (attrs.notes ?? "").trim();
      const transactionType = (attrs.transactionType ?? "").trim();

      const tradeId =
        rawTradeId ||
        deterministicId("trd", [
          rowAccount,
          tradeDate,
          conid,
          buySell,
          quantity,
          tradePrice,
          ibCommission,
          fifoPnlRealized,
          notes,
        ]);

      trades.push({
        tradeId,
        accountId: rowAccount,
        tradeDate,
        settleDate,
        assetCategory: category,
        conid,
        underlyingConid,
        symbol,
        underlyingSymbol,
        buySell,
        openClose,
        quantity,
        tradePrice,
        proceeds,
        ibCommission,
        fifoPnlRealized,
        notes,
        transactionType,
        currency,
      });
    }

    for (const attrs of extractElements(stmtBody, "CashTransaction")) {
      const level = (attrs.levelOfDetail ?? "").trim().toUpperCase();
      if (!ALLOWED_CASH_LEVELS.has(level)) continue;

      const rowAccount = (attrs.accountId ?? "").trim() || accountId;
      const symbol = (attrs.symbol ?? "").trim();
      const currency = (attrs.currency ?? "").trim().toUpperCase();
      const rawTxId = (attrs.transactionID ?? "").trim();

      if (currency !== REQUIRED_CURRENCY) {
        warnings.push({
          accountId: rowAccount,
          section: "CashTransactions",
          reason: `Skipped non-USD cash transaction (currency=${currency || "EMPTY"})`,
          symbol: symbol || null,
          currency: currency || null,
          rawId: rawTxId || null,
        });
        continue;
      }

      const reportDate = parseIsoDate(attrs.reportDate ?? attrs.dateTime, "reportDate", true);
      if (!reportDate) throw new FlexParseError("Missing required reportDate");

      const txType = (attrs.type ?? "").trim();
      const conid = (attrs.conid ?? "").trim() || null;
      const underlyingConid = (attrs.underlyingConid ?? "").trim() || conid;
      const amount = parseNumericString(attrs.amount, "amount");
      const description = (attrs.description ?? "").trim();

      const transactionId =
        rawTxId ||
        deterministicId("cash", [
          rowAccount,
          reportDate,
          txType,
          conid ?? "",
          symbol,
          amount,
          description,
        ]);

      cashTransactions.push({
        transactionId,
        accountId: rowAccount,
        reportDate,
        txType,
        conid,
        underlyingConid,
        symbol,
        amount,
        currency,
        description,
      });
    }
  }

  fromDates.sort();
  toDates.sort();

  return {
    sha256,
    queryName,
    generatedAt,
    accountIds,
    statementFrom: fromDates[0] ?? null,
    statementTo: toDates[toDates.length - 1] ?? null,
    positions,
    trades,
    cashTransactions,
    warnings,
  };
}

export function parseFlexXmlFile(filePath: string): ParsedFlexReport {
  return parseFlexXml(fs.readFileSync(filePath));
}
