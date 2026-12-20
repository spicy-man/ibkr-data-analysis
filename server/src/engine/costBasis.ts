import type {
  CashTransactionRecord,
  EquitySummarySnapshot,
  MergedPositionRow,
  PortfolioSummary,
  PositionDirection,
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
import { computeZeroCost, toZeroCostTarget } from "./zeroCost.ts";

export const DIVIDEND_CASH_TYPES = new Set(["Dividends", "Payment In Lieu Of Dividends"]);
export const WITHHOLDING_TAX_TYPES = new Set(["Withholding Tax"]);
export const OTHER_FEE_TYPES = new Set(["Other Fees"]);
export const INTEREST_TYPES = new Set(["Broker Interest Received", "Broker Interest Paid"]);
export const DEPOSIT_WITHDRAWAL_TYPES = new Set(["Deposits/Withdrawals"]);

function classifyDirection(openQty: ScaledDecimal): PositionDirection {
  if (openQty > ZERO) return "LONG";
  if (openQty < ZERO) return "SHORT";
  return "FLAT";
}

function addToMap(map: Map<string, ScaledDecimal>, key: string, delta: ScaledDecimal): void {
  map.set(key, (map.get(key) ?? ZERO) + delta);
}

function computeTotalNav(
  positions: readonly PositionSnapshot[],
  equitySummaries: readonly EquitySummarySnapshot[],
): ScaledDecimal | null {
  const positionAccounts = new Set<string>();
  for (const pos of positions) {
    positionAccounts.add(pos.accountId);
  }

  const latestEqByAccount = new Map<string, EquitySummarySnapshot>();
  for (const eq of equitySummaries) {
    const existing = latestEqByAccount.get(eq.accountId);
    if (!existing || eq.reportDate >= existing.reportDate) {
      latestEqByAccount.set(eq.accountId, eq);
    }
  }

  const accountIds = new Set<string>([...positionAccounts, ...latestEqByAccount.keys()]);
  if (accountIds.size === 0) return null;

  let totalNav = ZERO;
  for (const accountId of accountIds) {
    const eqEntry = latestEqByAccount.get(accountId);
    if (!eqEntry) return null;
    totalNav += parseDecimal(eqEntry.total);
  }

  return totalNav > ZERO ? totalNav : null;
}

export function computePortfolioCostBasis(
  positions: readonly PositionSnapshot[],
  trades: readonly TradeRecord[],
  cashTransactions: readonly CashTransactionRecord[],
  cutoffDate: string | null = null,
  equitySummaries: readonly EquitySummarySnapshot[] = [],
): PortfolioSummary {
  const totalNav = computeTotalNav(positions, equitySummaries);
  const stockPositions = new Map<string, PositionSnapshot[]>();
  const optionPositions = new Map<string, PositionSnapshot[]>();
  const symbolByUid = new Map<string, string>();
  const accountsByUid = new Map<string, Set<string>>();
  let asOfDate: string | null = null;

  const ensureAccounts = (uid: string, accountId: string): void => {
    let set = accountsByUid.get(uid);
    if (!set) {
      set = new Set<string>();
      accountsByUid.set(uid, set);
    }
    set.add(accountId);
  };

  for (const pos of positions) {
    if (!asOfDate || pos.snapshotDate > asOfDate) asOfDate = pos.snapshotDate;
    const uid = pos.underlyingConid;
    symbolByUid.set(uid, pos.underlyingSymbol);
    ensureAccounts(uid, pos.accountId);
    const target = pos.assetCategory === "STK" ? stockPositions : optionPositions;
    const list = target.get(uid);
    if (list) list.push(pos);
    else target.set(uid, [pos]);
  }

  const stockRealized = new Map<string, ScaledDecimal>();
  const optionRealized = new Map<string, ScaledDecimal>();
  const commissions = new Map<string, ScaledDecimal>();
  const tradeCounts = new Map<string, number>();

  for (const trd of trades) {
    if (cutoffDate && trd.tradeDate < cutoffDate) continue;
    const uid = trd.underlyingConid;
    if (!symbolByUid.has(uid)) symbolByUid.set(uid, trd.underlyingSymbol);
    ensureAccounts(uid, trd.accountId);
    tradeCounts.set(uid, (tradeCounts.get(uid) ?? 0) + 1);
    addToMap(commissions, uid, parseDecimal(trd.ibCommission));
    const realized = parseDecimal(trd.fifoPnlRealized);
    if (trd.assetCategory === "STK") addToMap(stockRealized, uid, realized);
    else addToMap(optionRealized, uid, realized);
  }

  const dividends = new Map<string, ScaledDecimal>();
  const withholdingTax = new Map<string, ScaledDecimal>();
  const stockOtherFees = new Map<string, ScaledDecimal>();
  const cashCounts = new Map<string, number>();

  let accountLevelFees = ZERO;
  let accountLevelInterest = ZERO;
  let accountLevelDeposits = ZERO;

  for (const tx of cashTransactions) {
    if (cutoffDate && tx.reportDate < cutoffDate) continue;
    const amount = parseDecimal(tx.amount);

    if (INTEREST_TYPES.has(tx.txType)) {
      accountLevelInterest += amount;
      continue;
    }
    if (DEPOSIT_WITHDRAWAL_TYPES.has(tx.txType)) {
      accountLevelDeposits += amount;
      continue;
    }

    const txUid = tx.underlyingConid;
    if (!txUid) {
      if (OTHER_FEE_TYPES.has(tx.txType)) accountLevelFees += amount;
      continue;
    }

    if (DIVIDEND_CASH_TYPES.has(tx.txType)) {
      if (!symbolByUid.has(txUid)) symbolByUid.set(txUid, tx.symbol);
      ensureAccounts(txUid, tx.accountId);
      addToMap(dividends, txUid, amount);
      cashCounts.set(txUid, (cashCounts.get(txUid) ?? 0) + 1);
    } else if (WITHHOLDING_TAX_TYPES.has(tx.txType)) {
      if (!symbolByUid.has(txUid)) symbolByUid.set(txUid, tx.symbol);
      ensureAccounts(txUid, tx.accountId);
      addToMap(withholdingTax, txUid, amount);
      cashCounts.set(txUid, (cashCounts.get(txUid) ?? 0) + 1);
    } else if (OTHER_FEE_TYPES.has(tx.txType)) {
      if (!symbolByUid.has(txUid)) symbolByUid.set(txUid, tx.symbol);
      ensureAccounts(txUid, tx.accountId);
      addToMap(stockOtherFees, txUid, amount);
      cashCounts.set(txUid, (cashCounts.get(txUid) ?? 0) + 1);
    }
  }

  const allUids = new Set<string>([
    ...stockPositions.keys(),
    ...optionPositions.keys(),
    ...tradeCounts.keys(),
    ...cashCounts.keys(),
  ]);

  interface InternalRow {
    readonly row: MergedPositionRow;
    readonly absMarketValue: ScaledDecimal;
    readonly absOffset: ScaledDecimal;
    readonly bookCost: ScaledDecimal;
    readonly marketValue: ScaledDecimal;
    readonly unrealized: ScaledDecimal;
    readonly stockRealized: ScaledDecimal;
    readonly optionRealized: ScaledDecimal;
    readonly dividends: ScaledDecimal;
    readonly withholding: ScaledDecimal;
    readonly stockFees: ScaledDecimal;
    readonly dilutedTotal: ScaledDecimal;
  }

  const openItems: InternalRow[] = [];
  const closedItems: InternalRow[] = [];

  for (const uid of allUids) {
    const stkList = stockPositions.get(uid) ?? [];
    const optList = [...(optionPositions.get(uid) ?? [])].sort((a, b) =>
      `${a.expiry ?? ""}|${a.putCall ?? ""}|${a.strike ?? ""}|${a.accountId}`.localeCompare(
        `${b.expiry ?? ""}|${b.putCall ?? ""}|${b.strike ?? ""}|${b.accountId}`,
      ),
    );

    let openQty = ZERO;
    let bookCostTotal = ZERO;
    let marketValue = ZERO;
    let unrealizedPnl = ZERO;
    let latestMarkPrice: string | null = null;
    let latestStkDate = "";

    for (const p of stkList) {
      openQty += parseDecimal(p.quantity);
      bookCostTotal += parseDecimal(p.costBasisMoney);
      marketValue += parseDecimal(p.marketValue);
      unrealizedPnl += parseDecimal(p.fifoPnlUnrealized);
      if (!latestStkDate || p.snapshotDate >= latestStkDate) {
        latestStkDate = p.snapshotDate;
        latestMarkPrice = p.markPrice;
      }
    }

    const absQty = absDecimal(openQty);
    const stkRealized = stockRealized.get(uid) ?? ZERO;
    const optRealized = optionRealized.get(uid) ?? ZERO;
    const divTotal = dividends.get(uid) ?? ZERO;
    const taxTotal = withholdingTax.get(uid) ?? ZERO;
    const feeTotal = stockOtherFees.get(uid) ?? ZERO;
    const commTotal = commissions.get(uid) ?? ZERO;

    const netDilutionOffset = stkRealized + optRealized + divTotal + taxTotal + feeTotal;
    const dilutedTotalCost = bookCostTotal - netDilutionOffset;
    const zeroCostTarget = toZeroCostTarget(
      computeZeroCost({
        quantity: openQty,
        dilutedTotalCost,
        price: latestMarkPrice !== null && latestMarkPrice !== "" ? parseDecimal(latestMarkPrice) : null,
        unit: "centi",
      }),
    );

    const row: MergedPositionRow = {
      underlyingConid: uid,
      underlyingSymbol: symbolByUid.get(uid) ?? uid,
      accounts: [...(accountsByUid.get(uid) ?? [])].sort(),
      openQty: formatDecimal(openQty),
      direction: classifyDirection(openQty),
      bookCostTotal: formatDecimal(bookCostTotal),
      bookUnitCost: absQty > ZERO ? formatDecimal(divDecimal(bookCostTotal, absQty)) : null,
      markPrice: latestMarkPrice,
      marketValue: formatDecimal(marketValue),
      navWeightPercent:
        absQty > ZERO && totalNav !== null
          ? formatDecimal(divDecimal(marketValue * 100n, totalNav))
          : null,
      unrealizedPnl: formatDecimal(unrealizedPnl),
      stockRealizedPnl: formatDecimal(stkRealized),
      optionRealizedPnl: formatDecimal(optRealized),
      dividends: formatDecimal(divTotal),
      withholdingTax: formatDecimal(taxTotal),
      stockOtherFees: formatDecimal(feeTotal),
      totalCommissions: formatDecimal(commTotal),
      netDilutionOffset: formatDecimal(netDilutionOffset),
      dilutedTotalCost: formatDecimal(dilutedTotalCost),
      dilutedUnitCost: absQty > ZERO ? formatDecimal(divDecimal(dilutedTotalCost, absQty)) : null,
      zeroCostTarget,
      openOptions: optList,
      tradeCount: tradeCounts.get(uid) ?? 0,
      cashEventCount: cashCounts.get(uid) ?? 0,
    };

    const internal: InternalRow = {
      row,
      absMarketValue: absDecimal(marketValue),
      absOffset: absDecimal(netDilutionOffset),
      bookCost: bookCostTotal,
      marketValue,
      unrealized: unrealizedPnl,
      stockRealized: stkRealized,
      optionRealized: optRealized,
      dividends: divTotal,
      withholding: taxTotal,
      stockFees: feeTotal,
      dilutedTotal: dilutedTotalCost,
    };

    if (openQty !== ZERO) {
      openItems.push(internal);
    } else if (
      optList.length > 0 ||
      stkRealized !== ZERO ||
      optRealized !== ZERO ||
      divTotal !== ZERO ||
      taxTotal !== ZERO ||
      feeTotal !== ZERO
    ) {
      closedItems.push(internal);
    }
  }

  openItems.sort((a, b) =>
    a.absMarketValue !== b.absMarketValue
      ? a.absMarketValue > b.absMarketValue
        ? -1
        : 1
      : b.row.underlyingSymbol.localeCompare(a.row.underlyingSymbol),
  );
  closedItems.sort((a, b) => (a.absOffset > b.absOffset ? -1 : a.absOffset < b.absOffset ? 1 : 0));

  const allItems = [...openItems, ...closedItems];
  const totalMarketValue = openItems.reduce((acc, i) => acc + i.marketValue, ZERO);

  return {
    cutoffDate,
    asOfDate,
    openPositions: openItems.map((i) => i.row),
    closedOrOptionOnly: closedItems.map((i) => i.row),
    totalBookCost: formatDecimal(openItems.reduce((acc, i) => acc + i.bookCost, ZERO)),
    totalMarketValue: formatDecimal(totalMarketValue),
    totalNav: totalNav !== null ? formatDecimal(totalNav) : null,
    totalNavWeightPercent:
      totalNav !== null ? formatDecimal(divDecimal(totalMarketValue * 100n, totalNav)) : null,
    totalUnrealizedPnl: formatDecimal(openItems.reduce((acc, i) => acc + i.unrealized, ZERO)),
    totalStockRealizedPnl: formatDecimal(
      allItems.reduce((acc, i) => acc + i.stockRealized, ZERO),
    ),
    totalOptionRealizedPnl: formatDecimal(
      allItems.reduce((acc, i) => acc + i.optionRealized, ZERO),
    ),
    totalDividends: formatDecimal(allItems.reduce((acc, i) => acc + i.dividends, ZERO)),
    totalWithholdingTax: formatDecimal(allItems.reduce((acc, i) => acc + i.withholding, ZERO)),
    totalStockOtherFees: formatDecimal(allItems.reduce((acc, i) => acc + i.stockFees, ZERO)),
    totalDilutedCost: formatDecimal(openItems.reduce((acc, i) => acc + i.dilutedTotal, ZERO)),
    accountLevelFees: formatDecimal(accountLevelFees),
    accountLevelInterest: formatDecimal(accountLevelInterest),
    accountLevelDeposits: formatDecimal(accountLevelDeposits),
  };
}
