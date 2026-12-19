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
