import type { ActivitySnapshot } from "../db/analysisRepository.ts";
import type {
  ImportIntegrity,
  CashTransactionRecord,
  MergedPositionRow,
  PortfolioSummary,
  CalculationStatus,
  PositionSnapshot,
  TradeRecord,
} from "../../../shared/src/types.ts";
import {
  absDecimal,
  divDecimal,
  formatDecimal,
  parseDecimal,
  ZERO,
  type ScaledDecimal,
} from "../money.ts";

export const DIVIDEND_CASH_TYPES = new Set(["Dividends", "Payment In Lieu Of Dividends"]);
export const WITHHOLDING_TAX_TYPES = new Set(["Withholding Tax"]);
export const OTHER_FEE_TYPES = new Set(["Other Fees"]);
export const INTEREST_TYPES = new Set(["Broker Interest Received", "Broker Interest Paid"]);
export const DEPOSIT_WITHDRAWAL_TYPES = new Set(["Deposits/Withdrawals"]);

interface Components {
  symbol: string;
  accountId: string;
  quantity: bigint;
  book: bigint;
  market: bigint | null;
  unrealized: bigint;
  mark: string | null;
  stock: bigint;
  option: bigint;
  dividends: bigint;
  tax: bigint;
  fees: bigint;
  commissions: bigint;
  options: PositionSnapshot[];
  trades: number;
  cash: number;
}

function sum<T>(items: readonly T[], value: (item: T) => bigint) {
  return items.reduce((total, item) => total + value(item), ZERO);
}

function combine(uid: string, parts: Components[], integrity?: ImportIntegrity): MergedPositionRow {
  const net = sum(parts, p => p.quantity);
  const gross = sum(parts, p => absDecimal(p.quantity));
  const options = parts.flatMap(p => p.options).sort((a,b) =>
    [a.expiry,a.putCall,a.strike,a.accountId].join("|").localeCompare([b.expiry,b.putCall,b.strike,b.accountId].join("|")));
  const direction = gross > absDecimal(net) ? "MIXED" : net > ZERO ? "LONG" :
    net < ZERO ? "SHORT" : options.length ? "OPTIONS" : "FLAT";
  const book = sum(parts, p => p.book);
  const stock = sum(parts, p => p.stock);
  const option = sum(parts, p => p.option);
  const dividends = sum(parts, p => p.dividends);
  const tax = sum(parts, p => p.tax);
  const fees = sum(parts, p => p.fees);
  const offset = stock + option + dividends + tax + fees;
  const reasons = [...(integrity?.mergeIssues ?? [])];
  let status: CalculationStatus = reasons.length ? "incomplete" : "ready";
  // A gap without a contract ID could hide an event even in a currently flat account.
  for (const a of integrity?.coverage ?? []) {
    const specific = a.symbolIssues.filter(i => i.conid === uid);
    if (!a.issues.length && !specific.length) continue;
    if (status !== "review") status = a.status;
    for (const reason of [...a.issues, ...specific.map(i => i.reason)]) reasons.push(a.accountId + " · " + reason);
  }
  if (direction === "SHORT") reasons.push("空头暂不提供回补保本价");
  if (direction === "MIXED") reasons.push("分户多空对冲，不能按净仓推演");
  const long = direction === "LONG";
  const valid = status === "ready" && long;
  return {
    underlyingConid: uid, underlyingSymbol: parts.find(p => p.mark !== null)?.symbol ?? parts[0]!.symbol,
    accounts: parts.map(p => p.accountId), direction, status, reasons,
    openQty: formatDecimal(net), grossQty: formatDecimal(gross),
    bookCostTotal: formatDecimal(book), bookUnitCost: long ? formatDecimal(divDecimal(book, net)) : null,
    markPrice: parts.find(p => p.mark !== null)?.mark ?? null,
    marketValue: parts.some(p => p.market === null) ? null : formatDecimal(sum(parts, p => p.market!)),
    unrealizedPnl: formatDecimal(sum(parts, p => p.unrealized)),
    stockRealizedPnl: formatDecimal(stock), optionRealizedPnl: formatDecimal(option),
    dividends: formatDecimal(dividends), withholdingTax: formatDecimal(tax), stockOtherFees: formatDecimal(fees),
    totalCommissions: formatDecimal(sum(parts, p => p.commissions)), netDilutionOffset: formatDecimal(offset),
    dilutedTotalCost: valid ? formatDecimal(book - offset) : null,
    dilutedUnitCost: valid ? formatDecimal(divDecimal(book - offset, net)) : null,
    openOptions: options, tradeCount: parts.reduce((n,p) => n + p.trades, 0), cashEventCount: parts.reduce((n,p) => n + p.cash, 0),
  };
}

