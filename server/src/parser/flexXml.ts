import { SaxesParser } from "saxes";
import crypto from "node:crypto";
import fs from "node:fs";
import type {
  AssetCategory,
  CashTransactionRecord,
  EquitySummarySnapshot,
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

export class FlexParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FlexParseError";
  }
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

type Attributes = Record<string, string>;
interface Statement {
  hasAnalysis: boolean;
  attrs: Attributes;
  positions: Attributes[];
  equitySummaries: Attributes[];
  trades: Attributes[];
  cash: Attributes[];
  actions: Attributes[];
}

// Validate the entire document before filtering by currency, level or asset type.
function readStatements(xml: string, allowed?: readonly string[]) {
  const parser = new SaxesParser();
  let rootAttrs: Attributes = {};
  const statements: Statement[] = [];
  let current: Statement | undefined;
  let depth = 0;
  const invalid = () => { throw new FlexParseError("无效的 Flex XML 报表"); };
  parser.on("error", invalid);
  parser.on("doctype", invalid);
  parser.on("opentag", ({ name, attributes }) => {
    if (depth++ === 0) {
      if (name !== "FlexQueryResponse") invalid();
      rootAttrs = attributes;
    }
    if (name === "FlexStatement") {
      if (current) invalid();
      current = { hasAnalysis: false, attrs: attributes, positions: [], equitySummaries: [], trades: [], cash: [], actions: [] };
      statements.push(current);
    }
    const id = attributes.accountId?.trim();
    if (allowed && (id !== undefined || name === "FlexStatement")) {
      if (!id || !allowed.includes(id) || (current && current.attrs.accountId?.trim() !== id)) {
        throw new FlexParseError("报表账户不在当前账本范围内或与所属分户不符，已拒绝整份报表");
      }
    }
    if (current && (name === "OpenPositions" || name === "Trades" || name === "CashTransactions")) {
      current.hasAnalysis = true;
    }
    if (name === "CorporateAction" && current) current.actions.push(attributes);
    if (name === "EquitySummaryByReportDateInBase") {
      if (!current) return invalid();
      current.equitySummaries.push(attributes);
    }
    if (name === "OpenPosition" || name === "Trade" || name === "CashTransaction") {
      if (!current) return invalid();
      current.hasAnalysis = true;
      if (name === "OpenPosition") current.positions.push(attributes);
      else if (name === "Trade") current.trades.push(attributes);
      else current.cash.push(attributes);
    }
  });
  parser.on("closetag", ({ name }) => {
    depth--;
    if (name === "FlexStatement") current = undefined;
  });
  parser.write(xml).close();
  return { rootAttrs, statements };
}

