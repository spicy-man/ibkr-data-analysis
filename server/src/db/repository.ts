import type { ActivitySnapshot, AnalysisRepository } from "./analysisRepository.ts";
import { reconcile, type StoredEvidence } from "../engine/reconciliation.ts";
import { assessCoverage, type Evidence } from "../engine/coverage.ts";
import { recoveryDetails } from "../engine/calendarLedger.ts";
import { summarizeActivity } from "../engine/costBasis.ts";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type {
  AssetCategory,
  CashTransactionRecord,
  ImportCalendarDay,
  ImportChangedRecord,
  ImportPositionDiffItem,
  ImportPreview,
  ImportRecord,
  ImportRecordCounts,
  ImportSourceType,
  ImportSummary,
  ParsedFlexReport,
  PositionSnapshot,
  TradeRecord,
} from "../../../shared/src/types.ts";
import { FlexParseError, parseFlexXml } from "../parser/flexXml.ts";

const SCHEMA_SQL = `
PRAGMA foreign_keys = ON;
PRAGMA journal_mode = WAL;

CREATE TABLE IF NOT EXISTS raw_xml_imports (
  import_id INTEGER PRIMARY KEY AUTOINCREMENT,
  sha256 TEXT NOT NULL UNIQUE,
  source_type TEXT NOT NULL,
  imported_at TEXT NOT NULL,
  query_name TEXT NOT NULL,
  statement_from TEXT,
  statement_to TEXT,
  file_path TEXT,
  account_ids_json TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS report_state (
  import_id INTEGER PRIMARY KEY REFERENCES raw_xml_imports(import_id) ON DELETE CASCADE,
  sections TEXT NOT NULL,
  warnings TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS snapshot_dates (
  account_id TEXT NOT NULL,
  snapshot_date TEXT NOT NULL,
  import_id INTEGER NOT NULL REFERENCES raw_xml_imports(import_id),
  PRIMARY KEY (account_id, snapshot_date)
);

CREATE TABLE IF NOT EXISTS position_snapshots (
  snapshot_date TEXT NOT NULL,
  account_id TEXT NOT NULL,
  asset_category TEXT NOT NULL,
  conid TEXT NOT NULL,
  underlying_conid TEXT NOT NULL,
  symbol TEXT NOT NULL,
  underlying_symbol TEXT NOT NULL,
  quantity TEXT NOT NULL,
  cost_basis_money TEXT NOT NULL,
  cost_basis_price TEXT NOT NULL,
  mark_price TEXT NOT NULL,
  market_value TEXT NOT NULL,
  fifo_pnl_unrealized TEXT NOT NULL,
  put_call TEXT,
  strike TEXT,
  expiry TEXT,
  multiplier TEXT NOT NULL,
  currency TEXT NOT NULL,
  import_id INTEGER NOT NULL REFERENCES raw_xml_imports(import_id),
  PRIMARY KEY (snapshot_date, account_id, conid)
);

CREATE INDEX IF NOT EXISTS idx_positions_underlying
  ON position_snapshots (underlying_conid, snapshot_date);

CREATE TABLE IF NOT EXISTS trades (
  trade_id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  trade_date TEXT NOT NULL,
  settle_date TEXT,
  asset_category TEXT NOT NULL,
  conid TEXT NOT NULL,
  underlying_conid TEXT NOT NULL,
  symbol TEXT NOT NULL,
  underlying_symbol TEXT NOT NULL,
  buy_sell TEXT NOT NULL,
  open_close TEXT NOT NULL,
  quantity TEXT NOT NULL,
  trade_price TEXT NOT NULL,
  proceeds TEXT NOT NULL,
  ib_commission TEXT NOT NULL,
  fifo_pnl_realized TEXT NOT NULL,
  notes TEXT NOT NULL,
  transaction_type TEXT NOT NULL,
  currency TEXT NOT NULL,
  import_id INTEGER NOT NULL REFERENCES raw_xml_imports(import_id)
);

CREATE INDEX IF NOT EXISTS idx_trades_date_underlying
  ON trades (trade_date, underlying_conid);

CREATE TABLE IF NOT EXISTS cash_transactions (
  transaction_id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  report_date TEXT NOT NULL,
  tx_type TEXT NOT NULL,
  conid TEXT,
  underlying_conid TEXT,
  symbol TEXT NOT NULL,
  amount TEXT NOT NULL,
  currency TEXT NOT NULL,
  description TEXT NOT NULL,
  import_id INTEGER NOT NULL REFERENCES raw_xml_imports(import_id)
);

CREATE INDEX IF NOT EXISTS idx_cash_date_underlying
  ON cash_transactions (report_date, underlying_conid);

CREATE TABLE IF NOT EXISTS app_settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
`;

interface RawRow {
  [key: string]: string | number | null;
}

function tradeFields(t: TradeRecord) {
  return {
    account_id: t.accountId,
    trade_date: t.tradeDate,
    settle_date: t.settleDate,
    asset_category: t.assetCategory,
    conid: t.conid,
    underlying_conid: t.underlyingConid,
    symbol: t.symbol,
    underlying_symbol: t.underlyingSymbol,
    buy_sell: t.buySell,
    open_close: t.openClose,
    quantity: t.quantity,
    trade_price: t.tradePrice,
    proceeds: t.proceeds,
    ib_commission: t.ibCommission,
    fifo_pnl_realized: t.fifoPnlRealized,
    notes: t.notes,
    transaction_type: t.transactionType,
    currency: t.currency,
  };
}