export function computePortfolioCostBasis(
  positions: readonly PositionSnapshot[], trades: readonly TradeRecord[],
  cashTransactions: readonly CashTransactionRecord[], cutoffDate: string | null = null,
  integrity?: ImportIntegrity,
): PortfolioSummary {
  const ids = [...new Set([...(integrity?.coverage.map(a => a.accountId) ?? []),
    ...positions.map(p => p.accountId), ...trades.map(t => t.accountId), ...cashTransactions.map(c => c.accountId)])].sort();
  const version = integrity?.version ?? "";
  const groups = ids.map(accountId => {
    const rows = new Map<string, Components>();
    function get(uid: string, symbol: string): Components {
      if (!rows.has(uid)) rows.set(uid, {
        accountId, symbol, quantity: ZERO, book: ZERO, market: ZERO, unrealized: ZERO, mark: null,
        stock: ZERO, option: ZERO, dividends: ZERO, tax: ZERO, fees: ZERO, commissions: ZERO, options: [], trades: 0, cash: 0,
      });
      return rows.get(uid)!;
    }
    const own = integrity?.coverage.find(a => a.accountId === accountId);
    const date = own ? own.asOfDate : positions.filter(p => p.accountId === accountId).map(p => p.snapshotDate).sort().at(-1) ?? null;
    const inRange = (day: string) => (!cutoffDate || day >= cutoffDate) && (!date || day <= date);
    let fees = ZERO, interest = ZERO, deposits = ZERO;
    for (const p of positions) {
      if (p.accountId !== accountId || p.snapshotDate !== date || p.currency !== "USD") continue;
      if (p.assetCategory === "OPT") get(p.underlyingConid, p.underlyingSymbol).options.push(p);
      if (p.assetCategory !== "STK") continue;
      const row = get(p.conid, p.symbol);
      row.symbol = p.symbol;
      row.quantity += parseDecimal(p.quantity);
      row.book += parseDecimal(p.costBasisMoney);
      if (p.marketValue === null) row.market = null;
      else if (row.market !== null) row.market += parseDecimal(p.marketValue);
      row.unrealized += parseDecimal(p.fifoPnlUnrealized);
      row.mark = p.markPrice;
    }
    for (const t of trades) {
      if (t.accountId !== accountId || !inRange(t.tradeDate) || t.currency !== "USD") continue;
      if (t.assetCategory !== "STK" && t.assetCategory !== "OPT") continue;
      const row = t.assetCategory === "STK" ? get(t.conid, t.symbol) : get(t.underlyingConid, t.underlyingSymbol);
      row.trades++;
      row.commissions += parseDecimal(t.ibCommission);
      row[t.assetCategory === "STK" ? "stock" : "option"] += parseDecimal(t.fifoPnlRealized);
    }
    for (const c of cashTransactions) {
      if (c.accountId !== accountId || !inRange(c.reportDate) || c.currency !== "USD") continue;
      const amount = parseDecimal(c.amount);
      if (INTEREST_TYPES.has(c.txType)) interest += amount;
      else if (DEPOSIT_WITHDRAWAL_TYPES.has(c.txType)) deposits += amount;
      else if (!c.underlyingConid) {
        if (OTHER_FEE_TYPES.has(c.txType)) fees += amount;
      } else {
        const field = DIVIDEND_CASH_TYPES.has(c.txType) ? "dividends" :
          WITHHOLDING_TAX_TYPES.has(c.txType) ? "tax" : OTHER_FEE_TYPES.has(c.txType) ? "fees" : null;
        if (!field) continue;
        const row = get(c.underlyingConid, c.symbol);
        row[field] += amount;
        row.cash++;
      }
    }
    return { accountId, date, own, rows, fees, interest, deposits };
  });

  function summarize(selected: typeof groups, proof?: ImportIntegrity): PortfolioSummary {
    const date = selected[0]?.date ?? null;
    const aligned = !proof?.unavailable && selected.every(g => g.date === date);
    const status = proof?.status ?? (aligned && date ? "ready" : "incomplete");
    const parts = new Map<string, Components[]>();
    if (aligned) for (const g of selected) for (const [uid, row] of g.rows) {
      if (!parts.has(uid)) parts.set(uid, []);
      parts.get(uid)!.push(row);
    }
    const rows = [...parts].map(([uid, items]) => combine(uid, items, proof));
    const sortBy = (field: "marketValue" | "netDilutionOffset") => (a: MergedPositionRow, b: MergedPositionRow) => {
      const diff = absDecimal(parseDecimal(b[field] ?? "0")) - absDecimal(parseDecimal(a[field] ?? "0"));
      return diff > ZERO ? 1 : diff < ZERO ? -1 : a.underlyingConid.localeCompare(b.underlyingConid);
    };
    const open = rows.filter(r => r.grossQty !== "0").sort(sortBy("marketValue"));
    const closed = rows.filter(r => r.grossQty === "0" && (r.openOptions.length || r.tradeCount || r.cashEventCount))
      .sort(sortBy("netDilutionOffset"));
    const total = (value: (p: Components) => bigint) => aligned ? formatDecimal(sum([...parts.values()].flat(), value)) : null;
    return {
      cutoffDate, asOfDate: aligned ? date : null, version, status, integrity: proof, accounts: [],
      openPositions: open, closedOrOptionOnly: closed,
      totalBookCost: total(p => p.book), totalMarketValue: rows.some(r => r.marketValue === null) ? null : total(p => p.market!),
      totalUnrealizedPnl: total(p => p.unrealized),
      totalStockRealizedPnl: total(p => p.stock), totalOptionRealizedPnl: total(p => p.option),
      totalDividends: total(p => p.dividends), totalWithholdingTax: total(p => p.tax), totalStockOtherFees: total(p => p.fees),
      totalDilutedCost: aligned && status === "ready" && open.every(r => r.dilutedTotalCost !== null)
        ? formatDecimal(sum(open, r => parseDecimal(r.dilutedTotalCost!))) : null,
      accountLevelFees: aligned ? formatDecimal(sum(selected, g => g.fees)) : null,
      accountLevelInterest: aligned ? formatDecimal(sum(selected, g => g.interest)) : null,
      accountLevelDeposits: aligned ? formatDecimal(sum(selected, g => g.deposits)) : null,
    };
  }
  return { ...summarize(groups, integrity), accounts: groups.map(g => {
    const own = g.own;
    const proof = own && integrity ? {
      ...integrity, mergeIssues: [], coverage: [own], unavailable: !g.date || !!integrity.legacy, commonDate: g.date, status: own.status,
      snapshotDates: g.date ? { [g.accountId]: g.date } : {},
      issues: [...own.issues, ...own.symbolIssues.map(i => i.conid + " · " + i.reason)],
    } : undefined;
    return { accountId: g.accountId, ...summarize([g], proof) };
  }) };
}

export function summarizeActivity(data: ActivitySnapshot, cutoff: string | null): PortfolioSummary {
  const result = computePortfolioCostBasis(data.positions, data.trades, data.cash, cutoff, data.integrity);
  return data.common ? { ...result, common: summarizeActivity(data.common, cutoff) } : result;
}
