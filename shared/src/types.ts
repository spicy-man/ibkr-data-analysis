export type FlexPurpose = "analysis" | "nav";

export interface FlexStatus {
  readonly hasFlexToken: boolean;
  readonly hasFlexCredentials: boolean;
  readonly hasNavCredentials: boolean;
  readonly flexCooldownUntil: string | null;
  readonly navCooldownUntil: string | null;
}

export interface EquitySyncSummary {
  readonly accountIds: readonly string[];
  readonly snapshotsUpserted: number;
  readonly latestReportDate: string | null;
  readonly warnings: readonly ParsedWarning[];
}

export interface LocalLedger {
  readonly ledgerId: string;
  readonly name: string;
  readonly accountIds: readonly string[];
}

export type AssetCategory = "STK" | "OPT";

export type ImportSourceType = "manual_file" | "flex_api";

export type PositionDirection = "LONG" | "SHORT" | "FLAT";

export type ZeroCostStatus =
  | "sell"
  | "buy"
  | "already_zero"
  | "unreachable"
  | "no_price"
  | "short_unsupported"
  | "flat";

export interface ZeroCostTarget {
  readonly status: ZeroCostStatus;
  readonly targetShares: string | null;
  readonly deltaShares: string | null;
  readonly resultingCost: string | null;
  readonly cashFlow: string | null;
  readonly priceUsed: string | null;
}

export interface ParsedWarning {
  readonly accountId: string;
  readonly section: string;
  readonly reason: string;
  readonly symbol: string | null;
  readonly currency: string | null;
  readonly rawId: string | null;
}

export interface PositionSnapshot {
  readonly snapshotDate: string;
  readonly accountId: string;
  readonly assetCategory: AssetCategory;
  readonly conid: string;
  readonly underlyingConid: string;
  readonly symbol: string;
  readonly underlyingSymbol: string;
  readonly quantity: string;
  readonly costBasisMoney: string;
  readonly costBasisPrice: string;
  readonly markPrice: string;
  readonly marketValue: string;
  readonly fifoPnlUnrealized: string;
  readonly currency: string;
  readonly putCall: string | null;
  readonly strike: string | null;
  readonly expiry: string | null;
  readonly multiplier: string;
  readonly percentOfNAV?: string | null;
}

export interface EquitySummarySnapshot {
  readonly reportDate: string;
  readonly accountId: string;
  readonly currency: string;
  readonly total: string;
}

export interface TradeRecord {
  readonly tradeId: string;
  readonly accountId: string;
  readonly tradeDate: string;
  readonly settleDate: string | null;
  readonly assetCategory: AssetCategory;
  readonly conid: string;
  readonly underlyingConid: string;
  readonly symbol: string;
  readonly underlyingSymbol: string;
  readonly buySell: string;
  readonly openClose: string;
  readonly quantity: string;
  readonly tradePrice: string;
  readonly proceeds: string;
  readonly ibCommission: string;
  readonly fifoPnlRealized: string;
  readonly notes: string;
  readonly transactionType: string;
  readonly currency: string;
}

export interface CashTransactionRecord {
  readonly transactionId: string;
  readonly accountId: string;
  readonly reportDate: string;
  readonly txType: string;
  readonly conid: string | null;
  readonly underlyingConid: string | null;
  readonly symbol: string;
  readonly amount: string;
  readonly currency: string;
  readonly description: string;
}

export interface ParsedFlexReport {
  readonly sha256: string;
  readonly queryName: string;
  readonly generatedAt: string;
  readonly accountIds: readonly string[];
  readonly statementFrom: string | null;
  readonly statementTo: string | null;
  readonly positions: readonly PositionSnapshot[];
  readonly equitySummaries: readonly EquitySummarySnapshot[];
  readonly trades: readonly TradeRecord[];
  readonly cashTransactions: readonly CashTransactionRecord[];
  readonly warnings: readonly ParsedWarning[];
}

export interface ImportSummary {
  readonly importId: number;
  readonly sha256: string;
  readonly alreadyImported: boolean;
  readonly accountIds: readonly string[];
  readonly positionsUpserted: number;
  readonly tradesInserted: number;
  readonly tradesSkipped: number;
  readonly cashTxInserted: number;
  readonly cashTxSkipped: number;
  readonly tradesUpdated: number;
  readonly cashTxUpdated: number;
  readonly warnings: readonly ParsedWarning[];
}

export interface ImportRecordCounts {
  readonly total: number;
  readonly new: number;
  readonly unchanged: number;
  readonly changed: number;
}

