import type { ActivitySnapshot, AnalysisRepository } from "./analysisRepository.ts";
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
  PositionSnapshot,
  TradeRecord,
} from "../../../shared/src/types.ts";
import { parseFlexEquityXml, parseFlexXml } from "../parser/flexXml.ts";

export interface D1ResultLike<T = Record<string, unknown>> {
  results?: T[];
  meta?: {
    changes?: number;
    last_row_id?: number;
  };
}

export interface D1PreparedStatementLike {
  bind(...values: unknown[]): D1PreparedStatementLike;
  all<T = Record<string, unknown>>(): Promise<D1ResultLike<T>>;
  first<T = Record<string, unknown>>(): Promise<T | null>;
  run(): Promise<D1ResultLike>;
}

export interface D1DatabaseLike {
  prepare(query: string): D1PreparedStatementLike;
  batch<T = Record<string, unknown>>(statements: D1PreparedStatementLike[]): Promise<D1ResultLike<T>[]>;
}

interface RawRow {
  [key: string]: string | number | null | undefined;
}

const BATCH_CHUNK_SIZE = 150;

function toXmlString(input: string | Uint8Array): string {
  if (typeof input === "string") return input;
  return new TextDecoder().decode(input);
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

function mapPositionRow(row: RawRow): PositionSnapshot {
  return {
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
    putCall: row.put_call === null || row.put_call === undefined ? null : String(row.put_call),
    strike: row.strike === null || row.strike === undefined ? null : String(row.strike),
    expiry: row.expiry === null || row.expiry === undefined ? null : String(row.expiry),
    multiplier: String(row.multiplier),
    percentOfNAV: row.percent_of_nav === null || row.percent_of_nav === undefined ? null : String(row.percent_of_nav),
  };
}

function mapEquityRow(row: RawRow): EquitySummarySnapshot {
  return {
    reportDate: String(row.report_date),
    accountId: String(row.account_id),
    currency: String(row.currency),
    total: String(row.total),
  };
}

function mapTradeRow(row: RawRow): TradeRecord {
  return {
    tradeId: String(row.trade_id),
    accountId: String(row.account_id),
    tradeDate: String(row.trade_date),
    settleDate: row.settle_date === null || row.settle_date === undefined ? null : String(row.settle_date),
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
  };
}

function mapCashRow(row: RawRow): CashTransactionRecord {
  return {
    transactionId: String(row.transaction_id),
    accountId: String(row.account_id),
    reportDate: String(row.report_date),
    txType: String(row.tx_type),
    conid: row.conid === null || row.conid === undefined ? null : String(row.conid),
    underlyingConid: row.underlying_conid === null || row.underlying_conid === undefined ? null : String(row.underlying_conid),
    symbol: String(row.symbol),
    amount: String(row.amount),
    currency: String(row.currency),
    description: String(row.description),
  };
}

export class D1AnalysisRepository implements AnalysisRepository {
  readonly #db: D1DatabaseLike;
  readonly #ledgerId: string;
  readonly #accounts?: readonly string[];

  constructor(db: D1DatabaseLike, ledgerId = "default", accounts?: readonly string[]) {
    this.#db = db;
    this.#ledgerId = ledgerId;
    this.#accounts = accounts ? [...accounts] : undefined;
  }

  get ledgerId(): string {
    return this.#ledgerId;
  }

  async #runBatches(statements: D1PreparedStatementLike[]): Promise<void> {
    for (let i = 0; i < statements.length; i += BATCH_CHUNK_SIZE) {
      await this.#db.batch(statements.slice(i, i + BATCH_CHUNK_SIZE));
    }
  }

  async #loadExistingTradesMap(): Promise<Map<string, RawRow>> {
    const res = await this.#db
      .prepare(
        `SELECT trade_id, account_id, trade_date, quantity, trade_price, proceeds,
                ib_commission, fifo_pnl_realized, notes
         FROM trades
         WHERE ledger_id = ?`,
      )
      .bind(this.#ledgerId)
      .all<RawRow>();
    const map = new Map<string, RawRow>();
    for (const row of res.results ?? []) {
      map.set(`${String(row.account_id)}|${String(row.trade_id)}`, row);
    }
    return map;
  }

  async #loadExistingCashMap(): Promise<Map<string, RawRow>> {
    const res = await this.#db
      .prepare(
        `SELECT transaction_id, account_id, report_date, tx_type, amount, description
         FROM cash_transactions
         WHERE ledger_id = ?`,
      )
      .bind(this.#ledgerId)
      .all<RawRow>();
    const map = new Map<string, RawRow>();
    for (const row of res.results ?? []) {
      map.set(`${String(row.account_id)}|${String(row.transaction_id)}`, row);
    }
    return map;
  }

  async getLatestPositions(): Promise<PositionSnapshot[]> {
    const res = await this.#db
      .prepare(
        `SELECT p.*
         FROM position_snapshots p
         INNER JOIN (
           SELECT account_id, MAX(snapshot_date) AS max_date
           FROM position_snapshots
           WHERE ledger_id = ?
           GROUP BY account_id
         ) latest
           ON p.account_id = latest.account_id
          AND p.snapshot_date = latest.max_date
         WHERE p.ledger_id = ?
         ORDER BY p.underlying_symbol, p.asset_category, p.account_id, p.conid`,
      )
      .bind(this.#ledgerId, this.#ledgerId)
      .all<RawRow>();
    return (res.results ?? []).map(mapPositionRow);
  }

  async readActivity(sinceDate?: string, includePositions = true): Promise<ActivitySnapshot> {
    const tradesStmt = sinceDate
      ? this.#db
          .prepare("SELECT * FROM trades WHERE ledger_id = ? AND trade_date >= ? ORDER BY trade_date ASC, trade_id ASC")
          .bind(this.#ledgerId, sinceDate)
      : this.#db
          .prepare("SELECT * FROM trades WHERE ledger_id = ? ORDER BY trade_date ASC, trade_id ASC")
          .bind(this.#ledgerId);

    const cashStmt = sinceDate
      ? this.#db
          .prepare("SELECT * FROM cash_transactions WHERE ledger_id = ? AND report_date >= ? ORDER BY report_date ASC, transaction_id ASC")
          .bind(this.#ledgerId, sinceDate)
      : this.#db
          .prepare("SELECT * FROM cash_transactions WHERE ledger_id = ? ORDER BY report_date ASC, transaction_id ASC")
          .bind(this.#ledgerId);

    if (!includePositions) {
      const [tradesRes, cashRes] = await this.#db.batch<RawRow>([tradesStmt, cashStmt]);
      return {
        positions: [],
        equitySummaries: [],
        trades: (tradesRes?.results ?? []).map(mapTradeRow),
        cash: (cashRes?.results ?? []).map(mapCashRow),
      };
    }

    const posStmt = this.#db
      .prepare(
        `SELECT p.*
         FROM position_snapshots p
         INNER JOIN (
           SELECT account_id, MAX(snapshot_date) AS max_date
           FROM position_snapshots
           WHERE ledger_id = ?
           GROUP BY account_id
         ) latest
           ON p.account_id = latest.account_id
          AND p.snapshot_date = latest.max_date
         WHERE p.ledger_id = ?
         ORDER BY p.underlying_symbol, p.asset_category, p.account_id, p.conid`,
      )
      .bind(this.#ledgerId, this.#ledgerId);

    const eqStmt = this.#db
      .prepare(
        `SELECT e.*
         FROM equity_summary_snapshots e
         INNER JOIN (
           SELECT account_id, MAX(report_date) AS max_date
           FROM equity_summary_snapshots
           WHERE ledger_id = ?
           GROUP BY account_id
         ) latest
           ON e.account_id = latest.account_id
          AND e.report_date = latest.max_date
         WHERE e.ledger_id = ?
         ORDER BY e.account_id`,
      )
      .bind(this.#ledgerId, this.#ledgerId);

    const [posRes, eqRes, tradesRes, cashRes] = await this.#db.batch<RawRow>([posStmt, eqStmt, tradesStmt, cashStmt]);
    return {
      positions: (posRes?.results ?? []).map(mapPositionRow),
      equitySummaries: (eqRes?.results ?? []).map(mapEquityRow),
      trades: (tradesRes?.results ?? []).map(mapTradeRow),
      cash: (cashRes?.results ?? []).map(mapCashRow),
    };
  }

  async listImports(): Promise<ImportRecord[]> {
    const res = await this.#db
      .prepare("SELECT * FROM raw_xml_imports WHERE ledger_id = ? ORDER BY import_id DESC")
      .bind(this.#ledgerId)
      .all<RawRow>();

    return (res.results ?? []).map((row) => ({
      importId: Number(row.import_id),
      sha256: String(row.sha256),
      sourceType: String(row.source_type) as ImportSourceType,
      importedAt: String(row.imported_at),
      queryName: String(row.query_name),
      statementFrom: row.statement_from === null || row.statement_from === undefined ? null : String(row.statement_from),
      statementTo: row.statement_to === null || row.statement_to === undefined ? null : String(row.statement_to),
      filePath: row.file_path === null || row.file_path === undefined ? null : String(row.file_path),
      accountIds: JSON.parse(String(row.account_ids_json)) as string[],
    }));
  }

  async previewFlexXml(xmlInput: string | Uint8Array): Promise<ImportPreview> {
    const report = parseFlexXml(toXmlString(xmlInput), this.#accounts);
    const [existingImport, existingTrades, existingCash, oldPosAll] = await Promise.all([
      this.#db
        .prepare("SELECT 1 AS x FROM raw_xml_imports WHERE ledger_id = ? AND sha256 = ?")
        .bind(this.#ledgerId, report.sha256)
        .first<RawRow>(),
      this.#loadExistingTradesMap(),
      this.#loadExistingCashMap(),
      this.getLatestPositions(),
    ]);

    const alreadyImported = existingImport !== null;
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
    for (const t of report.trades) {
      const row = existingTrades.get(`${t.accountId}|${t.tradeId}`);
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
    for (const c of report.cashTransactions) {
      const row = existingCash.get(`${c.accountId}|${c.transactionId}`);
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

    const latestNewDate = new Map<string, string>();
    for (const p of report.positions) {
      const cur = latestNewDate.get(p.accountId);
      if (!cur || p.snapshotDate > cur) latestNewDate.set(p.accountId, p.snapshotDate);
    }
    const newPos = report.positions.filter((p) => latestNewDate.get(p.accountId) === p.snapshotDate);
    const oldPos = oldPosAll.filter((p) => latestNewDate.has(p.accountId));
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

  async importFlexXml(
    xmlInput: string | Uint8Array,
    sourceType: ImportSourceType = "manual_file",
    options: { readonly overwrite?: boolean } = {},
  ): Promise<ImportSummary> {
    const overwrite = options.overwrite === true;
    const report = parseFlexXml(toXmlString(xmlInput), this.#accounts);
    const nowIso = new Date().toISOString();

    const existing = await this.#db
      .prepare("SELECT import_id FROM raw_xml_imports WHERE ledger_id = ? AND sha256 = ?")
      .bind(this.#ledgerId, report.sha256)
      .first<{ import_id: number }>();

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

    const [existingTrades, existingCash] = await Promise.all([
      this.#loadExistingTradesMap(),
      this.#loadExistingCashMap(),
    ]);

    const insertRow = await this.#db
      .prepare(
        `INSERT INTO raw_xml_imports (
          ledger_id, sha256, source_type, imported_at, query_name,
          statement_from, statement_to, file_path, account_ids_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?)
        RETURNING import_id`,
      )
      .bind(
        this.#ledgerId,
        report.sha256,
        sourceType,
        nowIso,
        report.queryName,
        report.statementFrom,
        report.statementTo,
        JSON.stringify(report.accountIds),
      )
      .first<{ import_id: number }>();

    const importId = Number(insertRow?.import_id);
    if (!Number.isFinite(importId) || importId <= 0) {
      throw new Error("Failed to record import metadata in D1");
    }

    const stmts: D1PreparedStatementLike[] = [
      this.#db
        .prepare(
          `INSERT INTO app_settings (ledger_id, key, value, updated_at)
           VALUES (?, ?, ?, ?)
           ON CONFLICT(ledger_id, key) DO UPDATE SET
             value = excluded.value,
             updated_at = excluded.updated_at`,
        )
        .bind(this.#ledgerId, `import_overwrite:${importId}`, overwrite ? "1" : "0", nowIso),
    ];

    const posSql = `INSERT INTO position_snapshots (
      ledger_id, snapshot_date, account_id, asset_category, conid, underlying_conid,
      symbol, underlying_symbol, quantity, cost_basis_money, cost_basis_price,
      mark_price, market_value, fifo_pnl_unrealized, put_call, strike, expiry,
      multiplier, currency, percent_of_nav, import_id
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(ledger_id, snapshot_date, account_id, conid) DO UPDATE SET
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
      import_id = excluded.import_id`;

    for (const p of report.positions) {
      stmts.push(
        this.#db.prepare(posSql).bind(
          this.#ledgerId,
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
        ),
      );
    }

    const eqSql = `INSERT INTO equity_summary_snapshots (
      ledger_id, report_date, account_id, currency, total, import_id
    ) VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(ledger_id, report_date, account_id) DO UPDATE SET
      currency = excluded.currency,
      total = excluded.total,
      import_id = excluded.import_id`;

    for (const e of report.equitySummaries) {
      stmts.push(
        this.#db.prepare(eqSql).bind(this.#ledgerId, e.reportDate, e.accountId, e.currency, e.total, importId),
      );
    }

    const insertTradeSql = `INSERT OR IGNORE INTO trades (
      ledger_id, trade_id, account_id, trade_date, settle_date, asset_category,
      conid, underlying_conid, symbol, underlying_symbol, buy_sell,
      open_close, quantity, trade_price, proceeds, ib_commission,
      fifo_pnl_realized, notes, transaction_type, currency, import_id
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;

    const updateTradeSql = `UPDATE trades
      SET trade_date = ?, settle_date = ?, quantity = ?, trade_price = ?, proceeds = ?,
          ib_commission = ?, fifo_pnl_realized = ?, notes = ?, import_id = ?
      WHERE ledger_id = ? AND account_id = ? AND trade_id = ?`;

    let tradesInserted = 0;
    let tradesSkipped = 0;
    let tradesUpdated = 0;
    const seenTrades = new Set<string>();
    for (const t of report.trades) {
      const k = `${t.accountId}|${t.tradeId}`;
      const existingRow = existingTrades.get(k);
      if (existingRow) {
        if (overwrite) {
          const fields = diffFields(existingRow, {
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
            stmts.push(
              this.#db.prepare(updateTradeSql).bind(
                t.tradeDate, t.settleDate, t.quantity, t.tradePrice, t.proceeds,
                t.ibCommission, t.fifoPnlRealized, t.notes, importId,
                this.#ledgerId, t.accountId, t.tradeId,
              ),
            );
            tradesUpdated += 1;
          } else {
            tradesSkipped += 1;
          }
        } else {
          tradesSkipped += 1;
        }
        continue;
      }
      if (seenTrades.has(k)) {
        tradesSkipped += 1;
        continue;
      }
      seenTrades.add(k);
      stmts.push(
        this.#db.prepare(insertTradeSql).bind(
          this.#ledgerId, t.tradeId, t.accountId, t.tradeDate, t.settleDate, t.assetCategory,
          t.conid, t.underlyingConid, t.symbol, t.underlyingSymbol, t.buySell,
          t.openClose, t.quantity, t.tradePrice, t.proceeds, t.ibCommission,
          t.fifoPnlRealized, t.notes, t.transactionType, t.currency, importId,
        ),
      );
      tradesInserted += 1;
    }

    const insertCashSql = `INSERT OR IGNORE INTO cash_transactions (
      ledger_id, transaction_id, account_id, report_date, tx_type, conid,
      underlying_conid, symbol, amount, currency, description, import_id
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;

    const updateCashSql = `UPDATE cash_transactions
      SET report_date = ?, tx_type = ?, amount = ?, description = ?, import_id = ?
      WHERE ledger_id = ? AND account_id = ? AND transaction_id = ?`;

    let cashTxInserted = 0;
    let cashTxSkipped = 0;
    let cashTxUpdated = 0;
    const seenCash = new Set<string>();
    for (const tx of report.cashTransactions) {
      const k = `${tx.accountId}|${tx.transactionId}`;
      const existingRow = existingCash.get(k);
      if (existingRow) {
        if (overwrite) {
          const fields = diffFields(existingRow, {
            account_id: tx.accountId,
            report_date: tx.reportDate,
            tx_type: tx.txType,
            amount: tx.amount,
            description: tx.description,
          });
          if (fields.length > 0) {
            stmts.push(
              this.#db.prepare(updateCashSql).bind(
                tx.reportDate, tx.txType, tx.amount, tx.description, importId,
                this.#ledgerId, tx.accountId, tx.transactionId,
              ),
            );
            cashTxUpdated += 1;
          } else {
            cashTxSkipped += 1;
          }
        } else {
          cashTxSkipped += 1;
        }
        continue;
      }
      if (seenCash.has(k)) {
        cashTxSkipped += 1;
        continue;
      }
      seenCash.add(k);
      stmts.push(
        this.#db.prepare(insertCashSql).bind(
          this.#ledgerId, tx.transactionId, tx.accountId, tx.reportDate, tx.txType, tx.conid,
          tx.underlyingConid, tx.symbol, tx.amount, tx.currency, tx.description, importId,
        ),
      );
      cashTxInserted += 1;
    }

    let chunksApplied = 0;
    try {
      for (let i = 0; i < stmts.length; i += BATCH_CHUNK_SIZE) {
        await this.#db.batch(stmts.slice(i, i + BATCH_CHUNK_SIZE));
        chunksApplied += 1;
      }
    } catch (err) {
      // Only remove the import header if no data chunks were applied; never run
      // destructive deletes that could drop pre-existing historical rows updated in-place.
      if (chunksApplied === 0) {
        await this.#db
          .prepare("DELETE FROM raw_xml_imports WHERE ledger_id = ? AND import_id = ?")
          .bind(this.#ledgerId, importId)
          .run()
          .catch(() => {});
      }
      throw err;
    }

    return {
      importId,
      sha256: report.sha256,
      alreadyImported: false,
      accountIds: report.accountIds,
      positionsUpserted: report.positions.length,
      tradesInserted,
      tradesSkipped,
      cashTxInserted,
      cashTxSkipped,
      tradesUpdated,
      cashTxUpdated,
      warnings: report.warnings,
    };
  }

  async importEquityXml(xmlInput: string | Uint8Array): Promise<EquitySyncSummary> {
    const report = parseFlexEquityXml(toXmlString(xmlInput), this.#accounts);
    const sql = `INSERT INTO equity_summary_snapshots (
      ledger_id, report_date, account_id, currency, total, import_id
    ) VALUES (?, ?, ?, ?, ?, NULL)
    ON CONFLICT(ledger_id, report_date, account_id) DO UPDATE SET
      currency = excluded.currency,
      total = excluded.total,
      import_id = NULL`;

    const stmts: D1PreparedStatementLike[] = [];
    let latestReportDate: string | null = null;
    for (const e of report.equitySummaries) {
      stmts.push(this.#db.prepare(sql).bind(this.#ledgerId, e.reportDate, e.accountId, e.currency, e.total));
      if (!latestReportDate || e.reportDate > latestReportDate) {
        latestReportDate = e.reportDate;
      }
    }
    if (stmts.length > 0) {
      await this.#runBatches(stmts);
    }

    return {
      accountIds: report.accountIds,
      snapshotsUpserted: report.equitySummaries.length,
      latestReportDate,
      warnings: report.warnings,
    };
  }

  async getSetting(key: string): Promise<string | null> {
    const row = await this.#db
      .prepare("SELECT value FROM app_settings WHERE ledger_id = ? AND key = ?")
      .bind(this.#ledgerId, key)
      .first<{ value: string }>();
    return row ? String(row.value) : null;
  }

  async setSetting(key: string, value: string): Promise<void> {
    await this.#db
      .prepare(
        `INSERT INTO app_settings (ledger_id, key, value, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(ledger_id, key) DO UPDATE SET
           value = excluded.value,
           updated_at = excluded.updated_at`,
      )
      .bind(this.#ledgerId, key, value, new Date().toISOString())
      .run();
  }
}