function cashFields(tx: CashTransactionRecord) {
  return {
    account_id: tx.accountId,
    report_date: tx.reportDate,
    tx_type: tx.txType,
    conid: tx.conid,
    underlying_conid: tx.underlyingConid,
    symbol: tx.symbol,
    amount: tx.amount,
    currency: tx.currency,
    description: tx.description,
  };
}

function diffFields(
  row: RawRow,
  next: Readonly<Record<string, string | null>>,
): { field: string; oldValue: string; newValue: string }[] {
  const out: { field: string; oldValue: string; newValue: string }[] = [];
  for (const [field, value] of Object.entries(next)) {
    const newValue = value ?? "";
    const oldValue = String(row[field] ?? "");
    if (oldValue !== newValue) out.push({ field, oldValue, newValue });
  }
  return out;
}

export class SQLiteRepository implements AnalysisRepository {
  readonly #db: DatabaseSync;
  readonly #archiveDir: string | null;

  readonly #accounts?: readonly string[];

  constructor(dbPath: string, archiveDir: string | null = null, accounts?: readonly string[]) {
    this.#accounts = accounts && [...accounts];
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    this.#archiveDir = archiveDir;
    if (archiveDir) {
      fs.mkdirSync(archiveDir, { recursive: true });
    }
    this.#db = new DatabaseSync(dbPath);
    this.#db.exec(SCHEMA_SQL);
  }

