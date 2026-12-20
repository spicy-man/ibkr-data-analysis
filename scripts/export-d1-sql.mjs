#!/usr/bin/env node
/**
 * Export local SQLite data/ibkr.db into a D1-compatible SQL migration file
 * under ledger_id = 'default' (stripping local file_path values).
 *
 * Usage:
 *   node scripts/export-d1-sql.mjs [sourceDbPath] [outputSqlPath] [ledgerId]
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

const sourceDb = path.resolve(process.argv[2] || "data/ibkr.db");
const outputSql = path.resolve(process.argv[3] || "data/d1-migration.sql");
const ledgerId = process.argv[4] || "default";

if (!/^[a-zA-Z0-9_-]{1,64}$/.test(ledgerId)) {
  console.error("Invalid ledgerId");
  process.exit(1);
}
if (!fs.existsSync(sourceDb)) {
  console.error(`Source database not found: ${sourceDb}`);
  process.exit(1);
}

function sqlVal(v) {
  if (v === null || v === undefined) return "NULL";
  if (typeof v === "number") return Number.isFinite(v) ? String(v) : "NULL";
  return `'${String(v).replaceAll("'", "''")}'`;
}

function unwrapBrokerId(rawId, accountId) {
  const s = String(rawId ?? "");
  if (s.startsWith("[") && s.endsWith("]")) {
    try {
      const parsed = JSON.parse(s);
      if (Array.isArray(parsed) && parsed.length === 2 && parsed[0] === accountId) {
        return String(parsed[1]);
      }
    } catch {
      // Keep raw ID if not a JSON tuple.
    }
  }
  return s;
}

const SAFE_SETTING_KEYS = new Set(["cutoff_date", "migration_nav_backfill_v1"]);
function isSafeSettingKey(key) {
  return SAFE_SETTING_KEYS.has(key) || /^import_overwrite:\d+$/.test(key);
}

// Copy db + wal/shm into a temp directory so we never mutate the live local database.
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ibkr-d1-export-"));
const tmpDb = path.join(tmpDir, "source.db");
try {
  fs.copyFileSync(sourceDb, tmpDb);
  for (const suffix of ["-wal", "-shm"]) {
    if (fs.existsSync(sourceDb + suffix)) {
      fs.copyFileSync(sourceDb + suffix, tmpDb + suffix);
    }
  }

  const db = new DatabaseSync(tmpDb);
  try {
    db.exec("PRAGMA wal_checkpoint(TRUNCATE);");

    const lines = [
      "-- Generated local-to-D1 migration SQL (do NOT commit to Git)",
    ];

    const imports = db.prepare("SELECT * FROM raw_xml_imports ORDER BY import_id ASC").all();
    for (const r of imports) {
      lines.push(
        `INSERT INTO raw_xml_imports (import_id, ledger_id, sha256, source_type, imported_at, query_name, statement_from, statement_to, file_path, account_ids_json) VALUES (${[
          sqlVal(r.import_id),
          sqlVal(ledgerId),
          sqlVal(r.sha256),
          sqlVal(r.source_type),
          sqlVal(r.imported_at),
          sqlVal(r.query_name),
          sqlVal(r.statement_from),
          sqlVal(r.statement_to),
          "NULL",
          sqlVal(r.account_ids_json),
        ].join(", ")}) ON CONFLICT(ledger_id, sha256) DO UPDATE SET source_type = excluded.source_type, imported_at = excluded.imported_at, query_name = excluded.query_name, statement_from = excluded.statement_from, statement_to = excluded.statement_to, account_ids_json = excluded.account_ids_json;`,
      );
    }

    const positions = db.prepare("SELECT * FROM position_snapshots").all();
    for (const r of positions) {
      lines.push(
        `INSERT OR REPLACE INTO position_snapshots (ledger_id, snapshot_date, account_id, asset_category, conid, underlying_conid, symbol, underlying_symbol, quantity, cost_basis_money, cost_basis_price, mark_price, market_value, fifo_pnl_unrealized, put_call, strike, expiry, multiplier, currency, percent_of_nav, import_id) VALUES (${[
          sqlVal(ledgerId),
          sqlVal(r.snapshot_date),
          sqlVal(r.account_id),
          sqlVal(r.asset_category),
          sqlVal(r.conid),
          sqlVal(r.underlying_conid),
          sqlVal(r.symbol),
          sqlVal(r.underlying_symbol),
          sqlVal(r.quantity),
          sqlVal(r.cost_basis_money),
          sqlVal(r.cost_basis_price),
          sqlVal(r.mark_price),
          sqlVal(r.market_value),
          sqlVal(r.fifo_pnl_unrealized),
          sqlVal(r.put_call),
          sqlVal(r.strike),
          sqlVal(r.expiry),
          sqlVal(r.multiplier),
          sqlVal(r.currency),
          sqlVal(r.percent_of_nav ?? null),
          sqlVal(r.import_id),
        ].join(", ")});`,
      );
    }

    const equities = db.prepare("SELECT * FROM equity_summary_snapshots").all();
    for (const r of equities) {
      lines.push(
        `INSERT OR REPLACE INTO equity_summary_snapshots (ledger_id, report_date, account_id, currency, total, import_id) VALUES (${[
          sqlVal(ledgerId),
          sqlVal(r.report_date),
          sqlVal(r.account_id),
          sqlVal(r.currency),
          sqlVal(r.total),
          sqlVal(r.import_id),
        ].join(", ")});`,
      );
    }

    const trades = db.prepare("SELECT * FROM trades").all();
    for (const r of trades) {
      lines.push(
        `INSERT OR REPLACE INTO trades (ledger_id, trade_id, account_id, trade_date, settle_date, asset_category, conid, underlying_conid, symbol, underlying_symbol, buy_sell, open_close, quantity, trade_price, proceeds, ib_commission, fifo_pnl_realized, notes, transaction_type, currency, import_id) VALUES (${[
          sqlVal(ledgerId),
          sqlVal(unwrapBrokerId(r.trade_id, r.account_id)),
          sqlVal(r.account_id),
          sqlVal(r.trade_date),
          sqlVal(r.settle_date),
          sqlVal(r.asset_category),
          sqlVal(r.conid),
          sqlVal(r.underlying_conid),
          sqlVal(r.symbol),
          sqlVal(r.underlying_symbol),
          sqlVal(r.buy_sell),
          sqlVal(r.open_close),
          sqlVal(r.quantity),
          sqlVal(r.trade_price),
          sqlVal(r.proceeds),
          sqlVal(r.ib_commission),
          sqlVal(r.fifo_pnl_realized),
          sqlVal(r.notes),
          sqlVal(r.transaction_type),
          sqlVal(r.currency),
          sqlVal(r.import_id),
        ].join(", ")});`,
      );
    }

    const cash = db.prepare("SELECT * FROM cash_transactions").all();
    for (const r of cash) {
      lines.push(
        `INSERT OR REPLACE INTO cash_transactions (ledger_id, transaction_id, account_id, report_date, tx_type, conid, underlying_conid, symbol, amount, currency, description, import_id) VALUES (${[
          sqlVal(ledgerId),
          sqlVal(unwrapBrokerId(r.transaction_id, r.account_id)),
          sqlVal(r.account_id),
          sqlVal(r.report_date),
          sqlVal(r.tx_type),
          sqlVal(r.conid),
          sqlVal(r.underlying_conid),
          sqlVal(r.symbol),
          sqlVal(r.amount),
          sqlVal(r.currency),
          sqlVal(r.description),
          sqlVal(r.import_id),
        ].join(", ")});`,
      );
    }

    const settings = db.prepare("SELECT * FROM app_settings").all().filter((r) => isSafeSettingKey(String(r.key)));
    for (const r of settings) {
      lines.push(
        `INSERT OR REPLACE INTO app_settings (ledger_id, key, value, updated_at) VALUES (${[
          sqlVal(ledgerId),
          sqlVal(r.key),
          sqlVal(r.value),
          sqlVal(r.updated_at),
        ].join(", ")});`,
      );
    }

    fs.mkdirSync(path.dirname(outputSql), { recursive: true });
    fs.writeFileSync(outputSql, lines.join("\n") + "\n", { mode: 0o600 });

    console.log(
      JSON.stringify({
        outputSql,
        ledgerId,
        counts: {
          raw_xml_imports: imports.length,
          position_snapshots: positions.length,
          equity_summary_snapshots: equities.length,
          trades: trades.length,
          cash_transactions: cash.length,
          app_settings: settings.length,
        },
      }),
    );
  } finally {
    db.close();
  }
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
