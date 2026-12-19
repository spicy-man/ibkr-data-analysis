"""Pure daily calendar rollup and per-symbol ledger timeline builders."""

from __future__ import annotations

from collections import defaultdict
from collections.abc import Sequence
from dataclasses import dataclass, field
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


@dataclass(slots=True)
class _DayBucket:
    trade_count: int = 0
    stock_realized_pnl: Decimal = ZERO
    option_realized_pnl: Decimal = ZERO
    commissions: Decimal = ZERO
    dividends: Decimal = ZERO
    withholding_tax: Decimal = ZERO
    other_fees: Decimal = ZERO
    interest: Decimal = ZERO
    deposits_withdrawals: Decimal = ZERO
    symbols: set[str] = field(default_factory=set)


def build_daily_calendar(
    trades: Sequence[TradeRecord],
    cash_transactions: Sequence[CashTransactionRecord],
    *,
    cutoff_date: date | None = None,
) -> tuple[DailyCalendarEntry, ...]:
    """Roll up daily realized PnL, commissions, dividends, taxes, fees, and interest."""
    buckets: dict[date, _DayBucket] = defaultdict(_DayBucket)

    for trd in trades:
        if cutoff_date is not None and trd.trade_date < cutoff_date:
            continue
        bucket = buckets[trd.trade_date]
        bucket.trade_count += 1
        bucket.commissions += trd.ib_commission
        if trd.asset_category is AssetCategory.STK:
            bucket.stock_realized_pnl += trd.fifo_pnl_realized
        else:
            bucket.option_realized_pnl += trd.fifo_pnl_realized
        bucket.symbols.add(trd.underlying_symbol)

    for tx in cash_transactions:
        if cutoff_date is not None and tx.report_date < cutoff_date:
            continue
        bucket = buckets[tx.report_date]
        if tx.tx_type in DIVIDEND_CASH_TYPES:
            bucket.dividends += tx.amount
        elif tx.tx_type in WITHHOLDING_TAX_TYPES:
            bucket.withholding_tax += tx.amount
        elif tx.tx_type in OTHER_FEE_TYPES:
            bucket.other_fees += tx.amount
        elif tx.tx_type in INTEREST_TYPES:
            bucket.interest += tx.amount
        elif tx.tx_type in DEPOSIT_WITHDRAWAL_TYPES:
            bucket.deposits_withdrawals += tx.amount
        if tx.symbol:
            bucket.symbols.add(tx.symbol)

    return tuple(
        DailyCalendarEntry(
            event_date=event_date,
            trade_count=bucket.trade_count,
            stock_realized_pnl=bucket.stock_realized_pnl,
            option_realized_pnl=bucket.option_realized_pnl,
            commissions=bucket.commissions,
            dividends=bucket.dividends,
            withholding_tax=bucket.withholding_tax,
            other_fees=bucket.other_fees,
            interest=bucket.interest,
            deposits_withdrawals=bucket.deposits_withdrawals,
            symbols=tuple(sorted(bucket.symbols)),
        )
        for event_date, bucket in sorted(buckets.items(), key=lambda item: item[0], reverse=True)
    )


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
