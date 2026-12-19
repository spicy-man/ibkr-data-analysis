"""Pure merged cost basis and dilution calculation engine (U1 + U2, USD-only)."""

from __future__ import annotations

from collections import defaultdict
from collections.abc import Sequence
from dataclasses import dataclass
from datetime import date
from decimal import Decimal

from ibkr_tracker.models.domain import (
    AssetCategory,
    CashTransactionRecord,
    PositionSnapshot,
    TradeRecord,
)

ZERO = Decimal("0")

DIVIDEND_CASH_TYPES = frozenset({"Dividends", "Payment In Lieu Of Dividends"})
WITHHOLDING_TAX_TYPES = frozenset({"Withholding Tax"})
OTHER_FEE_TYPES = frozenset({"Other Fees"})
INTEREST_TYPES = frozenset({"Broker Interest Received", "Broker Interest Paid"})
DEPOSIT_WITHDRAWAL_TYPES = frozenset({"Deposits/Withdrawals"})


@dataclass(frozen=True, slots=True)
class MergedPositionRow:
    """Merged multi-account position and diluted cost basis for one underlying_conid."""

    underlying_conid: str
    underlying_symbol: str
    accounts: tuple[str, ...]
    open_qty: Decimal
    direction: str
    book_cost_total: Decimal
    book_unit_cost: Decimal | None
    mark_price: Decimal | None
    market_value: Decimal
    unrealized_pnl: Decimal
    stock_realized_pnl: Decimal
    option_realized_pnl: Decimal
    dividends: Decimal
    withholding_tax: Decimal
    stock_other_fees: Decimal
    total_commissions: Decimal
    net_dilution_offset: Decimal
    diluted_total_cost: Decimal
    diluted_unit_cost: Decimal | None
    open_options: tuple[PositionSnapshot, ...]
    trade_count: int
    cash_event_count: int


@dataclass(frozen=True, slots=True)
class PortfolioSummary:
    """Aggregated portfolio view across all merged underlyings for a given cutoff_date."""

    cutoff_date: date | None
    as_of_date: date | None
    open_positions: tuple[MergedPositionRow, ...]
    closed_or_option_only: tuple[MergedPositionRow, ...]
    total_book_cost: Decimal
    total_market_value: Decimal
    total_unrealized_pnl: Decimal
    total_stock_realized_pnl: Decimal
    total_option_realized_pnl: Decimal
    total_dividends: Decimal
    total_withholding_tax: Decimal
    total_stock_other_fees: Decimal
    total_diluted_cost: Decimal
    account_level_fees: Decimal
    account_level_interest: Decimal
    account_level_deposits: Decimal


def _classify_direction(open_qty: Decimal) -> str:
    if open_qty > ZERO:
        return "LONG"
    if open_qty < ZERO:
        return "SHORT"
    return "FLAT"


