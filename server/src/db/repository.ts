import type { ActivitySnapshot, AnalysisRepository } from "./analysisRepository.ts";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type {
  AssetCategory,
  CashTransactionRecord,
  EquitySummarySnapshot,
  EquitySyncSummary,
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
import { parseFlexEquityXml, parseFlexXml } from "../parser/flexXml.ts";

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
  percent_of_nav TEXT,
  import_id INTEGER NOT NULL REFERENCES raw_xml_imports(import_id),
  PRIMARY KEY (snapshot_date, account_id, conid)
);

CREATE INDEX IF NOT EXISTS idx_positions_underlying
  ON position_snapshots (underlying_conid, snapshot_date);

CREATE TABLE IF NOT EXISTS equity_summary_snapshots (
  report_date TEXT NOT NULL,
  account_id TEXT NOT NULL,
  currency TEXT NOT NULL,
  total TEXT NOT NULL,
  import_id INTEGER REFERENCES raw_xml_imports(import_id),
  PRIMARY KEY (report_date, account_id)
);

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

function diffFields(
  row: RawRow,
  next: Readonly<Record<string, string>>,
): { field: string; oldValue: string; newValue: string }[] {
  const out: { field: string; oldValue: string; newValue: string }[] = [];
  for (const [field, newValue] of Object.entries(next)) {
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
    this.#migrateSchema();
  }

  #migrateSchema(): void {
    const columns = this.#db.prepare("PRAGMA table_info(position_snapshots)").all() as RawRow[];
    if (!columns.some((col) => col.name === "percent_of_nav")) {
      this.#db.exec("ALTER TABLE position_snapshots ADD COLUMN percent_of_nav TEXT");
    }
    const eqCols = this.#db.prepare("PRAGMA table_info(equity_summary_snapshots)").all() as RawRow[];
    const eqImportCol = eqCols.find((col) => col.name === "import_id");
    if (eqImportCol && Number(eqImportCol.notnull) === 1) {
      this.#db.exec("BEGIN");
      try {
        this.#db.exec(`
          CREATE TABLE equity_summary_snapshots_new (
            report_date TEXT NOT NULL,
            account_id TEXT NOT NULL,
            currency TEXT NOT NULL,
            total TEXT NOT NULL,
            import_id INTEGER REFERENCES raw_xml_imports(import_id),
            PRIMARY KEY (report_date, account_id)
          );
          INSERT INTO equity_summary_snapshots_new (report_date, account_id, currency, total, import_id)
            SELECT report_date, account_id, currency, total, import_id FROM equity_summary_snapshots;
          DROP TABLE equity_summary_snapshots;
          ALTER TABLE equity_summary_snapshots_new RENAME TO equity_summary_snapshots;
        `);
        this.#db.exec("COMMIT");
      } catch (err) {
        this.#db.exec("ROLLBACK");
        throw err;
      }
    }
    this.#backfillNavFromArchives();
  }

  #backfillNavFromArchives(): void {
    const BACKFILL_KEY = "migration_nav_backfill_v1";
    if (this.getSetting(BACKFILL_KEY) === "1") return;
    const imports = this.listImports().reverse();
    if (imports.length === 0) {
      this.setSetting(BACKFILL_KEY, "1");
      return;
    }
    if (!this.#archiveDir) return;

    this.#db.exec("BEGIN");
    try {
      const updatePosNav = this.#db.prepare(
        `UPDATE position_snapshots
         SET percent_of_nav = ?
         WHERE snapshot_date = ? AND account_id = ? AND conid = ? AND import_id = ?`,
      );
      const upsertEquity = this.#db.prepare(
        `INSERT INTO equity_summary_snapshots (
          report_date, account_id, currency, total, import_id
        ) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(report_date, account_id) DO UPDATE SET
          currency = excluded.currency,
          total = excluded.total,
          import_id = excluded.import_id`,
      );

      for (const item of imports) {
        if (!item.filePath) continue;
        let report: ParsedFlexReport;
        try {
          report = this.#readArchive(item);
        } catch {
          continue;
        }
        for (const p of report.positions) {
          if (p.percentOfNAV !== null && p.percentOfNAV !== undefined) {
            updatePosNav.run(p.percentOfNAV, p.snapshotDate, p.accountId, p.conid, item.importId);
          }
        }
        for (const e of report.equitySummaries) {
          upsertEquity.run(e.reportDate, e.accountId, e.currency, e.total, item.importId);
        }
      }

      this.setSetting(BACKFILL_KEY, "1");
      this.#db.exec("COMMIT");
    } catch (err) {
      this.#db.exec("ROLLBACK");
      throw err;
    }
  }

  // Named databases namespace broker IDs by subaccount. Legacy databases keep raw IDs.
  #key(account: string, id: string): string {
    return this.#accounts ? JSON.stringify([account, id]) : id;
  }

  #brokerId(key: string): string {
    return this.#accounts ? JSON.parse(key)[1] : key;
  }

  close(): void {
    this.#db.close();
  }

  #archiveXml(buffer: Buffer, report: ParsedFlexReport): string | null {
    if (!this.#archiveDir) return null;
    const anchorDate = report.statementTo ?? new Date().toISOString().slice(0, 10);
    const target = path.join(this.#archiveDir, `${anchorDate}_${report.sha256.slice(0, 12)}.xml`);
    if (!fs.existsSync(target)) {
      const tmp = `${target}.tmp`;
      fs.writeFileSync(tmp, buffer);
      fs.renameSync(tmp, target);
    }
    return target;
  }

  previewFlexXml(xmlInput: string | Uint8Array): ImportPreview {
    const buffer = typeof xmlInput === "string" ? Buffer.from(xmlInput, "utf8") : Buffer.from(xmlInput.buffer, xmlInput.byteOffset, xmlInput.byteLength);
    const report = parseFlexXml(buffer, this.#accounts);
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
      const fields = diffFields(row, {
        account_id: t.accountId,
        trade_date: t.tradeDate,
        quantity: t.quantity,
        trade_price: t.tradePrice,
        proceeds: t.proceeds,
        ib_commission: t.ibCommission,
        fifo_pnl_realized: t.fifoPnlRealized,
        notes: t.notes,
      });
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
      const fields = diffFields(row, {
        account_id: c.accountId,
        report_date: c.reportDate,
        tx_type: c.txType,
        amount: c.amount,
        description: c.description,
      });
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
    for (const p of report.positions) {
      const cur = latestNewDate.get(p.accountId);
      if (!cur || p.snapshotDate > cur) latestNewDate.set(p.accountId, p.snapshotDate);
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
    const prevDates = oldPos.map((p) => p.snapshotDate).sort();

    return {
      sha256: report.sha256,
      alreadyImported,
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
    options: { readonly overwrite?: boolean } = {},
  ): ImportSummary {
    const overwrite = options.overwrite === true;
    const buffer = typeof xmlInput === "string" ? Buffer.from(xmlInput, "utf8") : Buffer.from(xmlInput.buffer, xmlInput.byteOffset, xmlInput.byteLength);
    const report = parseFlexXml(buffer, this.#accounts);
    const archivedPath = this.#archiveXml(buffer, report);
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

    this.#db.exec("BEGIN");
    try {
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

  importEquityXml(xmlInput: string | Uint8Array): EquitySyncSummary {
    const buffer =
      typeof xmlInput === "string"
        ? Buffer.from(xmlInput, "utf8")
        : Buffer.from(xmlInput.buffer, xmlInput.byteOffset, xmlInput.byteLength);
    const report = parseFlexEquityXml(buffer, this.#accounts);

    this.#db.exec("BEGIN");
    try {
      const upsertEquity = this.#db.prepare(
        `INSERT INTO equity_summary_snapshots (
          report_date, account_id, currency, total, import_id
        ) VALUES (?, ?, ?, ?, NULL)
        ON CONFLICT(report_date, account_id) DO UPDATE SET
          currency = excluded.currency,
          total = excluded.total,
          import_id = NULL`,
      );
      let latestReportDate: string | null = null;
      for (const e of report.equitySummaries) {
        upsertEquity.run(e.reportDate, e.accountId, e.currency, e.total);
        if (!latestReportDate || e.reportDate > latestReportDate) {
          latestReportDate = e.reportDate;
        }
      }
      this.#db.exec("COMMIT");
      return {
        accountIds: report.accountIds,
        snapshotsUpserted: report.equitySummaries.length,
        latestReportDate,
        warnings: report.warnings,
      };
    } catch (err) {
      this.#db.exec("ROLLBACK");
      throw err;
    }
  }

  #applyReport(report: ParsedFlexReport, importId: number, overwrite: boolean | null) {
      const upsertPos = this.#db.prepare(
        `INSERT INTO position_snapshots (
          snapshot_date, account_id, asset_category, conid, underlying_conid,
          symbol, underlying_symbol, quantity, cost_basis_money, cost_basis_price,
          mark_price, market_value, fifo_pnl_unrealized, put_call, strike, expiry,
          multiplier, currency, percent_of_nav, import_id
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(snapshot_date, account_id, conid) DO UPDATE SET
          asset_category = excluded.asset_category,
          underlying_conid = excluded.underlying_conid,
          symbol = excluded.symbol,
          underlying_symbol = excluded.underlying_symbol,
          quantity = excluded.quantity,
          cost_basis_money = excluded.cost_basis_money,
          cost_basis_price = excluded.cost_basis_price,
          mark_price = excluded.mark_price,
          market_value = excluded.market_value,
          fifo_pnl_unrealized = excluded.fifo_pnl_unrealized,
          put_call = excluded.put_call,
          strike = excluded.strike,
          expiry = excluded.expiry,
          multiplier = excluded.multiplier,
          currency = excluded.currency,
          percent_of_nav = excluded.percent_of_nav,
          import_id = excluded.import_id`,
      );

      let positionsUpserted = 0;
      for (const p of report.positions) {
        upsertPos.run(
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
          p.marketValue,
          p.fifoPnlUnrealized,
          p.putCall,
          p.strike,
          p.expiry,
          p.multiplier,
          p.currency,
          p.percentOfNAV ?? null,
          importId,
        );
        positionsUpserted += 1;
      }

      const upsertEquity = this.#db.prepare(
        `INSERT INTO equity_summary_snapshots (
          report_date, account_id, currency, total, import_id
        ) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(report_date, account_id) DO UPDATE SET
          currency = excluded.currency,
          total = excluded.total,
          import_id = excluded.import_id`,
      );
      for (const e of report.equitySummaries) {
        upsertEquity.run(e.reportDate, e.accountId, e.currency, e.total, importId);
      }

      const insertTrade = this.#db.prepare(
        `INSERT OR IGNORE INTO trades (
          trade_id, account_id, trade_date, settle_date, asset_category,
          conid, underlying_conid, symbol, underlying_symbol, buy_sell,
          open_close, quantity, trade_price, proceeds, ib_commission,
          fifo_pnl_realized, notes, transaction_type, currency, import_id
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );

      const updateTrade = this.#db.prepare(
        `UPDATE trades SET account_id = ?, trade_date = ?, settle_date = ?, quantity = ?,
           trade_price = ?, proceeds = ?, ib_commission = ?, fifo_pnl_realized = ?, notes = ?,
           import_id = ? WHERE trade_id = ?`,
      );
      const getTrade = this.#db.prepare("SELECT * FROM trades WHERE trade_id = ?");
      let tradesInserted = 0;
      let tradesSkipped = 0;
      let tradesUpdated = 0;
      for (const t of report.trades) {
        if (overwrite !== false) {
          const row = getTrade.get(this.#key(t.accountId, t.tradeId)) as RawRow | undefined;
          if (row) {
            const fields = diffFields(row, {
              account_id: t.accountId,
              trade_date: t.tradeDate,
              quantity: t.quantity,
              trade_price: t.tradePrice,
              proceeds: t.proceeds,
              ib_commission: t.ibCommission,
              fifo_pnl_realized: t.fifoPnlRealized,
              notes: t.notes,
            });
            if (fields.length > 0) {
              if (overwrite === null) throw new Error("Unknown historical overwrite decision");
              updateTrade.run(
                t.accountId, t.tradeDate, t.settleDate, t.quantity, t.tradePrice, t.proceeds,
                t.ibCommission, t.fifoPnlRealized, t.notes, importId, this.#key(t.accountId, t.tradeId),
              );
              tradesUpdated += 1;
            } else {
              tradesSkipped += 1;
            }
            continue;
          }
        }
        const res = insertTrade.run(
          this.#key(t.accountId, t.tradeId),
          t.accountId,
          t.tradeDate,
          t.settleDate,
          t.assetCategory,
          t.conid,
          t.underlyingConid,
          t.symbol,
          t.underlyingSymbol,
          t.buySell,
          t.openClose,
          t.quantity,
          t.tradePrice,
          t.proceeds,
          t.ibCommission,
          t.fifoPnlRealized,
          t.notes,
          t.transactionType,
          t.currency,
          importId,
        );
        if (Number(res.changes) === 1) tradesInserted += 1;
        else tradesSkipped += 1;
      }

      const insertCash = this.#db.prepare(
        `INSERT OR IGNORE INTO cash_transactions (
          transaction_id, account_id, report_date, tx_type, conid,
          underlying_conid, symbol, amount, currency, description, import_id
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );

      const updateCash = this.#db.prepare(
        `UPDATE cash_transactions SET account_id = ?, report_date = ?, tx_type = ?, amount = ?,
           description = ?, import_id = ? WHERE transaction_id = ?`,
      );
      const getCash = this.#db.prepare("SELECT * FROM cash_transactions WHERE transaction_id = ?");
      let cashTxInserted = 0;
      let cashTxSkipped = 0;
      let cashTxUpdated = 0;
      for (const tx of report.cashTransactions) {
        if (overwrite !== false) {
          const row = getCash.get(this.#key(tx.accountId, tx.transactionId)) as RawRow | undefined;
          if (row) {
            const fields = diffFields(row, {
              account_id: tx.accountId,
              report_date: tx.reportDate,
              tx_type: tx.txType,
              amount: tx.amount,
              description: tx.description,
            });
            if (fields.length > 0) {
              if (overwrite === null) throw new Error("Unknown historical overwrite decision");
              updateCash.run(
                tx.accountId, tx.reportDate, tx.txType, tx.amount, tx.description, importId,
                this.#key(tx.accountId, tx.transactionId),
              );
              cashTxUpdated += 1;
            } else {
              cashTxSkipped += 1;
            }
            continue;
          }
        }
        const res = insertCash.run(
          this.#key(tx.accountId, tx.transactionId),
          tx.accountId,
          tx.reportDate,
          tx.txType,
          tx.conid,
          tx.underlyingConid,
          tx.symbol,
          tx.amount,
          tx.currency,
          tx.description,
          importId,
        );
        if (Number(res.changes) === 1) cashTxInserted += 1;
        else cashTxSkipped += 1;
      }

      return { positionsUpserted, tradesInserted, tradesSkipped, cashTxInserted, cashTxSkipped,
        tradesUpdated, cashTxUpdated };
  }

  #readArchive(item: ImportRecord): ParsedFlexReport {
    if (!this.#archiveDir || !item.filePath) throw new Error("Missing archive");
    const file = path.join(this.#archiveDir, path.basename(item.filePath));
    if (!fs.lstatSync(file).isFile()) throw new Error("Invalid archive");
    const report = parseFlexXml(fs.readFileSync(file), this.#accounts, "replay");
    if (report.sha256 !== item.sha256) throw new Error("Archive mismatch");
    return report;
  }

  // Rebuild affected business keys only. Overwrites can change the owning
  // import ID while retaining other fields from the original transaction.
  deleteImport(importId: number, sha256: string): boolean {
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const imports = this.listImports();
      const target = imports.find(i => i.importId === importId && i.sha256 === sha256);
      if (!target) {
        this.#db.exec("ROLLBACK");
        return false;
      }
      const removed = this.#readArchive(target);
      const positions = new Set(this.#db.prepare(
        "DELETE FROM position_snapshots WHERE import_id = ? RETURNING snapshot_date, account_id, conid",
      ).all(importId).map(r => JSON.stringify([r.snapshot_date, r.account_id, r.conid])));
      const equitySummaries = new Set(this.#db.prepare(
        "DELETE FROM equity_summary_snapshots WHERE import_id = ? RETURNING report_date, account_id",
      ).all(importId).map(r => JSON.stringify([r.report_date, r.account_id])));
      const trades = new Set(removed.trades.map(t => this.#key(t.accountId, t.tradeId)));
      const cash = new Set(removed.cashTransactions.map(t => this.#key(t.accountId, t.transactionId)));
      const removeTrade = this.#db.prepare("DELETE FROM trades WHERE trade_id = ? RETURNING import_id");
      const removeCash = this.#db.prepare("DELETE FROM cash_transactions WHERE transaction_id = ? RETURNING import_id");
      const retainedTrades = new Set<string>();
      const retainedCash = new Set<string>();
      for (const key of trades) {
        if (removeTrade.get(key)?.import_id !== importId) retainedTrades.add(key);
      }
      for (const key of cash) {
        if (removeCash.get(key)?.import_id !== importId) retainedCash.add(key);
      }

      for (const item of imports.reverse()) {
        if (item.importId === importId || !(positions.size || equitySummaries.size || trades.size || cash.size)) continue;
        const report = this.#readArchive(item);
        for (const t of report.trades) retainedTrades.delete(this.#key(t.accountId, t.tradeId));
        for (const t of report.cashTransactions) retainedCash.delete(this.#key(t.accountId, t.transactionId));
        const saved = this.getSetting(`import_overwrite:${item.importId}`);
        this.#applyReport({
          ...report,
          positions: report.positions.filter(p => positions.has(JSON.stringify([p.snapshotDate, p.accountId, p.conid]))),
          equitySummaries: report.equitySummaries.filter(e => equitySummaries.has(JSON.stringify([e.reportDate, e.accountId]))),
          trades: report.trades.filter(t => trades.has(this.#key(t.accountId, t.tradeId))),
          cashTransactions: report.cashTransactions.filter(t => cash.has(this.#key(t.accountId, t.transactionId))),
        }, item.importId, saved === "1" ? true : saved === "0" ? false : null);
      }
      if (retainedTrades.size || retainedCash.size) throw new Error("Missing surviving transaction");
      this.#db.prepare("DELETE FROM app_settings WHERE key = ?").run(`import_overwrite:${importId}`);
      this.#db.prepare("DELETE FROM raw_xml_imports WHERE import_id = ?").run(importId);
      this.#db.exec("COMMIT");
      return true;
    } catch (err) {
      this.#db.exec("ROLLBACK");
      throw err;
    }
  }

  readActivity(sinceDate?: string, includePositions = true): ActivitySnapshot {
    this.#db.exec("BEGIN");
    try {
      const snapshot = {
        positions: includePositions ? this.getLatestPositions() : [],
        equitySummaries: includePositions ? this.getLatestEquitySummaries() : [],
        trades: this.listTrades(sinceDate),
        cash: this.listCashTransactions(sinceDate),
      };
      this.#db.exec("COMMIT");
      return snapshot;
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
  }

  getLatestPositions(): PositionSnapshot[] {
    const rows = this.#db
      .prepare(
        `SELECT p.*
         FROM position_snapshots p
         INNER JOIN (
           SELECT account_id, MAX(snapshot_date) AS max_date
           FROM position_snapshots
           GROUP BY account_id
         ) latest
           ON p.account_id = latest.account_id
          AND p.snapshot_date = latest.max_date
         ORDER BY p.underlying_symbol, p.asset_category, p.account_id, p.conid`,
      )
      .all() as RawRow[];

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
      marketValue: String(row.market_value),
      fifoPnlUnrealized: String(row.fifo_pnl_unrealized),
      currency: String(row.currency),
      putCall: row.put_call === null ? null : String(row.put_call),
      strike: row.strike === null ? null : String(row.strike),
      expiry: row.expiry === null ? null : String(row.expiry),
      multiplier: String(row.multiplier),
      percentOfNAV: row.percent_of_nav === null || row.percent_of_nav === undefined ? null : String(row.percent_of_nav),
    }));
  }

  getLatestEquitySummaries(): EquitySummarySnapshot[] {
    const rows = this.#db
      .prepare(
        `SELECT e.*
         FROM equity_summary_snapshots e
         INNER JOIN (
           SELECT account_id, MAX(report_date) AS max_date
           FROM equity_summary_snapshots
           GROUP BY account_id
         ) latest
           ON e.account_id = latest.account_id
          AND e.report_date = latest.max_date
         ORDER BY e.account_id`,
      )
      .all() as RawRow[];

    return rows.map((row) => ({
      reportDate: String(row.report_date),
      accountId: String(row.account_id),
      currency: String(row.currency),
      total: String(row.total),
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
