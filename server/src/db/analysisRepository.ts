import type {
  CashTransactionRecord, EquitySummarySnapshot, EquitySyncSummary, ImportPreview, ImportRecord,
  ImportSourceType, ImportSummary, PositionSnapshot, TradeRecord,
} from "../../../shared/src/types.ts";

type Result<T> = T | Promise<T>;

export interface ActivitySnapshot {
  readonly positions: PositionSnapshot[];
  readonly equitySummaries?: EquitySummarySnapshot[];
  readonly trades: TradeRecord[];
  readonly cash: CashTransactionRecord[];
}

// One instance per authorized ledger. Adapters must read a consistent snapshot,
// isolate settings and deduplication, and commit each import atomically.
export interface AnalysisRepository {
  readActivity(sinceDate?: string, includePositions?: boolean): Result<ActivitySnapshot>;
  deleteImport?(importId: number, sha256: string): Result<boolean>;
  listImports(): Result<ImportRecord[]>;
  previewFlexXml(input: string | Uint8Array): Result<ImportPreview>;
  importFlexXml(
    input: string | Uint8Array,
    source: ImportSourceType,
    options?: { readonly overwrite?: boolean },
  ): Result<ImportSummary>;
  importEquityXml?(input: string | Uint8Array): Result<EquitySyncSummary>;
  getSetting(key: string): Result<string | null>;
  setSetting(key: string, value: string): Result<void>;
}