def compute_portfolio_cost_basis(
    positions: Sequence[PositionSnapshot],
    trades: Sequence[TradeRecord],
    cash_transactions: Sequence[CashTransactionRecord],
    *,
    cutoff_date: date | None = None,
) -> PortfolioSummary:
    """Merge U1+U2 positions by underlying_conid and compute diluted cost basis.

    Invariants enforced here:
    1. Only trades with ``trade_date >= cutoff_date`` and cash events with
       ``report_date >= cutoff_date`` contribute to dilution (when cutoff_date is set).
    2. ``fifo_pnl_realized`` already reflects closing commissions, and ``cost_basis_money``
       already reflects opening commissions. ``total_commissions`` is returned for display
       only and is NEVER subtracted again from ``diluted_total_cost``.
    3. Account-level cash transactions without ``underlying_conid`` (or of types
       ``Deposits/Withdrawals`` / ``Broker Interest``) are kept separate from stock dilution.
    """
    stock_positions_by_uid: dict[str, list[PositionSnapshot]] = defaultdict(list)
    option_positions_by_uid: dict[str, list[PositionSnapshot]] = defaultdict(list)
    symbol_by_uid: dict[str, str] = {}
    accounts_by_uid: dict[str, set[str]] = defaultdict(set)
    as_of_date: date | None = None

    for pos in positions:
        if as_of_date is None or pos.snapshot_date > as_of_date:
            as_of_date = pos.snapshot_date
        uid = pos.underlying_conid
        symbol_by_uid[uid] = pos.underlying_symbol
        accounts_by_uid[uid].add(pos.account_id)
        if pos.asset_category is AssetCategory.STK:
            stock_positions_by_uid[uid].append(pos)
        else:
            option_positions_by_uid[uid].append(pos)

    stock_realized_by_uid: dict[str, Decimal] = defaultdict(lambda: ZERO)
    option_realized_by_uid: dict[str, Decimal] = defaultdict(lambda: ZERO)
    commissions_by_uid: dict[str, Decimal] = defaultdict(lambda: ZERO)
    trade_count_by_uid: dict[str, int] = defaultdict(int)

    for trd in trades:
        if cutoff_date is not None and trd.trade_date < cutoff_date:
            continue
        uid = trd.underlying_conid
        symbol_by_uid.setdefault(uid, trd.underlying_symbol)
        accounts_by_uid[uid].add(trd.account_id)
        trade_count_by_uid[uid] += 1
        commissions_by_uid[uid] += trd.ib_commission
        if trd.asset_category is AssetCategory.STK:
            stock_realized_by_uid[uid] += trd.fifo_pnl_realized
        else:
            option_realized_by_uid[uid] += trd.fifo_pnl_realized

    dividends_by_uid: dict[str, Decimal] = defaultdict(lambda: ZERO)
    withholding_by_uid: dict[str, Decimal] = defaultdict(lambda: ZERO)
    stock_fees_by_uid: dict[str, Decimal] = defaultdict(lambda: ZERO)
    cash_count_by_uid: dict[str, int] = defaultdict(int)

    account_level_fees = ZERO
    account_level_interest = ZERO
    account_level_deposits = ZERO

    for tx in cash_transactions:
        if cutoff_date is not None and tx.report_date < cutoff_date:
            continue

        if tx.tx_type in INTEREST_TYPES:
            account_level_interest += tx.amount
            continue
        if tx.tx_type in DEPOSIT_WITHDRAWAL_TYPES:
            account_level_deposits += tx.amount
            continue

        tx_uid = tx.underlying_conid
        if not tx_uid:
            if tx.tx_type in OTHER_FEE_TYPES:
                account_level_fees += tx.amount
            continue

        if tx.tx_type in DIVIDEND_CASH_TYPES:
            symbol_by_uid.setdefault(tx_uid, tx.symbol)
            accounts_by_uid[tx_uid].add(tx.account_id)
            dividends_by_uid[tx_uid] += tx.amount
            cash_count_by_uid[tx_uid] += 1
        elif tx.tx_type in WITHHOLDING_TAX_TYPES:
            symbol_by_uid.setdefault(tx_uid, tx.symbol)
            accounts_by_uid[tx_uid].add(tx.account_id)
            withholding_by_uid[tx_uid] += tx.amount
            cash_count_by_uid[tx_uid] += 1
        elif tx.tx_type in OTHER_FEE_TYPES:
            symbol_by_uid.setdefault(tx_uid, tx.symbol)
            accounts_by_uid[tx_uid].add(tx.account_id)
            stock_fees_by_uid[tx_uid] += tx.amount
            cash_count_by_uid[tx_uid] += 1

    all_uids = (
        set(stock_positions_by_uid)
        | set(option_positions_by_uid)
        | set(trade_count_by_uid)
        | set(cash_count_by_uid)
    )

    open_rows: list[MergedPositionRow] = []
    closed_rows: list[MergedPositionRow] = []

    for uid in all_uids:
        stk_list = stock_positions_by_uid.get(uid, [])
        opt_list = tuple(
            sorted(
                option_positions_by_uid.get(uid, []),
                key=lambda p: (
                    p.expiry.isoformat() if p.expiry else "",
                    p.put_call or "",
                    p.strike or ZERO,
                    p.account_id,
                ),
            )
        )

        open_qty = sum((p.quantity for p in stk_list), ZERO)
        book_cost_total = sum((p.cost_basis_money for p in stk_list), ZERO)
        market_value = sum((p.market_value for p in stk_list), ZERO)
        unrealized_pnl = sum((p.fifo_pnl_unrealized for p in stk_list), ZERO)

        mark_price: Decimal | None = None
        if stk_list:
            latest_stk = max(stk_list, key=lambda p: p.snapshot_date)
            mark_price = latest_stk.mark_price

        abs_qty = abs(open_qty)
        book_unit_cost = (book_cost_total / abs_qty) if abs_qty > ZERO else None

        stock_realized = stock_realized_by_uid[uid]
        option_realized = option_realized_by_uid[uid]
        dividends = dividends_by_uid[uid]
        withholding = withholding_by_uid[uid]
        stock_fees = stock_fees_by_uid[uid]
        commissions = commissions_by_uid[uid]

        net_dilution_offset = (
            stock_realized + option_realized + dividends + withholding + stock_fees
        )
        diluted_total_cost = book_cost_total - net_dilution_offset
        diluted_unit_cost = (diluted_total_cost / abs_qty) if abs_qty > ZERO else None

        row = MergedPositionRow(
            underlying_conid=uid,
            underlying_symbol=symbol_by_uid.get(uid, uid),
            accounts=tuple(sorted(accounts_by_uid[uid])),
            open_qty=open_qty,
            direction=_classify_direction(open_qty),
            book_cost_total=book_cost_total,
            book_unit_cost=book_unit_cost,
            mark_price=mark_price,
            market_value=market_value,
            unrealized_pnl=unrealized_pnl,
            stock_realized_pnl=stock_realized,
            option_realized_pnl=option_realized,
            dividends=dividends,
            withholding_tax=withholding,
            stock_other_fees=stock_fees,
            total_commissions=commissions,
            net_dilution_offset=net_dilution_offset,
            diluted_total_cost=diluted_total_cost,
            diluted_unit_cost=diluted_unit_cost,
            open_options=opt_list,
            trade_count=trade_count_by_uid[uid],
            cash_event_count=cash_count_by_uid[uid],
        )

        if open_qty != ZERO:
            open_rows.append(row)
        elif (
            opt_list
            or stock_realized != ZERO
            or option_realized != ZERO
            or dividends != ZERO
            or withholding != ZERO
            or stock_fees != ZERO
        ):
            closed_rows.append(row)

    open_rows.sort(key=lambda r: (abs(r.market_value), r.underlying_symbol), reverse=True)
    closed_rows.sort(key=lambda r: abs(r.net_dilution_offset), reverse=True)

    return PortfolioSummary(
        cutoff_date=cutoff_date,
        as_of_date=as_of_date,
        open_positions=tuple(open_rows),
        closed_or_option_only=tuple(closed_rows),
        total_book_cost=sum((r.book_cost_total for r in open_rows), ZERO),
        total_market_value=sum((r.market_value for r in open_rows), ZERO),
        total_unrealized_pnl=sum((r.unrealized_pnl for r in open_rows), ZERO),
        total_stock_realized_pnl=sum(
            (r.stock_realized_pnl for r in open_rows + closed_rows), ZERO
        ),
        total_option_realized_pnl=sum(
            (r.option_realized_pnl for r in open_rows + closed_rows), ZERO
        ),
        total_dividends=sum((r.dividends for r in open_rows + closed_rows), ZERO),
        total_withholding_tax=sum((r.withholding_tax for r in open_rows + closed_rows), ZERO),
        total_stock_other_fees=sum((r.stock_other_fees for r in open_rows + closed_rows), ZERO),
        total_diluted_cost=sum((r.diluted_total_cost for r in open_rows), ZERO),
        account_level_fees=account_level_fees,
        account_level_interest=account_level_interest,
        account_level_deposits=account_level_deposits,
    )
