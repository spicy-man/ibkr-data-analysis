"""Immutable, strictly typed domain models for IBKR portfolio accounting."""

from __future__ import annotations

from dataclasses import dataclass
from datetime import date
from decimal import Decimal
from enum import StrEnum


class AssetCategory(StrEnum):
    """Supported US equity market asset categories."""

    STK = "STK"
    OPT = "OPT"


class ImportSourceType(StrEnum):
    """Origin of an imported Flex Query XML payload."""

    MANUAL_FILE = "manual_file"
    FLEX_API = "flex_api"


@dataclass(frozen=True, slots=True)
class ParsedWarning:
    """Explicit quarantine notice for skipped or non-USD rows at the parser boundary."""

    account_id: str
    section: str
    reason: str
    symbol: str | None = None
    currency: str | None = None
    raw_id: str | None = None


@dataclass(frozen=True, slots=True)
class PositionSnapshot:
    """Single account open position snapshot from IBKR OpenPositions."""

    snapshot_date: date
    account_id: str
    asset_category: AssetCategory
    conid: str
    underlying_conid: str
    symbol: str
    underlying_symbol: str
    quantity: Decimal
    cost_basis_money: Decimal
    cost_basis_price: Decimal
    mark_price: Decimal
    market_value: Decimal
    fifo_pnl_unrealized: Decimal
    currency: str
    put_call: str | None = None
    strike: Decimal | None = None
    expiry: date | None = None
    multiplier: Decimal = Decimal("1")


@dataclass(frozen=True, slots=True)
class TradeRecord:
    """Single execution trade from IBKR Trades section."""

    trade_id: str
    account_id: str
    trade_date: date
    settle_date: date | None
    asset_category: AssetCategory
    conid: str
    underlying_conid: str
    symbol: str
    underlying_symbol: str
    buy_sell: str
    open_close: str
    quantity: Decimal
    trade_price: Decimal
    proceeds: Decimal
    ib_commission: Decimal
    fifo_pnl_realized: Decimal
    notes: str
    transaction_type: str
    currency: str


@dataclass(frozen=True, slots=True)
class CashTransactionRecord:
    """Single cash event (dividend, withholding tax, fee) from IBKR CashTransactions."""

    transaction_id: str
    account_id: str
    report_date: date
    tx_type: str
    conid: str | None
    underlying_conid: str | None
    symbol: str
    amount: Decimal
    currency: str
    description: str


@dataclass(frozen=True, slots=True)
class ParsedFlexReport:
    """Validated output of parsing a single IBKR Flex Query XML document."""

    sha256: str
    query_name: str
    generated_at: str
    account_ids: tuple[str, ...]
    statement_from: date | None
    statement_to: date | None
    positions: tuple[PositionSnapshot, ...]
    trades: tuple[TradeRecord, ...]
    cash_transactions: tuple[CashTransactionRecord, ...]
    warnings: tuple[ParsedWarning, ...]


@dataclass(frozen=True, slots=True)
class ImportSummary:
    """Idempotent persistence summary returned after importing one XML document."""

    import_id: int
    sha256: str
    already_imported: bool
    account_ids: tuple[str, ...]
    positions_upserted: int
    trades_inserted: int
    trades_skipped: int
    cash_tx_inserted: int
    cash_tx_skipped: int
    warnings: tuple[ParsedWarning, ...]


@dataclass(frozen=True, slots=True)
class ImportRecord:
    """Metadata row for a previously imported Flex XML document."""

    import_id: int
    sha256: str
    source_type: ImportSourceType
    imported_at: str
    query_name: str
    statement_from: date | None
    statement_to: date | None
    file_path: str | None
    account_ids: tuple[str, ...]
