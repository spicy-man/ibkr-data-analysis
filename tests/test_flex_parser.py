"""Behavior tests for IBKR Flex Query XML boundary parser."""

from __future__ import annotations

import sys
import unittest
from datetime import date
from decimal import Decimal
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT / "src") not in sys.path:
    sys.path.insert(0, str(ROOT / "src"))

from ibkr_tracker.models.domain import AssetCategory  # noqa: E402
from ibkr_tracker.parser.flex_xml import (  # noqa: E402
    FlexParseError,
    parse_flex_xml,
    parse_flex_xml_file,
)

FIXTURE_XML = ROOT / "tests" / "fixtures" / "sample_u1_u2.xml"


class FlexXmlParserTest(unittest.TestCase):
    def test_parses_multi_account_positions_trades_and_cash(self) -> None:
        report = parse_flex_xml_file(FIXTURE_XML)

        self.assertEqual(report.account_ids, ("U0000001", "U0000002"))
        self.assertEqual(report.statement_from, date(2025, 1, 1))
        self.assertEqual(report.statement_to, date(2025, 3, 31))

        # 3 USD positions (U1 NVDA STK, U1 NVDA OPT, U2 NVDA STK); HKD 0700 is quarantined.
        self.assertEqual(len(report.positions), 3)
        opt_positions = [p for p in report.positions if p.asset_category is AssetCategory.OPT]
        self.assertEqual(len(opt_positions), 1)
        self.assertEqual(opt_positions[0].underlying_conid, "4815747")
        self.assertEqual(opt_positions[0].underlying_symbol, "NVDA")
        self.assertEqual(opt_positions[0].strike, Decimal("140"))
        self.assertEqual(opt_positions[0].expiry, date(2025, 4, 17))

        # 4 execution trades; SYMBOL_SUMMARY row is skipped.
        self.assertEqual(len(report.trades), 4)
        trade_ids = {t.trade_id for t in report.trades}
        self.assertEqual(trade_ids, {"100001", "100002", "100003", "100004"})

        # Assigned Put keeps notes="A" and realized PnL 0.
        assigned = next(t for t in report.trades if t.trade_id == "100003")
        self.assertEqual(assigned.notes, "A")
        self.assertEqual(assigned.fifo_pnl_realized, Decimal("0"))
        self.assertEqual(assigned.underlying_conid, "4815747")

        # 4 detail cash rows; SUMMARY row is skipped.
        self.assertEqual(len(report.cash_transactions), 4)
        self.assertEqual(
            {tx.transaction_id for tx in report.cash_transactions},
            {"200001", "200002", "200003", "200004"},
        )

        # Non-USD HKD row produces an explicit quarantine warning.
        self.assertEqual(len(report.warnings), 1)
        self.assertEqual(report.warnings[0].currency, "HKD")
        self.assertEqual(report.warnings[0].symbol, "0700")

    def test_rejects_malformed_or_non_flex_xml(self) -> None:
        with self.assertRaises(FlexParseError):
            parse_flex_xml(b"")
        with self.assertRaises(FlexParseError):
            parse_flex_xml(b"<NotFlex></NotFlex>")
        with self.assertRaises(FlexParseError):
            parse_flex_xml(b"<FlexQueryResponse><broken")

    def test_rejects_option_missing_underlying_conid(self) -> None:
        bad_opt_path = ROOT / "tests" / "fixtures" / "bad_opt_missing_underlying.xml"
        with self.assertRaises(FlexParseError):
            parse_flex_xml_file(bad_opt_path)


if __name__ == "__main__":
    unittest.main()