  #revision(): string {
    const imports = this.#db.prepare(`SELECT import_id, sha256, value FROM raw_xml_imports
      LEFT JOIN app_settings ON key = 'import_overwrite:' || import_id ORDER BY import_id`).all();
    return createHash("sha256").update(JSON.stringify([
      this.getSetting("ledger_binding"), this.getSetting("cutoff_date"), this.getSetting("cutoff_revision"),
      this.#db.prepare("SELECT seq FROM sqlite_sequence WHERE name='raw_xml_imports'").get(), imports,
    ])).digest("hex");
  }

  #legacy() {
    return !!this.#db.prepare(`SELECT 1 FROM raw_xml_imports LEFT JOIN report_state USING(import_id)
      WHERE report_state.import_id IS NULL LIMIT 1`).get() ||
      !!this.#db.prepare(`SELECT 1 FROM report_state r, json_each(r.sections) s
        WHERE s.value ->> '$.snapshotDate' IS NOT NULL AND NOT EXISTS (
          SELECT 1 FROM snapshot_dates d WHERE d.account_id = s.value ->> '$.accountId'
            AND d.snapshot_date = s.value ->> '$.snapshotDate') LIMIT 1`).get();
  }

  #latestDates() {
    const rows = this.#db.prepare("SELECT account_id, MAX(snapshot_date) AS d FROM snapshot_dates GROUP BY account_id").all();
    return new Map(rows.map(r => [String(r.account_id), String(r.d)]));
  }

  // New imports always namespace broker IDs by subaccount, including standalone databases.
  #key(account: string, id: string): string {
    return JSON.stringify([account, id]);
  }

  #brokerId(key: string): string {
    return key.startsWith("[") ? JSON.parse(key)[1] : key;
  }

  close(): void {
    this.#db.close();
  }

  #archiveXml(buffer: Buffer, report: ParsedFlexReport): string | null {
    if (!this.#archiveDir) return null;
    const anchorDate = report.statementTo ?? new Date().toISOString().slice(0, 10);
    const target = path.join(this.#archiveDir, `${anchorDate}_${report.sha256.slice(0, 12)}.xml`);
    if (fs.lstatSync(target, { throwIfNoEntry: false })) {
      if (!fs.lstatSync(target).isFile() || createHash("sha256").update(fs.readFileSync(target)).digest("hex") !== report.sha256)
        throw new FlexParseError("已有归档无法通过完整性检查，已取消导入");
    } else {
      const tmp = `${target}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, buffer, { flag: "wx" });
      fs.renameSync(tmp, target);
    }
    return target;
  }

  previewFlexXml(xmlInput: string | Uint8Array, defaultCutoff: string | null = null): ImportPreview {
    const report = parseFlexXml(typeof xmlInput === "string" ? xmlInput : Buffer.from(xmlInput), this.#accounts);
    this.#db.exec("BEGIN");
    try {
      const result = this.#preview(report);
      const cutoff = (this.getSetting("cutoff_date") ?? defaultCutoff) || null;
      // Exercise the actual confirmation policy without persisting any rows or archives.
      const project = (overwrite: boolean) => {
        this.#db.exec("SAVEPOINT projection");
        try {
          if (!result.alreadyImported) {
            const id = Number(this.#db.prepare(`INSERT INTO raw_xml_imports
              (sha256,source_type,imported_at,query_name,account_ids_json) VALUES (?, 'manual_file', '', '', '[]')`)
              .run(report.sha256).lastInsertRowid);
            this.setSetting(`import_overwrite:${id}`, overwrite ? "1" : "0");
            this.#applyReport(report, id, overwrite);
          }
          return summarizeActivity(this.#activity(cutoff ?? undefined), cutoff);
        } finally {
          this.#db.exec("ROLLBACK TO projection; RELEASE projection");
        }
      };
      const projected = { keep: project(false),
        overwrite: result.sameDayChanges.length || result.changedRecords.length ? project(true) : undefined };
      this.#db.exec("COMMIT");
      return { ...result, projected };
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
  }

  #preview(report: ParsedFlexReport): ImportPreview {
    if (this.#legacy()) throw new FlexParseError("旧库区段状态待核，请先在副本重建核对");
    const alreadyImported =
      this.#db.prepare("SELECT 1 AS x FROM raw_xml_imports WHERE sha256 = ?").get(report.sha256) !==
      undefined;

    const days = new Map<string, { newTrades: number; newCash: number; changed: number }>();
    const day = (d: string) => {
      let v = days.get(d);
      if (!v) {
        v = { newTrades: 0, newCash: 0, changed: 0 };
        days.set(d, v);
      }
      return v;
    };
    const changedRecords: ImportChangedRecord[] = [];

    const tradeCounts = { total: report.trades.length, new: 0, unchanged: 0, changed: 0 };
    const getTrade = this.#db.prepare("SELECT * FROM trades WHERE trade_id = ?");
    for (const t of report.trades) {
      const row = getTrade.get(this.#key(t.accountId, t.tradeId)) as RawRow | undefined;
      if (!row) {
        tradeCounts.new += 1;
        day(t.tradeDate).newTrades += 1;
        continue;
      }
      const fields = alreadyImported ? [] : diffFields(row, tradeFields(t));
      if (fields.length === 0) {
        tradeCounts.unchanged += 1;
      } else {
        tradeCounts.changed += 1;
        day(t.tradeDate).changed += 1;
        changedRecords.push({ kind: "trade", accountId: t.accountId, id: t.tradeId, date: t.tradeDate, symbol: t.symbol, fields });
      }
    }

    const cashCounts = { total: report.cashTransactions.length, new: 0, unchanged: 0, changed: 0 };
    const getCash = this.#db.prepare("SELECT * FROM cash_transactions WHERE transaction_id = ?");
    for (const c of report.cashTransactions) {
      const row = getCash.get(this.#key(c.accountId, c.transactionId)) as RawRow | undefined;
      if (!row) {
        cashCounts.new += 1;
        day(c.reportDate).newCash += 1;
        continue;
      }
      const fields = alreadyImported ? [] : diffFields(row, cashFields(c));
      if (fields.length === 0) {
        cashCounts.unchanged += 1;
      } else {
        cashCounts.changed += 1;
        day(c.reportDate).changed += 1;
        changedRecords.push({ kind: "cash", accountId: c.accountId, id: c.transactionId, date: c.reportDate, symbol: c.symbol, fields });
      }
    }

    const calendar: ImportCalendarDay[] = [...days.entries()]
      .map(([date, v]) => ({ date, ...v }))
      .sort((a, b) => a.date.localeCompare(b.date));

    // 持仓快照对比：每个账号取报文内最新快照日，与库中该账号最新快照比较。
    const latestNewDate = new Map<string, string>();
    const latest = this.#latestDates();
    const sameDayChanges: string[] = [];
    const existingDay = this.#db.prepare("SELECT 1 FROM snapshot_dates WHERE account_id=? AND snapshot_date=?");
    for (const { accountId, snapshotDate } of report.sections) {
      if (!snapshotDate || alreadyImported) continue;
      if (existingDay.get(accountId, snapshotDate)) {
        const before = this.#positions(accountId, snapshotDate);
        const after = report.positions.filter(p => p.accountId === accountId && p.snapshotDate === snapshotDate);
        const byId = new Map(before.map(p => [p.conid, JSON.stringify(p)]));
        if (before.length !== after.length || after.some(p => byId.get(p.conid) !== JSON.stringify(p))) {
          sameDayChanges.push(accountId + " · " + snapshotDate);
        }
      }
      if (snapshotDate >= (latest.get(accountId) ?? "") && snapshotDate > (latestNewDate.get(accountId) ?? "")) {
        latestNewDate.set(accountId, snapshotDate);
      }
    }
    const newPos = report.positions.filter((p) => latestNewDate.get(p.accountId) === p.snapshotDate);
    const oldPos = this.getLatestPositions().filter((p) => latestNewDate.has(p.accountId));
    const key = (p: { accountId: string; conid: string }) => `${p.accountId}|${p.conid}`;
    const oldMap = new Map(oldPos.map((p) => [key(p), p]));
    const newMap = new Map(newPos.map((p) => [key(p), p]));
    const item = (
      p: { accountId: string; symbol: string; assetCategory: string },
      oldQuantity: string,
      newQuantity: string,
    ): ImportPositionDiffItem => ({
      accountId: p.accountId,
      symbol: p.symbol,
      assetCategory: p.assetCategory,
      oldQuantity,
      newQuantity,
    });
    const added: ImportPositionDiffItem[] = [];
    const removed: ImportPositionDiffItem[] = [];
    const changedPos: ImportPositionDiffItem[] = [];
    for (const [k, p] of newMap) {
      const o = oldMap.get(k);
      if (!o) added.push(item(p, "0", p.quantity));
      else if (o.quantity !== p.quantity) changedPos.push(item(p, o.quantity, p.quantity));
    }
    for (const [k, o] of oldMap) {
      if (!newMap.has(k)) removed.push(item(o, o.quantity, "0"));
    }
    const dates = [...latestNewDate.values()].sort();
    const prevDates = [...latestNewDate.keys()].flatMap(id => latest.get(id) ?? []).sort();

    return {
      sha256: report.sha256,
      alreadyImported,
      actions: report.actions,
      sections: report.sections,
      sameDayChanges,
      revision: this.#revision(),
      statementFrom: report.statementFrom,
      statementTo: report.statementTo,
      accountIds: report.accountIds,
      trades: tradeCounts as ImportRecordCounts,
      cashTransactions: cashCounts as ImportRecordCounts,
      changedRecords: changedRecords.slice(0, 100),
      calendar,
      positions: {
        snapshotDate: dates.length > 0 ? dates[dates.length - 1]! : null,
        previousSnapshotDate: prevDates.length > 0 ? prevDates[prevDates.length - 1]! : null,
        added,
        removed,
        changed: changedPos,
      },
      warnings: report.warnings,
    };
  }

  importFlexXml(
    xmlInput: string | Uint8Array,
    sourceType: ImportSourceType = "manual_file",
    options: { readonly overwrite?: boolean; readonly revision?: string } = {},
  ): ImportSummary {
    const overwrite = options.overwrite === true;
    const buffer = typeof xmlInput === "string" ? Buffer.from(xmlInput, "utf8") : Buffer.from(xmlInput.buffer, xmlInput.byteOffset, xmlInput.byteLength);
    const report = parseFlexXml(buffer, this.#accounts);
    if (this.#legacy()) throw new FlexParseError("旧库区段状态待核，请先在副本重建核对");
    const nowIso = new Date().toISOString();

    const existing = this.#db
      .prepare("SELECT import_id FROM raw_xml_imports WHERE sha256 = ?")
      .get(report.sha256) as { import_id: number } | undefined;

    if (existing) {
      return {
        importId: Number(existing.import_id),
        sha256: report.sha256,
        alreadyImported: true,
        accountIds: report.accountIds,
        positionsUpserted: 0,
        tradesInserted: 0,
        tradesSkipped: report.trades.length,
        cashTxInserted: 0,
        cashTxSkipped: report.cashTransactions.length,
        tradesUpdated: 0,
        cashTxUpdated: 0,
        warnings: report.warnings,
      };
    }

    this.#db.exec("BEGIN IMMEDIATE");
    try {
      if (options.revision !== undefined && this.#revision() !== options.revision)
        throw new FlexParseError("账本已变化，请重新预览");
      if (options.overwrite === undefined) {
        const preview = this.#preview(report);
        if (preview.sameDayChanges.length || preview.changedRecords.length)
          throw new FlexParseError("存在同日快照或流水更正，请预览并选择保留或覆盖");
      }
      const archivedPath = this.#archiveXml(buffer, report);
      const insertImport = this.#db
        .prepare(
          `INSERT INTO raw_xml_imports (
            sha256, source_type, imported_at, query_name,
            statement_from, statement_to, file_path, account_ids_json
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          report.sha256,
          sourceType,
          nowIso,
          report.queryName,
          report.statementFrom,
          report.statementTo,
          archivedPath,
          JSON.stringify(report.accountIds),
        );
      const importId = Number(insertImport.lastInsertRowid);

      this.setSetting(`import_overwrite:${importId}`, overwrite ? "1" : "0");
      const counts = this.#applyReport(report, importId, overwrite);
      this.#db.exec("COMMIT");
      return {
        importId,
        sha256: report.sha256,
        alreadyImported: false,
        accountIds: report.accountIds,
        ...counts,
        warnings: report.warnings,
      };
    } catch (err) {
      this.#db.exec("ROLLBACK");
      throw err;
    }
  }

  #applyReport(report: ParsedFlexReport, importId: number, overwrite: boolean | null) {
      const snapshotOverwrite = this.getSetting(`legacy_snapshot:${importId}`) === "1" ? true : overwrite;
      this.#db.prepare("INSERT INTO report_state VALUES (?, ?, ?)").run(
        importId, JSON.stringify(report.sections), JSON.stringify(report.warnings));
      const accepted = new Set<string>();
      for (const { accountId, snapshotDate } of report.sections) {
        if (!snapshotDate) continue;
        const existing = this.#db.prepare("SELECT 1 FROM snapshot_dates WHERE account_id=? AND snapshot_date=?")
          .get(accountId, snapshotDate);
        if (existing && snapshotOverwrite === false) continue;
        if (existing && snapshotOverwrite === null) throw new Error("Unknown historical snapshot decision");
        this.#db.prepare("DELETE FROM position_snapshots WHERE account_id=? AND snapshot_date=?")
          .run(accountId, snapshotDate);
        this.#db.prepare("INSERT OR REPLACE INTO snapshot_dates VALUES (?, ?, ?)").run(accountId, snapshotDate, importId);
        accepted.add(JSON.stringify([accountId, snapshotDate]));
      }
      const insertPos = this.#db.prepare(
        `INSERT INTO position_snapshots (
          snapshot_date, account_id, asset_category, conid, underlying_conid,
          symbol, underlying_symbol, quantity, cost_basis_money, cost_basis_price,
          mark_price, market_value, fifo_pnl_unrealized, put_call, strike, expiry,
          multiplier, currency, import_id
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      let positionsUpserted = 0;
      for (const p of report.positions) {
        if (!accepted.has(JSON.stringify([p.accountId, p.snapshotDate]))) continue;
        insertPos.run(
          p.snapshotDate,
          p.accountId,
          p.assetCategory,
          p.conid,
          p.underlyingConid,
          p.symbol,
          p.underlyingSymbol,
          p.quantity,
          p.costBasisMoney,
          p.costBasisPrice,
          p.markPrice,
          p.marketValue ?? "", // The existing NOT NULL column uses an empty string for unknown.
          p.fifoPnlUnrealized,
          p.putCall,
          p.strike,
          p.expiry,
          p.multiplier,
          p.currency,
          importId,
        );
        positionsUpserted += 1;
      }

      const insertTrade = this.#db.prepare(
        `INSERT INTO trades (
          trade_id, account_id, trade_date, settle_date, asset_category,
          conid, underlying_conid, symbol, underlying_symbol, buy_sell,
          open_close, quantity, trade_price, proceeds, ib_commission,
          fifo_pnl_realized, notes, transaction_type, currency, import_id
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );

      const removeTrade = this.#db.prepare("DELETE FROM trades WHERE trade_id = ?");
      const getTrade = this.#db.prepare("SELECT * FROM trades WHERE trade_id = ?");
      let tradesInserted = 0;
      let tradesSkipped = 0;
      let tradesUpdated = 0;
      for (const t of report.trades) {
        const key = this.#key(t.accountId, t.tradeId);
        const row = getTrade.get(key) as RawRow | undefined;
        const fields = tradeFields(t);
        if (row) {
          if (overwrite === false || !diffFields(row, fields).length) {
            tradesSkipped++;
            continue;
          }
          if (overwrite === null) throw new Error("Unknown historical overwrite decision");
          removeTrade.run(key);
          tradesUpdated++;
        } else {
          tradesInserted++;
        }
        insertTrade.run(key, ...Object.values(fields), importId);
      }

      const insertCash = this.#db.prepare(
        `INSERT INTO cash_transactions (
          transaction_id, account_id, report_date, tx_type, conid,
          underlying_conid, symbol, amount, currency, description, import_id
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );

      const removeCash = this.#db.prepare("DELETE FROM cash_transactions WHERE transaction_id = ?");
      const getCash = this.#db.prepare("SELECT * FROM cash_transactions WHERE transaction_id = ?");
      let cashTxInserted = 0;
      let cashTxSkipped = 0;
      let cashTxUpdated = 0;
      for (const tx of report.cashTransactions) {
        const key = this.#key(tx.accountId, tx.transactionId);
        const row = getCash.get(key) as RawRow | undefined;
        const fields = cashFields(tx);
        if (row) {
          if (overwrite === false || !diffFields(row, fields).length) {
            cashTxSkipped++;
            continue;
          }
          if (overwrite === null) throw new Error("Unknown historical overwrite decision");
          removeCash.run(key);
          cashTxUpdated++;
        } else {
          cashTxInserted++;
        }
        insertCash.run(key, ...Object.values(fields), importId);
      }

      return { positionsUpserted, tradesInserted, tradesSkipped, cashTxInserted, cashTxSkipped,
        tradesUpdated, cashTxUpdated };
  }

  #readArchive(item: ImportRecord): ParsedFlexReport {
    if (!this.#archiveDir || !item.filePath) throw new Error("Missing archive");
    const file = path.join(this.#archiveDir, path.basename(item.filePath));
    if (!fs.lstatSync(file).isFile()) throw new Error("Invalid archive");
    const report = parseFlexXml(fs.readFileSync(file), this.#accounts, "replay");
    if (report.sha256 !== item.sha256 ||
        JSON.stringify([...report.accountIds].sort()) !== JSON.stringify([...item.accountIds].sort()))
      throw new Error("Archive mismatch");
    return report;
  }

  // Rebuild in confirmation order. A removed snapshot can restore contracts
  // absent from the replacement, so replaying just the removed keys is unsafe.
  #replay(imports: ImportRecord[]) {
    const indexed = Number(this.#db.prepare("SELECT count(*) AS n FROM report_state").get()!.n);
    const imported = Number(this.#db.prepare("SELECT count(*) AS n FROM raw_xml_imports").get()!.n);
    if (indexed !== imported && (indexed || this.#db.prepare("SELECT 1 FROM snapshot_dates LIMIT 1").get()))
      throw new Error("区段版本不明确");
    const unindexed = !indexed && imported > 0;
    if (unindexed) {
      this.#db.exec("CREATE TEMP TABLE retained_positions AS SELECT * FROM position_snapshots");
    }
    // Older releases applied same-day positions unconditionally. Their
    // import_overwrite setting only described trades and cash.
    for (const row of this.#db.prepare(`SELECT import_id FROM raw_xml_imports
      WHERE import_id NOT IN (SELECT import_id FROM report_state)`).all()) {
      this.setSetting(`legacy_snapshot:${row.import_id}`, "1");
    }
    this.#db.exec(`DELETE FROM snapshot_dates; DELETE FROM position_snapshots;
      DELETE FROM trades; DELETE FROM cash_transactions; DELETE FROM report_state;`);
    for (const item of imports.reverse()) {
      const saved = this.getSetting(`import_overwrite:${item.importId}`);
      this.#applyReport(this.#readArchive(item), item.importId, saved === "1" ? true : saved === "0" ? false : null);
    }
    if (unindexed) {
      // A modern keep decision can look like an old unconditional replacement
      // after index loss. Require independent evidence for every repeated day.
      // Old parsers persisted absent market values as zero. Only normalize
      // when the exact same source row proves that the field was absent.
      this.#db.exec(`UPDATE temp.retained_positions AS old SET market_value=''
        WHERE old.market_value='0' AND EXISTS (
          SELECT 1 FROM position_snapshots p WHERE p.snapshot_date=old.snapshot_date
          AND p.account_id=old.account_id AND p.conid=old.conid
          AND p.import_id=old.import_id AND p.market_value='')`);
      const rows = (table: "retained_positions" | "position_snapshots") => `
        SELECT account_id, snapshot_date, conid, asset_category, underlying_conid, currency,
          symbol, underlying_symbol, quantity, cost_basis_money, cost_basis_price, mark_price,
          market_value, fifo_pnl_unrealized, multiplier, put_call, strike, expiry
        FROM ${table} JOIN repeated USING(account_id, snapshot_date)`;
      const before = rows("retained_positions"), after = rows("position_snapshots");
      const conflict = this.#db.prepare(`WITH repeated AS (
        SELECT s.value ->> '$.accountId' AS account_id, s.value ->> '$.snapshotDate' AS snapshot_date
        FROM report_state r, json_each(r.sections) s
        WHERE s.value ->> '$.snapshotDate' IS NOT NULL GROUP BY 1,2 HAVING count(*) > 1
      ) SELECT EXISTS(${before} EXCEPT ${after}) OR EXISTS(${after} EXCEPT ${before}) AS mismatch`).get();
      if (conflict?.mismatch) throw new Error("同日快照版本不明确");
      this.#db.exec("DROP TABLE temp.retained_positions");
    }
  }

  // Keep the working database and its archives untouched during a rehearsal.
  rebuildCopy(): string {
    if (!this.#archiveDir) throw new Error("Missing archive directory");
    const dir = fs.mkdtempSync(path.join(path.dirname(this.#archiveDir), "review-"));
    const db = path.join(dir, "ibkr.db");
    const archive = path.join(dir, "raw_xml");
    let copy: SQLiteRepository | undefined;
    let complete = false;
    try {
      this.#db.prepare("VACUUM INTO ?").run(db);
      copy = new SQLiteRepository(db, archive, this.#accounts);
      for (const item of copy.listImports()) {
        if (!item.filePath) throw new Error("Missing archive");
        const name = path.basename(item.filePath);
        const input = path.join(this.#archiveDir, name);
        if (!fs.lstatSync(input).isFile()) throw new Error("Invalid archive");
        const target = path.join(archive, name);
        fs.copyFileSync(input, target, fs.constants.COPYFILE_EXCL);
        copy.#db.prepare("UPDATE raw_xml_imports SET file_path=? WHERE import_id=?").run(target, item.importId);
      }
      copy.rebuildFromArchives();
      if (copy.#legacy() || copy.#db.prepare("PRAGMA foreign_key_check").get() ||
          copy.#db.prepare("PRAGMA quick_check").get()?.quick_check !== "ok") throw new Error("副本校验失败");
      complete = true;
      return path.basename(dir);
    } finally {
      copy?.close();
      if (!complete) fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  previewRecovery(defaultCutoff: string | null, override?: string | null) {
    if (!this.#archiveDir || !this.#legacy()) throw new Error("无需重建");
    const dir = path.join(path.dirname(this.#archiveDir), this.rebuildCopy());
    try {
      const copy = new SQLiteRepository(path.join(dir, "ibkr.db"), path.join(dir, "raw_xml"), this.#accounts);
      try {
        const cutoff = override === undefined ? (copy.getSetting("cutoff_date") ?? defaultCutoff) || null : override;
        const activity = copy.readActivity(cutoff ?? undefined);
        return { ...summarizeActivity(activity, cutoff), recovery: recoveryDetails(activity, cutoff) };
      } finally {
        copy.close();
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  rebuildFromArchives(): void {
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      this.#replay(this.listImports());
      this.#db.exec("COMMIT");
    } catch (err) {
      this.#db.exec("ROLLBACK");
      throw err;
    }
  }

  deleteImport(importId: number, sha256: string): boolean {
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      if (this.#legacy()) throw new Error("旧库区段状态待核");
      const imports = this.listImports();
      const target = imports.find(i => i.importId === importId && i.sha256 === sha256);
      if (!target) {
        this.#db.exec("ROLLBACK");
        return false;
      }
      this.#readArchive(target);
      this.#replay(imports.filter(item => item !== target));
      this.#db.prepare("DELETE FROM app_settings WHERE key IN (?, ?)").run(
        `import_overwrite:${importId}`, `legacy_snapshot:${importId}`);
      this.#db.prepare("DELETE FROM raw_xml_imports WHERE import_id = ?").run(importId);
      this.#db.exec("COMMIT");
      return true;
    } catch (err) {
      this.#db.exec("ROLLBACK");
      throw err;
    }
  }

  reconcile(defaultCutoff: string | null, confirm?: string) {
    this.#db.exec(confirm ? "BEGIN IMMEDIATE" : "BEGIN");
    try {
      const cutoff = (this.getSetting("cutoff_date") ?? defaultCutoff) || null;
      const summary = summarizeActivity(this.#activity(cutoff ?? undefined), cutoff);
      if (summary.integrity?.legacy) {
        if (confirm !== undefined) throw new Error("旧库不可确认");
        this.#db.exec("COMMIT");
        return { version: summary.version, cutoff, fingerprint: "", verified: false,
          lines: [], actions: [], issues: ["旧库缺少区段或快照索引，请先从本地归档重建副本"] };
      }
      const archives = this.listImports().reverse().map(item => {
        const importId = item.importId;
        const overwrite = this.getSetting("import_overwrite:" + importId) === "1";
        return { importId, report: this.#readArchive(item), overwrite,
          replaceSnapshot: overwrite || this.getSetting("legacy_snapshot:" + importId) === "1" };
      });
      const snapshots: StoredEvidence["snapshots"] = new Map();
      for (const r of this.#db.prepare("SELECT * FROM snapshot_dates").all()) {
        const id = String(r.account_id), day = String(r.snapshot_date);
        if (!snapshots.has(id)) snapshots.set(id, new Map());
        const positions = new Map(this.#positions(id, day).map(p => [p.conid, p]));
        snapshots.get(id)!.set(day, { positions, importId: Number(r.import_id) });
      }
      const versions = (sql: string) => new Map(this.#db.prepare(sql).all().map(r => [String(r.id), Number(r.import_id)]));
      const tradeIds = versions("SELECT trade_id AS id, import_id FROM trades");
      const cashIds = versions("SELECT transaction_id AS id, import_id FROM cash_transactions");
      const trades = this.listTrades().map(t => ({ ...t, importId: tradeIds.get(this.#key(t.accountId,t.tradeId))! }));
      const cash = this.listCashTransactions().map(c => ({ ...c, importId: cashIds.get(this.#key(c.accountId,c.transactionId))! }));
      const warnings = new Map(this.#db.prepare("SELECT import_id, warnings FROM report_state").all()
        .map(r => [Number(r.import_id), JSON.parse(String(r.warnings)) as ParsedFlexReport["warnings"]]));
      const result = reconcile(archives, { snapshots, trades, cash, warnings }, summary);
      const inconsistent = this.#db.prepare(`SELECT 1 FROM position_snapshots p
        LEFT JOIN snapshot_dates s USING(account_id, snapshot_date)
        WHERE s.import_id IS NULL OR p.import_id <> s.import_id LIMIT 1`).get();
      if (inconsistent) result.issues.push("持仓明细与快照版本不一致");
      const fingerprint = createHash("sha256").update(JSON.stringify(result)).digest("hex");
      const valid = !!result.lines.length && !result.issues.length && result.lines.every(l => l.difference === "0");
      if (confirm !== undefined) {
        if (!valid || fingerprint !== confirm) throw new Error("核对未通过");
        this.setSetting("verified_reconciliation", fingerprint);
      }
      const verified = valid && this.getSetting("verified_reconciliation") === fingerprint;
      this.#db.exec("COMMIT");
      return { ...result, fingerprint, verified };
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
  }

  readActivity(sinceDate?: string, includePositions = true): ActivitySnapshot {
    this.#db.exec("BEGIN");
    try {
      const snapshot = this.#activity(sinceDate, includePositions);
      this.#db.exec("COMMIT");
      return snapshot;
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
  }

  #activity(sinceDate?: string, includePositions = true): ActivitySnapshot {
    const trades = this.listTrades(sinceDate);
    const cash = this.listCashTransactions(sinceDate);
    const positions = includePositions ? this.getLatestPositions() : [];
    const data = { positions, trades, cash };
    if (!includePositions) return data;
    const legacy = this.#legacy();
    if (legacy) {
      const ids = this.#accounts ?? [...new Set([
        ...this.listImports().flatMap(item => item.accountIds),
        ...this.#db.prepare(`SELECT account_id FROM position_snapshots UNION SELECT account_id FROM trades
          UNION SELECT account_id FROM cash_transactions`).all().map(row => String(row.account_id)),
      ])];
      const version = this.#revision() + "/" + (sinceDate ?? "");
      return {
        positions: [], trades: trades.filter(t => ids.includes(t.accountId)), cash: cash.filter(c => ids.includes(c.accountId)),
        integrity: assessCoverage([], new Map(), ids, [], [], sinceDate, version, true),
      };
    }
    const evidence: Evidence[] = [];
    for (const row of this.#db.prepare("SELECT * FROM report_state ORDER BY import_id").all()) {
      const sections: ParsedFlexReport["sections"] = JSON.parse(String(row.sections));
      const warnings: ParsedFlexReport["warnings"] = JSON.parse(String(row.warnings));
      for (const [index, s] of sections.entries()) evidence.push({ ...s, importId: Number(row.import_id),
        warnings: warnings.filter(w => w.section === s.section && w.accountId === s.accountId &&
          (w.statementIndex === undefined || w.statementIndex === Math.floor(index / 3))) });
    }
    if (!evidence.length) return data;
    const anchors = new Map<string, { date: string; importId: number }>();
    const days = new Map<string, typeof anchors>();
    for (const row of this.#db.prepare("SELECT * FROM snapshot_dates ORDER BY snapshot_date DESC").all()) {
      const id = String(row.account_id);
      const date = String(row.snapshot_date);
      const anchor = { date, importId: Number(row.import_id) };
      if (!anchors.has(id)) anchors.set(id, anchor);
      if (!days.has(date)) days.set(date, new Map());
      days.get(date)!.set(id, anchor);
    }
    const version = this.#revision() + "/" + (sinceDate ?? "");
    const assess = (dates: typeof anchors, historical = false) => assessCoverage(
      evidence, dates, this.#accounts ?? [], trades, cash, sinceDate, version, legacy, historical);
    const integrity = assess(anchors);
    if (!integrity.commonDate && !integrity.unavailable) {
      for (const [day, dates] of days) {
        if (dates.size !== integrity.coverage.length || (sinceDate && day < sinceDate)) continue;
        const proof = assess(dates, true);
        if (proof.status !== "ready") continue;
        const common = {
          integrity: proof, positions: [...dates.keys()].flatMap(id => this.#positions(id, day)),
          trades: trades.filter(t => t.tradeDate <= day), cash: cash.filter(c => c.reportDate <= day),
        };
        return { ...data, integrity, common };
      }
    }
    return { ...data, integrity };
  }

  getLatestPositions(): PositionSnapshot[] {
    return this.#positions();
  }

  #positions(account?: string, date?: string): PositionSnapshot[] {
    const rows = this.#db
      .prepare(
        account ? "SELECT * FROM position_snapshots WHERE account_id=? AND snapshot_date=?" :
        `SELECT p.*
         FROM position_snapshots p
         INNER JOIN (
           SELECT account_id, MAX(snapshot_date) AS max_date
           FROM snapshot_dates
           GROUP BY account_id
         ) latest
           ON p.account_id = latest.account_id
          AND p.snapshot_date = latest.max_date
         ORDER BY p.underlying_symbol, p.asset_category, p.account_id, p.conid`,
      )
      .all(...(account && date ? [account, date] : [])) as RawRow[];

    return rows.map((row) => ({
      snapshotDate: String(row.snapshot_date),
      accountId: String(row.account_id),
      assetCategory: String(row.asset_category) as AssetCategory,
      conid: String(row.conid),
      underlyingConid: String(row.underlying_conid),
      symbol: String(row.symbol),
      underlyingSymbol: String(row.underlying_symbol),
      quantity: String(row.quantity),
      costBasisMoney: String(row.cost_basis_money),
      costBasisPrice: String(row.cost_basis_price),
      markPrice: String(row.mark_price),
      marketValue: row.market_value === "" ? null : String(row.market_value),
      fifoPnlUnrealized: String(row.fifo_pnl_unrealized),
      currency: String(row.currency),
      putCall: row.put_call === null ? null : String(row.put_call),
      strike: row.strike === null ? null : String(row.strike),
      expiry: row.expiry === null ? null : String(row.expiry),
      multiplier: String(row.multiplier),
    }));
  }

  listTrades(sinceDate?: string): TradeRecord[] {
    const stmt = sinceDate
      ? this.#db.prepare(
          "SELECT * FROM trades WHERE trade_date >= ? ORDER BY trade_date ASC, trade_id ASC",
        )
      : this.#db.prepare("SELECT * FROM trades ORDER BY trade_date ASC, trade_id ASC");
    const rows = (sinceDate ? stmt.all(sinceDate) : stmt.all()) as RawRow[];

    return rows.map((row) => ({
      tradeId: this.#brokerId(String(row.trade_id)),
      accountId: String(row.account_id),
      tradeDate: String(row.trade_date),
      settleDate: row.settle_date === null ? null : String(row.settle_date),
      assetCategory: String(row.asset_category) as AssetCategory,
      conid: String(row.conid),
      underlyingConid: String(row.underlying_conid),
      symbol: String(row.symbol),
      underlyingSymbol: String(row.underlying_symbol),
      buySell: String(row.buy_sell),
      openClose: String(row.open_close),
      quantity: String(row.quantity),
      tradePrice: String(row.trade_price),
      proceeds: String(row.proceeds),
      ibCommission: String(row.ib_commission),
      fifoPnlRealized: String(row.fifo_pnl_realized),
      notes: String(row.notes),
      transactionType: String(row.transaction_type),
      currency: String(row.currency),
    }));
  }

  listCashTransactions(sinceDate?: string): CashTransactionRecord[] {
    const stmt = sinceDate
      ? this.#db.prepare(
          "SELECT * FROM cash_transactions WHERE report_date >= ? ORDER BY report_date ASC, transaction_id ASC",
        )
      : this.#db.prepare(
          "SELECT * FROM cash_transactions ORDER BY report_date ASC, transaction_id ASC",
        );
    const rows = (sinceDate ? stmt.all(sinceDate) : stmt.all()) as RawRow[];

    return rows.map((row) => ({
      transactionId: this.#brokerId(String(row.transaction_id)),
      accountId: String(row.account_id),
      reportDate: String(row.report_date),
      txType: String(row.tx_type),
      conid: row.conid === null ? null : String(row.conid),
      underlyingConid: row.underlying_conid === null ? null : String(row.underlying_conid),
      symbol: String(row.symbol),
      amount: String(row.amount),
      currency: String(row.currency),
      description: String(row.description),
    }));
  }

  listImports(): ImportRecord[] {
    const rows = this.#db
      .prepare("SELECT * FROM raw_xml_imports ORDER BY import_id DESC")
      .all() as RawRow[];

    return rows.map((row) => ({
      importId: Number(row.import_id),
      sha256: String(row.sha256),
      sourceType: String(row.source_type) as ImportSourceType,
      importedAt: String(row.imported_at),
      queryName: String(row.query_name),
      statementFrom: row.statement_from === null ? null : String(row.statement_from),
      statementTo: row.statement_to === null ? null : String(row.statement_to),
      filePath: row.file_path === null ? null : String(row.file_path),
      accountIds: JSON.parse(String(row.account_ids_json)) as string[],
    }));
  }

  getSetting(key: string): string | null {
    const row = this.#db
      .prepare("SELECT value FROM app_settings WHERE key = ?")
      .get(key) as { value: string } | undefined;
    return row ? String(row.value) : null;
  }

  setSetting(key: string, value: string): void {
    if (key === "cutoff_date" && this.getSetting(key) !== value)
      this.setSetting("cutoff_revision", randomUUID());
    this.#db
      .prepare(
        `INSERT INTO app_settings (key, value, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET
           value = excluded.value,
           updated_at = excluded.updated_at`,
      )
      .run(key, value, new Date().toISOString());
  }
}
