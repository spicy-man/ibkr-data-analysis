import { SaxesParser } from "saxes";
import crypto from "node:crypto";
import fs from "node:fs";
import type {
  ActionEvidence,
  AssetCategory,
  CashTransactionRecord,
  ParsedFlexReport,
  ParsedWarning,
  SectionState,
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

class ReportConflict extends FlexParseError {}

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
    text = `${text.slice(0, 4)}-${text.slice(4, 6)}-${text.slice(6, 8)}`;
  }
  if (/^\d{4}-\d{2}-\d{2}$/.test(text) && Number.isFinite(Date.parse(text)) && new Date(text).toISOString().startsWith(text)) {
    return text;
  }
  throw new FlexParseError(`Invalid date for attribute '${fieldName}'`);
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
  } catch {
    throw new FlexParseError(`Invalid decimal for attribute '${fieldName}'`);
  }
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
  sections: Set<string>;
  attrs: Attributes;
  positions: Attributes[];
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
  const stack: string[] = [];
  const rows = new Map([["OpenPositions", "OpenPosition"], ["Trades", "Trade"], ["CashTransactions", "CashTransaction"]]);
  const checkText = (text: string) => {
    if (rows.has(stack.at(-1) ?? "") && text.trim()) invalid();
  };
  parser.on("text", checkText);
  parser.on("cdata", checkText);
  const invalid = () => { throw new FlexParseError("无效的 Flex XML 报表"); };
  parser.on("error", invalid);
  parser.on("doctype", invalid);
  parser.on("opentag", ({ name, attributes }) => {
    const parent = stack.at(-1) ?? "";
    stack.push(name);
    if (rows.has(parent) && rows.get(parent) !== name) invalid();
    if (depth++ === 0) {
      if (name !== "FlexQueryResponse") invalid();
      rootAttrs = attributes;
    }
    if (name === "FlexStatement") {
      if (current) invalid();
      current = { sections: new Set(), attrs: attributes, positions: [], trades: [], cash: [], actions: [] };
      statements.push(current);
    }
    const id = attributes.accountId?.trim();
    if (id !== undefined || name === "FlexStatement") {
      if (!id || (allowed && !allowed.includes(id)) || (current && current.attrs.accountId?.trim() !== id)) {
        throw new FlexParseError("报表账户不在当前账本范围内或与所属分户不符，已拒绝整份报表");
      }
    }
    if (current && (name === "OpenPositions" || name === "Trades" || name === "CashTransactions")) {
      if (parent !== "FlexStatement" || current.sections.has(name)) invalid();
      current.sections.add(name);
    }
    if (name === "CorporateAction") {
      if (!current) return invalid();
      current.actions.push(attributes);
    }
    if (name === "OpenPosition" || name === "Trade" || name === "CashTransaction") {
      if (!current) return invalid();
      if (rows.get(parent) !== name) return invalid();
      if (name === "OpenPosition") current.positions.push(attributes);
      else if (name === "Trade") current.trades.push(attributes);
      else current.cash.push(attributes);
    }
  });
  parser.on("closetag", ({ name }) => {
    stack.pop();
    depth--;
    if (name === "FlexStatement") current = undefined;
  });
  parser.write(xml).close();
  return { rootAttrs, statements };
}

function optionalNumber(raw?: string) {
  try { return parseNumericString(raw, "evidence"); } catch { return null; }
}