export interface ImportChangedRecord {
  readonly accountId: string;
  readonly kind: "trade" | "cash";
  readonly id: string;
  readonly date: string;
  readonly symbol: string;
  readonly fields: readonly { readonly field: string; readonly oldValue: string; readonly newValue: string }[];
}

export interface ImportCalendarDay {
  readonly date: string;
  readonly newTrades: number;
  readonly newCash: number;
  readonly changed: number;
}

export interface ImportPositionDiffItem {
  readonly accountId: string;
  readonly symbol: string;
  readonly assetCategory: string;
  readonly oldQuantity: string;
  readonly newQuantity: string;
}

export interface ImportPreview {
  readonly sha256: string;
  readonly alreadyImported: boolean;
  readonly statementFrom: string | null;
  readonly statementTo: string | null;
  readonly accountIds: readonly string[];
  readonly trades: ImportRecordCounts;
  readonly cashTransactions: ImportRecordCounts;
  readonly changedRecords: readonly ImportChangedRecord[];
  readonly calendar: readonly ImportCalendarDay[];
  readonly positions: {
    readonly snapshotDate: string | null;
    readonly previousSnapshotDate: string | null;
    readonly added: readonly ImportPositionDiffItem[];
    readonly removed: readonly ImportPositionDiffItem[];
    readonly changed: readonly ImportPositionDiffItem[];
  };
  readonly warnings: readonly ParsedWarning[];
}

export interface PendingImportPreview {
  readonly pendingId: string;
  readonly label: string;
  readonly preview: ImportPreview;
}

export interface ImportRecord {
  readonly importId: number;
  readonly sha256: string;
  readonly sourceType: ImportSourceType;
  readonly importedAt: string;
  readonly queryName: string;
  readonly statementFrom: string | null;
  readonly statementTo: string | null;
  readonly filePath: string | null;
  readonly accountIds: readonly string[];
}

export interface MergedPositionRow {
  readonly underlyingConid: string;
  readonly underlyingSymbol: string;
  readonly accounts: readonly string[];
  readonly openQty: string;
  readonly direction: PositionDirection;
  readonly bookCostTotal: string;
  readonly bookUnitCost: string | null;
  readonly markPrice: string | null;
  readonly marketValue: string;
  readonly navWeightPercent: string | null;
  readonly unrealizedPnl: string;
  readonly stockRealizedPnl: string;
  readonly optionRealizedPnl: string;
  readonly dividends: string;
  readonly withholdingTax: string;
  readonly stockOtherFees: string;
  readonly totalCommissions: string;
  readonly netDilutionOffset: string;
  readonly dilutedTotalCost: string;
  readonly dilutedUnitCost: string | null;
  readonly zeroCostTarget: ZeroCostTarget;
  readonly openOptions: readonly PositionSnapshot[];
  readonly tradeCount: number;
  readonly cashEventCount: number;
}

export interface PortfolioSummary {
  readonly cutoffDate: string | null;
  readonly asOfDate: string | null;
  readonly openPositions: readonly MergedPositionRow[];
  readonly closedOrOptionOnly: readonly MergedPositionRow[];
  readonly totalBookCost: string;
  readonly totalMarketValue: string;
  readonly totalNav: string | null;
  readonly totalNavWeightPercent: string | null;
  readonly totalUnrealizedPnl: string;
  readonly totalStockRealizedPnl: string;
  readonly totalOptionRealizedPnl: string;
  readonly totalDividends: string;
  readonly totalWithholdingTax: string;
  readonly totalStockOtherFees: string;
  readonly totalDilutedCost: string;
  readonly accountLevelFees: string;
  readonly accountLevelInterest: string;
  readonly accountLevelDeposits: string;
}

export interface DailyCalendarEntry {
  readonly eventDate: string;
  readonly tradeCount: number;
  readonly stockRealizedPnl: string;
  readonly optionRealizedPnl: string;
  readonly commissions: string;
  readonly dividends: string;
  readonly withholdingTax: string;
  readonly otherFees: string;
  readonly interest: string;
  readonly depositsWithdrawals: string;
  readonly symbols: readonly string[];
}

export interface SymbolLedgerEvent {
  readonly eventDate: string;
  readonly eventId: string;
  readonly accountId: string;
  readonly source: "TRADE" | "CASH";
  readonly category: string;
  readonly symbol: string;
  readonly description: string;
  readonly quantity: string | null;
  readonly price: string | null;
  readonly commission: string;
  readonly realizedPnlOrCash: string;
  readonly notes: string;
}
