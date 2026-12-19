"""Behavior tests for the merged cost basis and dilution engine."""

from __future__ import annotations

import sys
import time
import unittest
from datetime import date
from decimal import Decimal
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT / "src") not in sys.path:
    sys.path.insert(0, str(ROOT / "src"))

from ibkr_tracker.engine.cost_basis import compute_portfolio_cost_basis  # noqa: E402
from ibkr_tracker.models.domain import (  # noqa: E402
    AssetCategory,
    CashTransactionRecord,
    TradeRecord,
)
from ibkr_tracker.parser.flex_xml import parse_flex_xml_file  # noqa: E402

FIXTURE_XML = ROOT / "tests" / "fixtures" / "sample_u1_u2.xml"


class CostBasisEngineTest(unittest.TestCase):
    def test_merges_u1_u2_and_dilutes_without_double_counting_commission(self) -> None:
        report = parse_flex_xml_file(FIXTURE_XML)
        summary = compute_portfolio_cost_basis(
            report.positions,
            report.trades,
            report.cash_transactions,
            cutoff_date=date(2025, 1, 1),
        )

        self.assertEqual(len(summary.open_positions), 1)
        nvda = summary.open_positions[0]
        self.assertEqual(nvda.underlying_symbol, "NVDA")
        self.assertEqual(nvda.accounts, ("U0000001", "U0000002"))
        self.assertEqual(nvda.open_qty, Decimal("150"))
        self.assertEqual(nvda.direction, "LONG")
        self.assertEqual(nvda.book_cost_total, Decimal("17550.00"))
        self.assertEqual(nvda.book_unit_cost, Decimal("117.00"))

        # Stock realized = 499.00, option realized = 218.95 (assigned put is 0),
        # dividend = 10.00, tax = -1.00. Total offset = 726.95.
        self.assertEqual(nvda.stock_realized_pnl, Decimal("499.00"))
        self.assertEqual(nvda.option_realized_pnl, Decimal("218.95"))
        self.assertEqual(nvda.dividends, Decimal("10.00"))
        self.assertEqual(nvda.withholding_tax, Decimal("-1.00"))
        self.assertEqual(nvda.total_commissions, Decimal("-1.00"))
        self.assertEqual(nvda.net_dilution_offset, Decimal("726.95"))

        # Diluted cost must NOT subtract total_commissions (-1.00) a second time.
        self.assertEqual(nvda.diluted_total_cost, Decimal("16823.05"))
        self.assertEqual(nvda.open_options[0].conid, "700001")

        # AAPL has zero open position but realized PnL + dividend after cutoff.
        self.assertEqual(len(summary.closed_or_option_only), 1)
        aapl = summary.closed_or_option_only[0]
        self.assertEqual(aapl.underlying_symbol, "AAPL")
        self.assertEqual(aapl.direction, "FLAT")
        self.assertEqual(aapl.net_dilution_offset, Decimal("304.50"))

    def test_cutoff_date_excludes_earlier_events(self) -> None:
        report = parse_flex_xml_file(FIXTURE_XML)
        summary = compute_portfolio_cost_basis(
            report.positions,
            report.trades,
            report.cash_transactions,
            cutoff_date=date(2025, 3, 1),
        )

        nvda = summary.open_positions[0]
        # Jan stock trade (499.00) and Feb option trade (218.95) are excluded.
        self.assertEqual(nvda.stock_realized_pnl, Decimal("0"))
        self.assertEqual(nvda.option_realized_pnl, Decimal("0"))
        # Only March dividend (10.00) and tax (-1.00) remain.
        self.assertEqual(nvda.net_dilution_offset, Decimal("9.00"))
        self.assertEqual(nvda.diluted_total_cost, Decimal("17541.00"))
        # AAPL activity was all in February so it drops out completely.
        self.assertEqual(summary.closed_or_option_only, ())

    def test_account_level_cash_excluded_from_stock_dilution(self) -> None:
        report = parse_flex_xml_file(FIXTURE_XML)
        extra_cash = [
            *report.cash_transactions,
            CashTransactionRecord(
                transaction_id="900001",
                account_id="U0000001",
                report_date=date(2025, 3, 15),
                tx_type="Deposits/Withdrawals",
                conid=None,
                underlying_conid=None,
                symbol="",
                amount=Decimal("5000.00"),
                currency="USD",
                description="Wire deposit",
            ),
            CashTransactionRecord(
                transaction_id="900002",
                account_id="U0000001",
                report_date=date(2025, 3, 16),
                tx_type="Broker Interest Received",
                conid=None,
                underlying_conid=None,
                symbol="",
                amount=Decimal("12.34"),
                currency="USD",
                description="Credit interest",
            ),
            CashTransactionRecord(
                transaction_id="900003",
                account_id="U0000001",
                report_date=date(2025, 3, 17),
                tx_type="Other Fees",
                conid=None,
                underlying_conid=None,
                symbol="",
                amount=Decimal("-10.00"),
                currency="USD",
                description="Market data fee",
            ),
            CashTransactionRecord(
                transaction_id="900004",
                account_id="U0000001",
                report_date=date(2025, 3, 18),
                tx_type="Payment In Lieu Of Dividends",
                conid="4815747",
                underlying_conid="4815747",
                symbol="NVDA",
                amount=Decimal("3.00"),
                currency="USD",
                description="PIL dividend",
            ),
        ]
        summary = compute_portfolio_cost_basis(
            report.positions,
            report.trades,
            extra_cash,
            cutoff_date=date(2025, 1, 1),
        )
        nvda = summary.open_positions[0]
        self.assertEqual(nvda.dividends, Decimal("13.00"))
        self.assertEqual(summary.account_level_deposits, Decimal("5000.00"))
        self.assertEqual(summary.account_level_interest, Decimal("12.34"))
        self.assertEqual(summary.account_level_fees, Decimal("-10.00"))

    def test_negative_diluted_unit_cost_when_profits_exceed_principal(self) -> None:
        report = parse_flex_xml_file(FIXTURE_XML)
        huge_profit = TradeRecord(
            trade_id="999999",
            account_id="U0000001",
            trade_date=date(2025, 3, 25),
            settle_date=date(2025, 3, 26),
            asset_category=AssetCategory.OPT,
            conid="799999",
            underlying_conid="4815747",
            symbol="NVDA 250325C100",
            underlying_symbol="NVDA",
            buy_sell="BUY",
            open_close="C",
            quantity=Decimal("1"),
            trade_price=Decimal("0"),
            proceeds=Decimal("0"),
            ib_commission=Decimal("0"),
            fifo_pnl_realized=Decimal("20000.00"),
            notes="C",
            transaction_type="ExchTrade",
            currency="USD",
        )
        summary = compute_portfolio_cost_basis(
            report.positions,
            [*report.trades, huge_profit],
            report.cash_transactions,
            cutoff_date=date(2025, 1, 1),
        )
        nvda = summary.open_positions[0]
        self.assertLess(nvda.diluted_total_cost, Decimal("0"))
        self.assertLess(nvda.diluted_unit_cost or Decimal("0"), Decimal("0"))

    def test_performance_ten_thousand_trades(self) -> None:
        trades = [
            TradeRecord(
                trade_id=f"T{i}",
                account_id="U0000001",
                trade_date=date(2025, 1, 1),
                settle_date=None,
                asset_category=AssetCategory.STK,
                conid="4815747",
                underlying_conid="4815747",
                symbol="NVDA",
                underlying_symbol="NVDA",
                buy_sell="SELL",
                open_close="C",
                quantity=Decimal("-1"),
                trade_price=Decimal("100"),
                proceeds=Decimal("100"),
                ib_commission=Decimal("-0.35"),
                fifo_pnl_realized=Decimal("1.00"),
                notes="",
                transaction_type="ExchTrade",
                currency="USD",
            )
            for i in range(10_000)
        ]
        start = time.perf_counter()
        summary = compute_portfolio_cost_basis([], trades, [], cutoff_date=date(2025, 1, 1))
        elapsed_ms = (time.perf_counter() - start) * 1000
        self.assertEqual(summary.total_stock_realized_pnl, Decimal("10000.00"))
        self.assertLess(elapsed_ms, 500.0)


if __name__ == "__main__":
    unittest.main()
