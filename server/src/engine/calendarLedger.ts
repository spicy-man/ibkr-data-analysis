import type { ActivitySnapshot } from "../db/analysisRepository.ts";
import type {
  RecoveryDashboard,
  CashTransactionRecord,
  DailyCalendarEntry,
  SymbolLedgerEvent,
  TradeRecord,
} from "../../../shared/src/types.ts";
import { formatDecimal, parseDecimal, ZERO, type ScaledDecimal } from "../money.ts";
import {
  DEPOSIT_WITHDRAWAL_TYPES,
  DIVIDEND_CASH_TYPES,
  INTEREST_TYPES,
  OTHER_FEE_TYPES,
  WITHHOLDING_TAX_TYPES,
} from "./costBasis.ts";

interface DayBucket {
  tradeCount: number;
  stockRealizedPnl: ScaledDecimal;
  optionRealizedPnl: ScaledDecimal;
  commissions: ScaledDecimal;
  dividends: ScaledDecimal;
  withholdingTax: ScaledDecimal;
  otherFees: ScaledDecimal;
  interest: ScaledDecimal;
  depositsWithdrawals: ScaledDecimal;
  symbols: Set<string>;
}

function createDayBucket(): DayBucket {
  return {
    tradeCount: 0,
    stockRealizedPnl: ZERO,
    optionRealizedPnl: ZERO,
    commissions: ZERO,
    dividends: ZERO,
    withholdingTax: ZERO,
    otherFees: ZERO,
    interest: ZERO,
    depositsWithdrawals: ZERO,
    symbols: new Set<string>(),
  };
}

export function buildDailyCalendar(
  trades: readonly TradeRecord[],
  cashTransactions: readonly CashTransactionRecord[],
  cutoffDate: string | null = null,
): DailyCalendarEntry[] {
  const buckets = new Map<string, DayBucket>();
  const getBucket = (dateKey: string): DayBucket => {
    let bucket = buckets.get(dateKey);
    if (!bucket) {
      bucket = createDayBucket();
      buckets.set(dateKey, bucket);
    }
    return bucket;
  };

  for (const trd of trades) {
    if (cutoffDate && trd.tradeDate < cutoffDate) continue;
    const bucket = getBucket(trd.tradeDate);
    bucket.tradeCount += 1;
    bucket.commissions += parseDecimal(trd.ibCommission);
    const realized = parseDecimal(trd.fifoPnlRealized);
    if (trd.assetCategory === "STK") bucket.stockRealizedPnl += realized;
    else bucket.optionRealizedPnl += realized;
    bucket.symbols.add(trd.underlyingSymbol);
  }

  for (const tx of cashTransactions) {
    if (cutoffDate && tx.reportDate < cutoffDate) continue;
    const bucket = getBucket(tx.reportDate);
    const amount = parseDecimal(tx.amount);
    if (DIVIDEND_CASH_TYPES.has(tx.txType)) bucket.dividends += amount;
    else if (WITHHOLDING_TAX_TYPES.has(tx.txType)) bucket.withholdingTax += amount;
    else if (OTHER_FEE_TYPES.has(tx.txType)) bucket.otherFees += amount;
    else if (INTEREST_TYPES.has(tx.txType)) bucket.interest += amount;
    else if (DEPOSIT_WITHDRAWAL_TYPES.has(tx.txType)) bucket.depositsWithdrawals += amount;
    if (tx.symbol) bucket.symbols.add(tx.symbol);
  }

  return [...buckets.entries()]
    .sort((a, b) => b[0].localeCompare(a[0]))
    .map(([eventDate, bucket]) => ({
      eventDate,
      tradeCount: bucket.tradeCount,
      stockRealizedPnl: formatDecimal(bucket.stockRealizedPnl),
      optionRealizedPnl: formatDecimal(bucket.optionRealizedPnl),
      commissions: formatDecimal(bucket.commissions),
      dividends: formatDecimal(bucket.dividends),
      withholdingTax: formatDecimal(bucket.withholdingTax),
      otherFees: formatDecimal(bucket.otherFees),
      interest: formatDecimal(bucket.interest),
      depositsWithdrawals: formatDecimal(bucket.depositsWithdrawals),
      symbols: [...bucket.symbols].sort(),
    }));
}