function actionEvidence(a: Attributes, accountId: string): ActionEvidence {
  let date = null;
  try { date = parseIsoDate(a.reportDate ?? a.dateTime, "reportDate"); } catch { /* retain for review */ }
  const id = a.transactionID?.trim() ?? "";
  const conid = a.conid?.trim() ?? "";
  const quantity = optionalNumber(a.quantity);
  const invalidAmount = [a.amount,a.oldCost,a.newCost,a.proceeds,a.realizedPnl,a.fifoPnlRealized]
    .some(value => value?.trim() && optionalNumber(value) === null);
  const issue = invalidAmount ? "行动金额无效" : a.currency !== "USD" ? "币种缺失或非 USD，隔离" :
    a.assetCategory === "OPT" ? (a.underlyingConid ? "调整期权，复核交割物与乘数" : "缺少 underlyingConid") :
    a.assetCategory !== "STK" ? "资产类别缺失或不支持" :
    !date || !id || !conid || quantity === null ? "缺少日期、交易 ID、合约或数量" : null;
  return { accountId, date, id, conid, quantity, issue, kind: a.type?.trim() ?? "",
    description: a.actionDescription ?? a.description ?? "", newConid: a.newConid?.trim() ?? "",
    amount: optionalNumber(a.amount), ratio: a.ratio ?? "", oldCost: optionalNumber(a.oldCost), newCost: optionalNumber(a.newCost),
    proceeds: optionalNumber(a.proceeds), realized: optionalNumber(a.realizedPnl ?? a.fifoPnlRealized) };
}

