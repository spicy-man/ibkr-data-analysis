import type {
  RecoveryDashboard, Reconciliation, ImportIntegrity, CashTransactionRecord, ImportPreview, ImportRecord, ImportSourceType,
  ImportSummary, PositionSnapshot, TradeRecord,
} from "../../../shared/src/types.ts";

type Result<T> = T | Promise<T>;

export interface ActivitySnapshot {
  readonly common?: ActivitySnapshot;
  readonly integrity?: ImportIntegrity;
  readonly positions: PositionSnapshot[];
  readonly trades: TradeRecord[];
  readonly cash: CashTransactionRecord[];
}

// One instance per authorized ledger. Adapters must read a consistent snapshot,
// isolate settings and deduplication, and commit each import atomically.
export interface AnalysisRepository {
  previewRecovery?(defaultCutoff: string | null, override?: string | null): Result<RecoveryDashboard>;
  reconcile?(defaultCutoff: string | null, confirm?: string): Result<Reconciliation>;
  readActivity(sinceDate?: string, includePositions?: boolean): Result<ActivitySnapshot>;
  deleteImport?(importId: number, sha256: string): Result<boolean>;
  listImports(): Result<ImportRecord[]>;
  previewFlexXml(input: string | Uint8Array, defaultCutoff?: string | null): Result<ImportPreview>;
  importFlexXml(
    input: string | Uint8Array,
    source: ImportSourceType,
    options?: { readonly overwrite?: boolean; readonly revision?: string },
  ): Result<ImportSummary>;
  getSetting(key: string): Result<string | null>;
  setSetting(key: string, value: string): Result<void>;
}