export function buildSymbolLedger(
  underlyingConid: string,
  trades: readonly TradeRecord[],
  cashTransactions: readonly CashTransactionRecord[],
  cutoffDate: string | null = null,
): SymbolLedgerEvent[] {
  const events: SymbolLedgerEvent[] = [];

  for (const trd of trades) {
    if (trd.underlyingConid !== underlyingConid) continue;
    if (cutoffDate && trd.tradeDate < cutoffDate) continue;
    const action = `${trd.buySell} ${trd.openClose}`.trim();
    events.push({
      eventDate: trd.tradeDate,
      eventId: trd.tradeId,
      accountId: trd.accountId,
      source: "TRADE",
      category: trd.assetCategory,
      symbol: trd.symbol,
      description: `${action} (${trd.transactionType})`.trim(),
      quantity: trd.quantity,
      price: trd.tradePrice,
      commission: trd.ibCommission,
      realizedPnlOrCash: trd.fifoPnlRealized,
      notes: trd.notes,
    });
  }

  for (const tx of cashTransactions) {
    if (tx.underlyingConid !== underlyingConid) continue;
    if (
      !DIVIDEND_CASH_TYPES.has(tx.txType) &&
      !WITHHOLDING_TAX_TYPES.has(tx.txType) &&
      !OTHER_FEE_TYPES.has(tx.txType)
    ) {
      continue;
    }
    if (cutoffDate && tx.reportDate < cutoffDate) continue;
    events.push({
      eventDate: tx.reportDate,
      eventId: tx.transactionId,
      accountId: tx.accountId,
      source: "CASH",
      category: tx.txType,
      symbol: tx.symbol,
      description: tx.description,
      quantity: null,
      price: null,
      commission: "0",
      realizedPnlOrCash: tx.amount,
      notes: "",
    });
  }

  events.sort((a, b) =>
    a.eventDate !== b.eventDate
      ? b.eventDate.localeCompare(a.eventDate)
      : b.eventId.localeCompare(a.eventId),
  );
  return events;
}

export function calendarBySnapshot(data: ActivitySnapshot, cutoff: string | null) {
  const { trades, cash, integrity } = data;
  const included = (account: string, date: string) => date <= (integrity?.snapshotDates[account] ?? "");
  return {
    entries: buildDailyCalendar(trades.filter(t => included(t.accountId, t.tradeDate)),
      cash.filter(c => included(c.accountId, c.reportDate)), cutoff),
    excluded: buildDailyCalendar(trades.filter(t => !included(t.accountId, t.tradeDate)),
      cash.filter(c => !included(c.accountId, c.reportDate)), cutoff),
  };
}

// Materialize the drill-down before the temporary database is removed.
// Bucket once so opening a symbol never needs another replay or a live lookup.
export function recoveryDetails(data: ActivitySnapshot, cutoff: string | null): RecoveryDashboard["recovery"] {
  const { entries, excluded } = calendarBySnapshot(data, cutoff);
  function byContract<T extends { underlyingConid: string | null }>(rows: T[]) {
    const groups = new Map<string, T[]>();
    for (const row of rows) {
      const id = row.underlyingConid;
      if (!id) continue;
      if (!groups.has(id)) groups.set(id, []);
      groups.get(id)!.push(row);
    }
    return groups;
  }
  const trades = byContract(data.trades);
  const cash = byContract(data.cash);
  const ids = new Set([...trades.keys(), ...cash.keys()]);
  return {
    calendar: [...entries, ...excluded.map(day => ({ ...day, excluded: true }))]
      .sort((a,b) => b.eventDate.localeCompare(a.eventDate)),
    ledgers: [...ids].map(underlyingConid => ({
      underlyingConid,
      events: buildSymbolLedger(underlyingConid, trades.get(underlyingConid) ?? [], cash.get(underlyingConid) ?? [], cutoff)
        .map(event => event.eventDate <= (data.integrity?.snapshotDates[event.accountId] ?? "")
          ? event : { ...event, excluded: true }),
    })),
  };
}
