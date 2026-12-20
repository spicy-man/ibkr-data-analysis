-- Cloudflare D1 schema for IBKR Analysis (ANALYSIS_DB)
-- Multi-ledger isolated tables; local single-ledger data migrates under ledger_id = 'default'.
-- Apply remotely: npx wrangler d1 execute family-fund-analysis-db --remote --file=cloudflare/analysis-schema.sql --config cloudflare/wrangler.toml

CREATE TABLE IF NOT EXISTS raw_xml_imports (
  import_id INTEGER PRIMARY KEY AUTOINCREMENT,
  ledger_id TEXT NOT NULL DEFAULT 'default',
  sha256 TEXT NOT NULL,
  source_type TEXT NOT NULL,
  imported_at TEXT NOT NULL,
  query_name TEXT NOT NULL,
  statement_from TEXT,
  statement_to TEXT,
  file_path TEXT,
  account_ids_json TEXT NOT NULL,
  UNIQUE (ledger_id, sha256)
);

CREATE TABLE IF NOT EXISTS position_snapshots (
  ledger_id TEXT NOT NULL DEFAULT 'default',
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
  PRIMARY KEY (ledger_id, snapshot_date, account_id, conid)
);

CREATE INDEX IF NOT EXISTS idx_positions_ledger_underlying
  ON position_snapshots (ledger_id, underlying_conid, snapshot_date);

CREATE INDEX IF NOT EXISTS idx_positions_ledger_account_date
  ON position_snapshots (ledger_id, account_id, snapshot_date);

CREATE TABLE IF NOT EXISTS equity_summary_snapshots (
  ledger_id TEXT NOT NULL DEFAULT 'default',
  report_date TEXT NOT NULL,
  account_id TEXT NOT NULL,
  currency TEXT NOT NULL,
  total TEXT NOT NULL,
  import_id INTEGER REFERENCES raw_xml_imports(import_id),
  PRIMARY KEY (ledger_id, report_date, account_id)
);

CREATE TABLE IF NOT EXISTS trades (
  ledger_id TEXT NOT NULL DEFAULT 'default',
  trade_id TEXT NOT NULL,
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
  import_id INTEGER NOT NULL REFERENCES raw_xml_imports(import_id),
  PRIMARY KEY (ledger_id, account_id, trade_id)
);

CREATE INDEX IF NOT EXISTS idx_trades_ledger_date_underlying
  ON trades (ledger_id, trade_date, underlying_conid);

CREATE TABLE IF NOT EXISTS cash_transactions (
  ledger_id TEXT NOT NULL DEFAULT 'default',
  transaction_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  report_date TEXT NOT NULL,
  tx_type TEXT NOT NULL,
  conid TEXT,
  underlying_conid TEXT,
  symbol TEXT NOT NULL,
  amount TEXT NOT NULL,
  currency TEXT NOT NULL,
  description TEXT NOT NULL,
  import_id INTEGER NOT NULL REFERENCES raw_xml_imports(import_id),
  PRIMARY KEY (ledger_id, account_id, transaction_id)
);

CREATE INDEX IF NOT EXISTS idx_cash_ledger_date_underlying
  ON cash_transactions (ledger_id, report_date, underlying_conid);

CREATE TABLE IF NOT EXISTS app_settings (
  ledger_id TEXT NOT NULL DEFAULT 'default',
  key TEXT NOT NULL,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (ledger_id, key)
);

CREATE TABLE IF NOT EXISTS pending_imports (
  pending_id TEXT PRIMARY KEY,
  ledger_id TEXT NOT NULL DEFAULT 'default',
  source_type TEXT NOT NULL,
  xml_text TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_pending_imports_ledger_created
  ON pending_imports (ledger_id, created_at);

CREATE TABLE IF NOT EXISTS analysis_credentials (
  ledger_id TEXT NOT NULL DEFAULT 'default',
  purpose TEXT NOT NULL,
  ciphertext TEXT NOT NULL,
  iv TEXT NOT NULL,
  query_id_hint TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL,
  PRIMARY KEY (ledger_id, purpose)
);
