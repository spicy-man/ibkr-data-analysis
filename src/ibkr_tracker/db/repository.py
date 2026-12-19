"""Idempotent SQLite repository for IBKR Flex Query XML archives and ledgers."""

from __future__ import annotations

import json
import sqlite3
from datetime import UTC, date, datetime
from decimal import Decimal
from pathlib import Path

from ibkr_tracker.models.domain import (
    AssetCategory,
    CashTransactionRecord,
    ImportRecord,
    ImportSourceType,
    ImportSummary,
    ParsedFlexReport,
    PositionSnapshot,
    TradeRecord,
)
from ibkr_tracker.parser.flex_xml import parse_flex_xml

SCHEMA_PATH = Path(__file__).with_name("schema.sql")


class SQLiteRepository:
    """Local SQLite persistence layer with atomic, idempotent Flex XML imports."""

    def __init__(self, db_path: Path, archive_dir: Path | None = None) -> None:
        self._db_path = db_path
        self._archive_dir = archive_dir
        self._db_path.parent.mkdir(parents=True, exist_ok=True)
        if self._archive_dir is not None:
            self._archive_dir.mkdir(parents=True, exist_ok=True)
        self.init_schema()

    def _connect(self) -> sqlite3.Connection:
        conn = sqlite3.connect(self._db_path)
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA foreign_keys = ON")
        return conn

    def init_schema(self) -> None:
        schema_sql = SCHEMA_PATH.read_text(encoding="utf-8")
        with self._connect() as conn:
            conn.executescript(schema_sql)

    def _archive_xml(self, xml_bytes: bytes, report: ParsedFlexReport) -> str | None:
        if self._archive_dir is None:
            return None
        anchor_date = (
            report.statement_to.isoformat()
            if report.statement_to is not None
            else datetime.now(UTC).date().isoformat()
        )
        target = self._archive_dir / f"{anchor_date}_{report.sha256[:12]}.xml"
        if not target.exists():
            tmp_path = target.with_suffix(".xml.tmp")
            tmp_path.write_bytes(xml_bytes)
            tmp_path.replace(target)
        return str(target)

    def import_flex_xml(
        self,
        xml_bytes: bytes,
        *,
        source_type: ImportSourceType = ImportSourceType.MANUAL_FILE,
    ) -> ImportSummary:
        """Parse and idempotently persist an IBKR Flex Query XML document."""
        report = parse_flex_xml(xml_bytes)
        archived_path = self._archive_xml(xml_bytes, report)
        now_iso = datetime.now(UTC).isoformat()

        with self._connect() as conn:
            existing = conn.execute(
                "SELECT import_id FROM raw_xml_imports WHERE sha256 = ?",
                (report.sha256,),
            ).fetchone()
            if existing is not None:
                return ImportSummary(
                    import_id=int(existing["import_id"]),
                    sha256=report.sha256,
                    already_imported=True,
                    account_ids=report.account_ids,
                    positions_upserted=0,
                    trades_inserted=0,
                    trades_skipped=len(report.trades),
                    cash_tx_inserted=0,
                    cash_tx_skipped=len(report.cash_transactions),
                    warnings=report.warnings,
                )

            cursor = conn.execute(
                """
                INSERT INTO raw_xml_imports (
                    sha256, source_type, imported_at, query_name,
                    statement_from, statement_to, file_path, account_ids_json
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    report.sha256,
                    source_type.value,
                    now_iso,
                    report.query_name,
                    report.statement_from.isoformat() if report.statement_from else None,
                    report.statement_to.isoformat() if report.statement_to else None,
                    archived_path,
                    json.dumps(list(report.account_ids)),
                ),
            )
            assert cursor.lastrowid is not None
            import_id = int(cursor.lastrowid)

            positions_upserted = 0
            for pos in report.positions:
                conn.execute(
                    """
                    INSERT INTO position_snapshots (
                        snapshot_date, account_id, asset_category, conid, underlying_conid,
                        symbol, underlying_symbol, quantity, cost_basis_money, cost_basis_price,
                        mark_price, market_value, fifo_pnl_unrealized, put_call, strike, expiry,
                        multiplier, currency, import_id
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
                        import_id = excluded.import_id
                    """,
                    (
                        pos.snapshot_date.isoformat(),
                        pos.account_id,
                        pos.asset_category.value,
                        pos.conid,
                        pos.underlying_conid,
                        pos.symbol,
                        pos.underlying_symbol,
                        str(pos.quantity),
                        str(pos.cost_basis_money),
                        str(pos.cost_basis_price),
                        str(pos.mark_price),
                        str(pos.market_value),
                        str(pos.fifo_pnl_unrealized),
                        pos.put_call,
                        str(pos.strike) if pos.strike is not None else None,
                        pos.expiry.isoformat() if pos.expiry is not None else None,
                        str(pos.multiplier),
                        pos.currency,
                        import_id,
                    ),
                )
                positions_upserted += 1

            trades_inserted = 0
            trades_skipped = 0
            for trd in report.trades:
                cur = conn.execute(
                    """
                    INSERT OR IGNORE INTO trades (
                        trade_id, account_id, trade_date, settle_date, asset_category,
                        conid, underlying_conid, symbol, underlying_symbol, buy_sell,
                        open_close, quantity, trade_price, proceeds, ib_commission,
                        fifo_pnl_realized, notes, transaction_type, currency, import_id
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    (
                        trd.trade_id,
                        trd.account_id,
                        trd.trade_date.isoformat(),
                        trd.settle_date.isoformat() if trd.settle_date else None,
                        trd.asset_category.value,
                        trd.conid,
                        trd.underlying_conid,
                        trd.symbol,
                        trd.underlying_symbol,
                        trd.buy_sell,
                        trd.open_close,
                        str(trd.quantity),
                        str(trd.trade_price),
                        str(trd.proceeds),
                        str(trd.ib_commission),
                        str(trd.fifo_pnl_realized),
                        trd.notes,
                        trd.transaction_type,
                        trd.currency,
                        import_id,
                    ),
                )
                if cur.rowcount == 1:
                    trades_inserted += 1
                else:
                    trades_skipped += 1

            cash_tx_inserted = 0
            cash_tx_skipped = 0
            for tx in report.cash_transactions:
                cur = conn.execute(
                    """
                    INSERT OR IGNORE INTO cash_transactions (
                        transaction_id, account_id, report_date, tx_type, conid,
                        underlying_conid, symbol, amount, currency, description, import_id
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    (
                        tx.transaction_id,
                        tx.account_id,
                        tx.report_date.isoformat(),
                        tx.tx_type,
                        tx.conid,
                        tx.underlying_conid,
                        tx.symbol,
                        str(tx.amount),
                        tx.currency,
                        tx.description,
                        import_id,
                    ),
                )
                if cur.rowcount == 1:
                    cash_tx_inserted += 1
                else:
                    cash_tx_skipped += 1

        return ImportSummary(
            import_id=import_id,
            sha256=report.sha256,
            already_imported=False,
            account_ids=report.account_ids,
            positions_upserted=positions_upserted,
            trades_inserted=trades_inserted,
            trades_skipped=trades_skipped,
            cash_tx_inserted=cash_tx_inserted,
            cash_tx_skipped=cash_tx_skipped,
            warnings=report.warnings,
        )

    def get_latest_positions(self) -> list[PositionSnapshot]:
        """Return each sub-account's latest OpenPositions snapshot."""
        with self._connect() as conn:
            rows = conn.execute(
                """
                SELECT p.*
                FROM position_snapshots p
                INNER JOIN (
                    SELECT account_id, MAX(snapshot_date) AS max_date
                    FROM position_snapshots
                    GROUP BY account_id
                ) latest
                    ON p.account_id = latest.account_id
                   AND p.snapshot_date = latest.max_date
                ORDER BY p.underlying_symbol, p.asset_category, p.account_id, p.conid
                """
            ).fetchall()

        return [
            PositionSnapshot(
                snapshot_date=date.fromisoformat(row["snapshot_date"]),
                account_id=row["account_id"],
                asset_category=AssetCategory(row["asset_category"]),
                conid=row["conid"],
                underlying_conid=row["underlying_conid"],
                symbol=row["symbol"],
                underlying_symbol=row["underlying_symbol"],
                quantity=Decimal(row["quantity"]),
                cost_basis_money=Decimal(row["cost_basis_money"]),
                cost_basis_price=Decimal(row["cost_basis_price"]),
                mark_price=Decimal(row["mark_price"]),
                market_value=Decimal(row["market_value"]),
                fifo_pnl_unrealized=Decimal(row["fifo_pnl_unrealized"]),
                currency=row["currency"],
                put_call=row["put_call"],
                strike=Decimal(row["strike"]) if row["strike"] is not None else None,
                expiry=date.fromisoformat(row["expiry"]) if row["expiry"] is not None else None,
                multiplier=Decimal(row["multiplier"]),
            )
            for row in rows
        ]

    def list_trades(self, *, since_date: date | None = None) -> list[TradeRecord]:
        """Return stored trades, optionally filtered to trade_date >= since_date."""
        query = "SELECT * FROM trades"
        params: tuple[str, ...] = ()
        if since_date is not None:
            query += " WHERE trade_date >= ?"
            params = (since_date.isoformat(),)
        query += " ORDER BY trade_date ASC, trade_id ASC"

        with self._connect() as conn:
            rows = conn.execute(query, params).fetchall()

        return [
            TradeRecord(
                trade_id=row["trade_id"],
                account_id=row["account_id"],
                trade_date=date.fromisoformat(row["trade_date"]),
                settle_date=(
                    date.fromisoformat(row["settle_date"]) if row["settle_date"] else None
                ),
                asset_category=AssetCategory(row["asset_category"]),
                conid=row["conid"],
                underlying_conid=row["underlying_conid"],
                symbol=row["symbol"],
                underlying_symbol=row["underlying_symbol"],
                buy_sell=row["buy_sell"],
                open_close=row["open_close"],
                quantity=Decimal(row["quantity"]),
                trade_price=Decimal(row["trade_price"]),
                proceeds=Decimal(row["proceeds"]),
                ib_commission=Decimal(row["ib_commission"]),
                fifo_pnl_realized=Decimal(row["fifo_pnl_realized"]),
                notes=row["notes"],
                transaction_type=row["transaction_type"],
                currency=row["currency"],
            )
            for row in rows
        ]

    def list_cash_transactions(
        self,
        *,
        since_date: date | None = None,
    ) -> list[CashTransactionRecord]:
        """Return stored cash transactions, optionally filtered to report_date >= since_date."""
        query = "SELECT * FROM cash_transactions"
        params: tuple[str, ...] = ()
        if since_date is not None:
            query += " WHERE report_date >= ?"
            params = (since_date.isoformat(),)
        query += " ORDER BY report_date ASC, transaction_id ASC"

        with self._connect() as conn:
            rows = conn.execute(query, params).fetchall()

        return [
            CashTransactionRecord(
                transaction_id=row["transaction_id"],
                account_id=row["account_id"],
                report_date=date.fromisoformat(row["report_date"]),
                tx_type=row["tx_type"],
                conid=row["conid"],
                underlying_conid=row["underlying_conid"],
                symbol=row["symbol"],
                amount=Decimal(row["amount"]),
                currency=row["currency"],
                description=row["description"],
            )
            for row in rows
        ]

    def list_imports(self) -> list[ImportRecord]:
        """Return metadata for all imported XML batches in reverse chronological order."""
        with self._connect() as conn:
            rows = conn.execute(
                "SELECT * FROM raw_xml_imports ORDER BY import_id DESC"
            ).fetchall()

        return [
            ImportRecord(
                import_id=int(row["import_id"]),
                sha256=row["sha256"],
                source_type=ImportSourceType(row["source_type"]),
                imported_at=row["imported_at"],
                query_name=row["query_name"],
                statement_from=(
                    date.fromisoformat(row["statement_from"]) if row["statement_from"] else None
                ),
                statement_to=(
                    date.fromisoformat(row["statement_to"]) if row["statement_to"] else None
                ),
                file_path=row["file_path"],
                account_ids=tuple(json.loads(row["account_ids_json"])),
            )
            for row in rows
        ]

    def get_setting(self, key: str) -> str | None:
        with self._connect() as conn:
            row = conn.execute(
                "SELECT value FROM app_settings WHERE key = ?",
                (key,),
            ).fetchone()
        return str(row["value"]) if row is not None else None

    def set_setting(self, key: str, value: str) -> None:
        now_iso = datetime.now(UTC).isoformat()
        with self._connect() as conn:
            conn.execute(
                """
                INSERT INTO app_settings (key, value, updated_at)
                VALUES (?, ?, ?)
                ON CONFLICT(key) DO UPDATE SET
                    value = excluded.value,
                    updated_at = excluded.updated_at
                """,
                (key, value, now_iso),
            )
