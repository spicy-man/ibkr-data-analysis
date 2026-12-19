"""Behavior tests for daily calendar rollup and per-symbol ledger builders."""

from __future__ import annotations

import sys
import unittest
from datetime import date
from decimal import Decimal
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT / "src") not in sys.path:
    sys.path.insert(0, str(ROOT / "src"))

from ibkr_tracker.engine.calendar_ledger import (  # noqa: E402
    build_daily_calendar,
    build_symbol_ledger,
)
from ibkr_tracker.parser.flex_xml import parse_flex_xml_file  # noqa: E402

FIXTURE_XML = ROOT / "tests" / "fixtures" / "sample_u1_u2.xml"


class CalendarLedgerTest(unittest.TestCase):
    def test_daily_calendar_rolls_up_descending(self) -> None:
        report = parse_flex_xml_file(FIXTURE_XML)
        calendar = build_daily_calendar(
            report.trades,
            report.cash_transactions,
            cutoff_date=date(2025, 1, 1),
        )
        self.assertEqual(
            [e.event_date for e in calendar],
            [
                date(2025, 3, 21),
                date(2025, 3, 10),
                date(2025, 2, 21),
                date(2025, 2, 15),
                date(2025, 2, 10),
                date(2025, 1, 15),
            ],
        )
        march_10 = next(e for e in calendar if e.event_date == date(2025, 3, 10))
        self.assertEqual(march_10.dividends, Decimal("10.00"))
        self.assertEqual(march_10.withholding_tax, Decimal("-1.00"))

        feb_21 = next(e for e in calendar if e.event_date == date(2025, 2, 21))
        self.assertEqual(feb_21.option_realized_pnl, Decimal("218.95"))

    def test_symbol_ledger_filters_by_underlying_and_cutoff(self) -> None:
        report = parse_flex_xml_file(FIXTURE_XML)
        events = build_symbol_ledger(
            "4815747",
            report.trades,
            report.cash_transactions,
            cutoff_date=date(2025, 2, 1),
        )
        # Excludes Jan 15 trade (100001) and all AAPL rows.
        self.assertEqual(
            [e.event_id for e in events],
            ["100003", "200002", "200001", "100002"],
        )


if __name__ == "__main__":
    unittest.main()