export function parseFlexXml(
  xmlInput: string | Buffer,
  allowed?: readonly string[],
  mode: "import" | "replay" | "equity" = "import",
): ParsedFlexReport {
  const buffer = typeof xmlInput === "string" ? Buffer.from(xmlInput, "utf8") : xmlInput;
  if (buffer.length === 0) {
    throw new FlexParseError("Empty XML payload");
  }
  const xml = buffer.toString("utf8");
  if (!xml.trim()) {
    throw new FlexParseError("Empty XML payload");
  }

  const sha256 = crypto.createHash("sha256").update(buffer).digest("hex");

  const { rootAttrs, statements } = readStatements(xml, allowed);
  const queryName = (rootAttrs.queryName ?? "").trim();
  const generatedAt = (rootAttrs.whenGenerated ?? "").trim();

  if (statements.length === 0) {
    throw new FlexParseError("No <FlexStatement> nodes found in FlexQueryResponse");
  }

  const accountIds: string[] = [];
  const accountIdSet = new Set<string>();
  const fromDates: string[] = [];
  const toDates: string[] = [];
  const positions: PositionSnapshot[] = [];
  const equitySummaries: EquitySummarySnapshot[] = [];
  const trades: TradeRecord[] = [];
  const cashTransactions: CashTransactionRecord[] = [];
  const warnings: ParsedWarning[] = [];

  for (const statement of statements) {
    if (mode === "import" && !statement.hasAnalysis) {
      throw new FlexParseError("分户报表缺少持仓、交易或现金区段，请选择持仓分析查询");
    }
    const stmtAttrs = statement.attrs;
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

    // 公司行动（拆股、并购、退市等）会改变数量或成本基础，本工具不改公式，只提示人工复核。
    const seenActions = new Set<string>();
    for (const attrs of statement.actions) {
      const level = (attrs.levelOfDetail ?? "").trim().toUpperCase();
      if (level && level !== "SUMMARY") continue;
      const type = (attrs.type ?? "").trim().slice(0, 16) || "未知类型";
      const date = (attrs.reportDate ?? "").trim().slice(0, 16) || "未知日期";
      const txId = (attrs.transactionID ?? "").trim();
      if (txId) {
        if (seenActions.has(txId)) continue;
        seenActions.add(txId);
      }
      warnings.push({
        accountId: (attrs.accountId ?? "").trim() || accountId,
        section: "CorporateActions",
        reason: `公司行动 ${type}（${date}），请人工复核数量与摊薄成本`,
        symbol: (attrs.symbol ?? "").trim() || null,
        currency: (attrs.currency ?? "").trim().toUpperCase() || null,
        rawId: (attrs.transactionID ?? "").trim() || (attrs.conid ?? "").trim() || null,
      });
    }

    for (const attrs of statement.positions) {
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
      const percentOfNavRaw = (attrs.percentOfNAV ?? "").trim();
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
        percentOfNAV: percentOfNavRaw ? parseNumericString(percentOfNavRaw, "percentOfNAV") : null,
      });
    }

    for (const attrs of statement.equitySummaries) {
      const level = (attrs.levelOfDetail ?? "").trim().toUpperCase();
      if (level && level !== "SUMMARY") continue;
      if ((attrs.model ?? "").trim()) continue;

      const rowAccount = (attrs.accountId ?? "").trim() || accountId;
      const currency = (attrs.currency ?? "").trim().toUpperCase();
      if (currency !== REQUIRED_CURRENCY) {
        warnings.push({
          accountId: rowAccount,
          section: "EquitySummaryInBase",
          reason: `Skipped non-USD equity summary (currency=${currency || "EMPTY"})`,
          symbol: null,
          currency: currency || null,
          rawId: (attrs.reportDate ?? "").trim() || null,
        });
        continue;
      }

      const totalRaw = (attrs.total ?? "").trim();
      if (!totalRaw) continue;

      const reportDate = parseIsoDate(attrs.reportDate, "reportDate", false) ?? stmtTo;
      if (!reportDate) {
        throw new FlexParseError(
          "EquitySummaryByReportDateInBase is missing both 'reportDate' and statement 'toDate'",
        );
      }

      equitySummaries.push({
        reportDate,
        accountId: rowAccount,
        currency,
        total: parseNumericString(totalRaw, "total"),
      });
    }

    for (const attrs of statement.trades) {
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

    for (const attrs of statement.cash) {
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

  for (const accountId of allowed ?? []) {
    if (!accountIdSet.has(accountId)) {
      warnings.push({ accountId, section: "FlexStatement", reason: "本次报表缺少预期子账户，数据不完整",
        symbol: null, currency: null, rawId: null });
    }
  }

  return {
    sha256,
    queryName,
    generatedAt,
    accountIds,
    statementFrom: fromDates[0] ?? null,
    statementTo: toDates[toDates.length - 1] ?? null,
    positions,
    equitySummaries,
    trades,
    cashTransactions,
    warnings,
  };
}

export function parseFlexEquityXml(
  xmlInput: string | Buffer,
  allowed?: readonly string[],
): ParsedFlexReport {
  const report = parseFlexXml(xmlInput, allowed, "equity");
  if (report.equitySummaries.length === 0) {
    throw new FlexParseError("报表中未找到 USD 净清算记录（EquitySummaryByReportDateInBase）");
  }
  return report;
}

export function parseFlexXmlFile(filePath: string): ParsedFlexReport {
  return parseFlexXml(fs.readFileSync(filePath));
}