export function parseFlexXml(xmlInput: string | Buffer, allowed?: readonly string[], mode: "import" | "replay" = "import"): ParsedFlexReport {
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
  const trades: TradeRecord[] = [];
  const actions: ActionEvidence[] = [];
  const missingMultipliers: ParsedFlexReport["missingMultipliers"][number][] = [];
  const legs: ParsedFlexReport["legs"][number][] = [];
  const cashTransactions: CashTransactionRecord[] = [];
  const warnings: ParsedWarning[] = [];
  const sections: SectionState[] = [];
  const seen = new Map<string, string>();
  let duplicates = 0;
  function addUnique<T>(target: T[], key: string, row: T) {
    const value = JSON.stringify(row);
    if (seen.has(key)) {
      duplicates++;
      if (seen.get(key) !== value) throw new ReportConflict("同一报表存在冲突记录，请核对后重新导入");
      return;
    }
    seen.set(key, value);
    target.push(row);
  }

  for (const statement of statements) {
    if (mode === "import" && !statement.sections.size) {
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

    for (const a of statement.actions) actions.push(actionEvidence(a, accountId));
    const stmtFrom = parseIsoDate(stmtAttrs.fromDate, "fromDate", false);
    const stmtTo = parseIsoDate(stmtAttrs.toDate, "toDate", false);
    if (stmtFrom) fromDates.push(stmtFrom);
    if (stmtTo) toDates.push(stmtTo);

    if (stmtFrom && stmtTo && stmtFrom > stmtTo) throw new FlexParseError("报表日期区间无效");
    const start = [positions.length, trades.length, cashTransactions.length] as const;
    const warningStart = warnings.length;
    const statementIndex = sections.length / 3;
    const damaged = new Set<string>();
    function isolate(error: unknown, attrs: Attributes, section: string) {
      if (!(error instanceof FlexParseError) || error instanceof ReportConflict) throw error;
      damaged.add(section);
      const category = attrs.assetCategory?.trim().toUpperCase();
      const affectedConid = category === "STK" ? attrs.conid?.trim() :
        category === "OPT" ? attrs.underlyingConid?.trim() :
        section === "CashTransactions" && !category && attrs.conid &&
          (!attrs.underlyingConid || attrs.conid === attrs.underlyingConid) ? attrs.conid.trim() : undefined;
      warnings.push({ accountId, section, affectedConid, statementIndex, reason: error.message, symbol: attrs.symbol || null,
        currency: attrs.currency || null, rawId: (section === "Trades" ? attrs.tradeID : section === "CashTransactions" ? attrs.transactionID : attrs.conid)?.trim() || null });
    }
    duplicates = 0;
    for (const attrs of statement.positions) {
      try {
        const level = (attrs.levelOfDetail ?? "").trim().toUpperCase();
        if (level && level !== "SUMMARY") continue;

        const rowAccount = (attrs.accountId ?? "").trim() || accountId;
        const symbol = (attrs.symbol ?? "").trim();
        const currency = (attrs.currency ?? "").trim().toUpperCase();
        const conid = (attrs.conid ?? "").trim();

        if (!currency) throw new FlexParseError("缺少 currency");
        if (currency !== REQUIRED_CURRENCY) {
          warnings.push({
            statementIndex,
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
        if (!rawCategory) throw new FlexParseError("缺少 assetCategory");
        if (!SUPPORTED_ASSET_CATEGORIES.has(rawCategory)) {
          warnings.push({
            statementIndex,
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

        if (stmtTo && snapshotDate > stmtTo) throw new FlexParseError("reportDate 晚于 toDate");
        if (category === "OPT" && !attrs.multiplier?.trim())
          missingMultipliers.push({ accountId, date: snapshotDate, conid });
        const defaultMult = category === "OPT" ? "100" : "1";
        const strikeRaw = (attrs.strike ?? "").trim();
        addUnique(positions, JSON.stringify(["position", accountId, snapshotDate, conid]), {
          snapshotDate,
          accountId: rowAccount,
          assetCategory: category,
          conid,
          underlyingConid,
          symbol,
          underlyingSymbol,
          quantity: parseNumericString(attrs.position, "position"),
          costBasisMoney: parseNumericString(attrs.costBasisMoney, "costBasisMoney"),
          costBasisPrice: parseNumericString(attrs.costBasisPrice, "costBasisPrice", "0"),
          markPrice: parseNumericString(attrs.markPrice, "markPrice", "0"),
          marketValue: attrs.positionValue?.trim() ? parseNumericString(attrs.positionValue, "positionValue") : null,
          fifoPnlUnrealized: parseNumericString(attrs.fifoPnlUnrealized, "fifoPnlUnrealized", "0"),
          currency,
          putCall: (attrs.putCall ?? "").trim().toUpperCase() || null,
          strike: strikeRaw ? parseNumericString(strikeRaw, "strike") : null,
          expiry: parseIsoDate(attrs.expiry, "expiry", false),
          multiplier: parseNumericString(attrs.multiplier, "multiplier", defaultMult),
        });
      } catch (error) { isolate(error, attrs, "OpenPositions"); }
    }

    const duplicatePositions = duplicates;
    duplicates = 0;
    for (const attrs of statement.trades) {
      try {
        const level = (attrs.levelOfDetail ?? "").trim().toUpperCase();
        if (!ALLOWED_TRADE_LEVELS.has(level)) continue;

        const rowAccount = (attrs.accountId ?? "").trim() || accountId;
        const symbol = (attrs.symbol ?? "").trim();
        const currency = (attrs.currency ?? "").trim().toUpperCase();
        const rawTradeId = (attrs.tradeID ?? "").trim();

        if (!currency) throw new FlexParseError("缺少 currency");
        if (currency !== REQUIRED_CURRENCY) {
          warnings.push({
            statementIndex,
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
        if (!rawCategory) throw new FlexParseError("缺少 assetCategory");
        if (!SUPPORTED_ASSET_CATEGORIES.has(rawCategory)) {
          warnings.push({
            statementIndex,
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
        const fifoPnlRealized = parseNumericString(attrs.fifoPnlRealized, "fifoPnlRealized", openClose === "O" ? "0" : undefined);
        const notes = (attrs.notes ?? "").trim();
        const transactionType = (attrs.transactionType ?? "").trim();

        if (!rawTradeId) throw new FlexParseError("缺少 tradeID，待核");
        const tradeId = rawTradeId;
        if (category === "OPT") legs.push({ accountId, tradeId, multiplier: optionalNumber(attrs.multiplier),
          strike: optionalNumber(attrs.strike), putCall: attrs.putCall?.trim().toUpperCase() ?? "",
          pricePresent: !!attrs.tradePrice?.trim(), proceedsPresent: !!attrs.proceeds?.trim() });
        addUnique(trades, JSON.stringify(["trades", accountId, tradeId]), {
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
      } catch (error) { isolate(error, attrs, "Trades"); }
    }

    const duplicateTrades = duplicates;
    duplicates = 0;
    for (const attrs of statement.cash) {
      try {
        const level = (attrs.levelOfDetail ?? "").trim().toUpperCase();
        if (!ALLOWED_CASH_LEVELS.has(level)) continue;

        const rowAccount = (attrs.accountId ?? "").trim() || accountId;
        const symbol = (attrs.symbol ?? "").trim();
        const currency = (attrs.currency ?? "").trim().toUpperCase();
        const rawTxId = (attrs.transactionID ?? "").trim();

        if (!currency) throw new FlexParseError("缺少 currency");
        if (currency !== REQUIRED_CURRENCY) {
          warnings.push({
            statementIndex,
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
        const category = attrs.assetCategory?.trim().toUpperCase();
        const underlying = attrs.underlyingConid?.trim();
        const accountFlow = ["Deposits/Withdrawals", "Broker Interest Received", "Broker Interest Paid"].includes(txType)
          || (txType === "Other Fees" && !conid && !underlying);
        if (!accountFlow && category && !SUPPORTED_ASSET_CATEGORIES.has(category))
          throw new FlexParseError("不支持的现金资产类别 assetCategory");
        if (!accountFlow && !category && underlying && conid && underlying !== conid)
          throw new FlexParseError("现金合约归属不明");
        const underlyingConid = accountFlow ? null : category === "STK" ? conid : underlying || conid;
        if (!txType) throw new FlexParseError("缺少现金 type");
        if (["Dividends", "Payment In Lieu Of Dividends", "Withholding Tax"].includes(txType) && !underlyingConid)
          throw new FlexParseError("缺少现金归属 conid");
        if (!accountFlow && category === "OPT" && !underlying)
          throw new FlexParseError("缺少期权 underlyingConid");
        if (!accountFlow && category === "STK" && !conid) throw new FlexParseError("缺少股票 conid");
        const amount = parseNumericString(attrs.amount, "amount");
        const description = (attrs.description ?? "").trim();

        if (!rawTxId) throw new FlexParseError("缺少 transactionID，待核");
        const transactionId = rawTxId;
        addUnique(cashTransactions, JSON.stringify(["cashTransactions", accountId, transactionId]), {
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
      } catch (error) { isolate(error, attrs, "CashTransactions"); }
    }
    const counts = [positions.length, trades.length, cashTransactions.length];
    const inputs = [statement.positions, statement.trades, statement.cash];
    const dates = new Set(positions.slice(start[0]).map(p => p.snapshotDate));
    const date = dates.size ? [...dates][0]! : stmtTo;
    for (const [index, section] of (["OpenPositions", "Trades", "CashTransactions"] as const).entries()) {
      const accepted = counts[index]! - start[index]!;
      const issues = warnings.slice(warningStart).filter(w => w.section === section);
      const present = statement.sections.has(section);
      const invalid = damaged.has(section) ||
        (inputs[index]!.length > 0 && !accepted) ||
        (section === "OpenPositions" && (!date || dates.size > 1));
      const status = !present ? "missing" : invalid ? "invalid" : accepted ? "complete" : "empty";
      const snapshotDate = section === "OpenPositions" && (status === "complete" || status === "empty") ? date : null;
      if (status === "invalid" && !issues.length) {
        warnings.push({ accountId, section, statementIndex, reason: "区段缺少有效明细或日期不明确", symbol: null, currency: null, rawId: null });
      }
      if (snapshotDate && sections.some(s => s.accountId === accountId && s.snapshotDate === snapshotDate))
        throw new FlexParseError("同一分户同日存在多份持仓区段");
      sections.push({ accountId, from: stmtFrom, to: stmtTo, section, status, accepted,
        duplicates: [duplicatePositions, duplicateTrades, duplicates][index], isolated: issues.length, snapshotDate });
      if (section === "OpenPositions" && !snapshotDate) positions.length = start[0]!;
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
    missingMultipliers, actions, legs, sections,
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
