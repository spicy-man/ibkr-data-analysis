export type FlexPurpose = "analysis" | "nav";

export interface FlexStatus {
  readonly hasFlexCredentials: boolean;
  readonly hasNavCredentials: boolean;
  readonly flexCooldownUntil: string | null;
}

export interface LocalLedger {
  readonly ledgerId: string;
  readonly name: string;
  readonly accountIds: readonly string[];
}

export type AssetCategory = "STK" | "OPT";

export type ImportSourceType = "manual_file" | "flex_api";

export type PositionDirection = "LONG" | "SHORT" | "FLAT" | "MIXED" | "OPTIONS";

export interface ParsedWarning {
  readonly statementIndex?: number;
  readonly affectedConid?: string;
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
  readonly marketValue: string | null;
  readonly fifoPnlUnrealized: string;
  readonly currency: string;
  readonly putCall: string | null;
  readonly strike: string | null;
  readonly expiry: string | null;
  readonly multiplier: string;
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

export interface SectionState {
  readonly accountId: string;
  readonly from: string | null;
  readonly to: string | null;
  readonly section: "OpenPositions" | "Trades" | "CashTransactions";
  readonly status: "missing" | "invalid" | "empty" | "complete";
  readonly accepted: number;
  readonly duplicates?: number;
  readonly isolated: number;
  readonly snapshotDate: string | null;
}

export interface ParsedFlexReport {
  readonly missingMultipliers: readonly { accountId: string; date: string; conid: string }[];
  readonly actions: readonly ActionEvidence[];
  readonly legs: readonly {
    accountId: string; tradeId: string; multiplier: string | null; strike: string | null;
    putCall: string; pricePresent: boolean; proceedsPresent: boolean;
  }[];
  readonly sections: readonly SectionState[];
  readonly sha256: string;
  readonly queryName: string;
  readonly generatedAt: string;
  readonly accountIds: readonly string[];
  readonly statementFrom: string | null;
  readonly statementTo: string | null;
  readonly positions: readonly PositionSnapshot[];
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
  readonly actions?: readonly ActionEvidence[];
  readonly projected?: { keep: PortfolioSummary; overwrite?: PortfolioSummary };
  readonly sections: readonly SectionState[];
  readonly revision: string;
  readonly sameDayChanges: readonly string[];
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

export type CalculationStatus = "incomplete" | "review" | "ready" | "verified";

export interface AccountCoverage {
  readonly accountId: string;
  readonly asOfDate: string | null;
  readonly snapshotImportId: number | null;
  readonly earliestDate: string | null;
  readonly sections: readonly (SectionState & { importId: number; reasons: readonly string[] })[];
  readonly status: CalculationStatus;
  readonly issues: readonly string[];
  readonly symbolIssues: readonly { conid: string; reason: string }[];
}

export interface MergedPositionRow {
  readonly status: CalculationStatus;
  readonly reasons: readonly string[];
  readonly grossQty: string;
  readonly underlyingConid: string;
  readonly underlyingSymbol: string;
  readonly accounts: readonly string[];
  readonly openQty: string;
  readonly direction: PositionDirection;
  readonly bookCostTotal: string;
  readonly bookUnitCost: string | null;
  readonly markPrice: string | null;
  readonly marketValue: string | null;
  readonly unrealizedPnl: string;
  readonly stockRealizedPnl: string;
  readonly optionRealizedPnl: string;
  readonly dividends: string;
  readonly withholdingTax: string;
  readonly stockOtherFees: string;
  readonly totalCommissions: string;
  readonly netDilutionOffset: string;
  readonly dilutedTotalCost: string | null;
  readonly dilutedUnitCost: string | null;
  readonly openOptions: readonly PositionSnapshot[];
  readonly tradeCount: number;
  readonly cashEventCount: number;
}

export interface ImportIntegrity {
  readonly legacy?: boolean;
  readonly mergeIssues: readonly string[];
  readonly version: string;
  readonly status: CalculationStatus;
  readonly coverage: readonly AccountCoverage[];
  readonly commonDate: string | null;
  readonly unavailable: boolean;
  readonly snapshotDates: Readonly<Record<string, string>>;
  readonly issues: readonly string[];
}

export interface PortfolioSummary {
  readonly common?: PortfolioSummary;
  readonly accounts: readonly (PortfolioSummary & { accountId: string })[];
  readonly status: CalculationStatus;
  readonly version: string;
  readonly integrity?: ImportIntegrity;
  readonly cutoffDate: string | null;
  readonly asOfDate: string | null;
  readonly openPositions: readonly MergedPositionRow[];
  readonly closedOrOptionOnly: readonly MergedPositionRow[];
  readonly totalBookCost: string | null;
  readonly totalMarketValue: string | null;
  readonly totalUnrealizedPnl: string | null;
  readonly totalStockRealizedPnl: string | null;
  readonly totalOptionRealizedPnl: string | null;
  readonly totalDividends: string | null;
  readonly totalWithholdingTax: string | null;
  readonly totalStockOtherFees: string | null;
  readonly totalDilutedCost: string | null;
  readonly accountLevelFees: string | null;
  readonly accountLevelInterest: string | null;
  readonly accountLevelDeposits: string | null;
}

export interface DailyCalendarEntry {
  readonly excluded?: boolean;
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
  readonly excluded?: boolean;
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

/** One local read-only snapshot. Never mix its events with working database reads. */
export interface RecoveryDashboard extends PortfolioSummary {
  readonly recovery: {
    readonly calendar: readonly DailyCalendarEntry[];
    readonly ledgers: readonly { underlyingConid: string; events: readonly SymbolLedgerEvent[] }[];
  };
}

export interface SimulationRequest {
  readonly kind: "single" | "batches";
  readonly version: string;
  readonly underlyingConid: string;
}

export function canSimulate(row: MergedPositionRow) {
  return (row.status === "ready" || row.status === "verified") && row.direction === "LONG" &&
    row.dilutedUnitCost !== null && row.dilutedTotalCost !== null && row.openQty === row.grossQty;
}

export interface ActionEvidence {
  accountId: string;
  date: string | null;
  id: string;
  kind: string;
  description: string;
  conid: string;
  newConid: string;
  quantity: string | null;
  ratio: string;
  amount: string | null;
  oldCost: string | null;
  newCost: string | null;
  proceeds: string | null;
  realized: string | null;
  issue: string | null;
}

export interface ControlLine {
  accountId: string;
  date: string;
  importId: number | null;
  conid: string;
  event: string;
  field: string;
  source: string | null;
  system: string | null;
  difference: string | null;
}

export interface Reconciliation {
  version: string;
  fingerprint: string;
  verified: boolean;
  cutoff: string | null;
  lines: ControlLine[];
  issues: string[];
  actions: (ActionEvidence & { importId: number })[];
}
