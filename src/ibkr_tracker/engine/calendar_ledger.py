"""Pure daily calendar rollup and per-symbol ledger timeline builders."""

from __future__ import annotations

from collections import defaultdict
from collections.abc import Sequence
from dataclasses import dataclass
from datetime import date
from decimal import Decimal

from ibkr_tracker.engine.cost_basis import (
    DEPOSIT_WITHDRAWAL_TYPES,
    DIVIDEND_CASH_TYPES,
    INTEREST_TYPES,
    OTHER_FEE_TYPES,
    WITHHOLDING_TAX_TYPES,
    ZERO,
)
from ibkr_tracker.models.domain import AssetCategory, CashTransactionRecord, TradeRecord


@dataclass(frozen=True, slots=True)
class DailyCalendarEntry:
    """Aggregated portfolio activity for a single calendar date."""

    event_date: date
    trade_count: int
    stock_realized_pnl: Decimal
    option_realized_pnl: Decimal
    commissions: Decimal
    dividends: Decimal
    withholding_tax: Decimal
    other_fees: Decimal
    interest: Decimal
    deposits_withdrawals: Decimal
    symbols: tuple[str, ...]


@dataclass(frozen=True, slots=True)
class SymbolLedgerEvent:
    """Unified chronological event row for per-symbol drill-down."""

    event_date: date
    event_id: str
    account_id: str
    source: str
    category: str
    symbol: str
    description: str
    quantity: Decimal | None
    price: Decimal | None
    commission: Decimal
    realized_pnl_or_cash: Decimal
    notes: str


def build_daily_calendar(
    trades: Sequence[TradeRecord],
    cash_transactions: Sequence[CashTransactionRecord],
    *,
    cutoff_date: date | None = None,
) -> tuple[DailyCalendarEntry, ...]:
    """Roll up daily realized PnL, commissions, dividends, taxes, fees, and interest."""
    buckets: dict[date, dict[str, Decimal | int | set[str]]] = defaultdict(
        lambda: {
            "trade_count": 0,
            "stock_realized_pnl": ZERO,
            "option_realized_pnl": ZERO,
            "commissions": ZERO,
            "dividends": ZERO,
            "withholding_tax": ZERO,
            "other_fees": ZERO,
            "interest": ZERO,
            "deposits_withdrawals": ZERO,
            "symbols": set(),
        }
    )

    for trd in trades:
        if cutoff_date is not None and trd.trade_date < cutoff_date:
            continue
        b = buckets[trd.trade_date]
        b["trade_count"] = int(b["trade_count"]) + 1  # type: ignore[arg-type]
        b["commissions"] = Decimal(str(b["commissions"])) + trd.ib_commission
        if trd.asset_category is AssetCategory.STK:
            b["stock_realized_pnl"] = (
                Decimal(str(b["stock_realized_pnl"])) + trd.fifo_pnl_realized
            )
        else:
            b["option_realized_pnl"] = (
                Decimal(str(b["option_realized_pnl"])) + trd.fifo_pnl_realized
            )
        syms = b["symbols"]
        assert isinstance(syms, set)
        syms.add(trd.underlying_symbol)

    for tx in cash_transactions:
        if cutoff_date is not None and tx.report_date < cutoff_date:
            continue
        b = buckets[tx.report_date]
        if tx.tx_type in DIVIDEND_CASH_TYPES:
            b["dividends"] = Decimal(str(b["dividends"])) + tx.amount
        elif tx.tx_type in WITHHOLDING_TAX_TYPES:
            b["withholding_tax"] = Decimal(str(b["withholding_tax"])) + tx.amount
        elif tx.tx_type in OTHER_FEE_TYPES:
            b["other_fees"] = Decimal(str(b["other_fees"])) + tx.amount
        elif tx.tx_type in INTEREST_TYPES:
            b["interest"] = Decimal(str(b["interest"])) + tx.amount
        elif tx.tx_type in DEPOSIT_WITHDRAWAL_TYPES:
            b["deposits_withdrawals"] = Decimal(str(b["deposits_withdrawals"])) + tx.amount
        if tx.symbol:
            syms = b["symbols"]
            assert isinstance(syms, set)
            syms.add(tx.symbol)

    entries: list[DailyCalendarEntry] = []
    for event_date in sorted(buckets.keys(), reverse=True):
        b = buckets[event_date]
        syms = b["symbols"]
        assert isinstance(syms, set)
        entries.append(
            DailyCalendarEntry(
                event_date=event_date,
                trade_count=int(b["trade_count"]),  # type: ignore[arg-type]
                stock_realized_pnl=Decimal(str(b["stock_realized_pnl"])),
                option_realized_pnl=Decimal(str(b["option_realized_pnl"])),
                commissions=Decimal(str(b["commissions"])),
                dividends=Decimal(str(b["dividends"])),
                withholding_tax=Decimal(str(b["withholding_tax"])),
                other_fees=Decimal(str(b["other_fees"])),
                interest=Decimal(str(b["interest"])),
                deposits_withdrawals=Decimal(str(b["deposits_withdrawals"])),
                symbols=tuple(sorted(syms)),
            )
        )
    return tuple(entries)


def build_symbol_ledger(
    underlying_conid: str,
    trades: Sequence[TradeRecord],
    cash_transactions: Sequence[CashTransactionRecord],
    *,
    cutoff_date: date | None = None,
) -> tuple[SymbolLedgerEvent, ...]:
    """Return a reverse-chronological event ledger for a single underlying_conid."""
    events: list[SymbolLedgerEvent] = []

    for trd in trades:
        if trd.underlying_conid != underlying_conid:
            continue
        if cutoff_date is not None and trd.trade_date < cutoff_date:
            continue
        action = f"{trd.buy_sell} {trd.open_close}".strip()
        events.append(
            SymbolLedgerEvent(
                event_date=trd.trade_date,
                event_id=trd.trade_id,
                account_id=trd.account_id,
                source="TRADE",
                category=trd.asset_category.value,
                symbol=trd.symbol,
                description=f"{action} ({trd.transaction_type})".strip(),
                quantity=trd.quantity,
                price=trd.trade_price,
                commission=trd.ib_commission,
                realized_pnl_or_cash=trd.fifo_pnl_realized,
                notes=trd.notes,
            )
        )

    allowed_cash_types = DIVIDEND_CASH_TYPES | WITHHOLDING_TAX_TYPES | OTHER_FEE_TYPES
    for tx in cash_transactions:
        if tx.underlying_conid != underlying_conid:
            continue
        if tx.tx_type not in allowed_cash_types:
            continue
        if cutoff_date is not None and tx.report_date < cutoff_date:
            continue
        events.append(
            SymbolLedgerEvent(
                event_date=tx.report_date,
                event_id=tx.transaction_id,
                account_id=tx.account_id,
                source="CASH",
                category=tx.tx_type,
                symbol=tx.symbol,
                description=tx.description,
                quantity=None,
                price=None,
                commission=ZERO,
                realized_pnl_or_cash=tx.amount,
                notes="",
            )
        )

    events.sort(key=lambda e: (e.event_date, e.event_id), reverse=True)
    return tuple(events)
