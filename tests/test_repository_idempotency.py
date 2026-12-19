"""Idempotency and persistence tests for SQLiteRepository."""

from __future__ import annotations

import sys
import tempfile
import unittest
from datetime import date
from decimal import Decimal
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT / "src") not in sys.path:
    sys.path.insert(0, str(ROOT / "src"))

from ibkr_tracker.db.repository import SQLiteRepository  # noqa: E402
from ibkr_tracker.models.domain import ImportSourceType  # noqa: E402

FIXTURE_XML = ROOT / "tests" / "fixtures" / "sample_u1_u2.xml"


class SQLiteRepositoryIdempotencyTest(unittest.TestCase):
    def test_reimporting_identical_xml_is_idempotent(self) -> None:
        xml_bytes = FIXTURE_XML.read_bytes()
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            repo = SQLiteRepository(
                db_path=tmp_path / "ibkr.db",
                archive_dir=tmp_path / "raw_xml",
            )

            first = repo.import_flex_xml(xml_bytes, source_type=ImportSourceType.MANUAL_FILE)
            self.assertFalse(first.already_imported)
            self.assertEqual(first.positions_upserted, 3)
            self.assertEqual(first.trades_inserted, 4)
            self.assertEqual(first.cash_tx_inserted, 4)

            second = repo.import_flex_xml(xml_bytes, source_type=ImportSourceType.MANUAL_FILE)
            self.assertTrue(second.already_imported)
            self.assertEqual(second.import_id, first.import_id)
            self.assertEqual(second.trades_inserted, 0)
            self.assertEqual(second.trades_skipped, 4)
            self.assertEqual(second.cash_tx_inserted, 0)
            self.assertEqual(second.cash_tx_skipped, 4)

            self.assertEqual(len(repo.list_imports()), 1)
            self.assertEqual(len(repo.get_latest_positions()), 3)
            self.assertEqual(len(repo.list_trades()), 4)
            self.assertEqual(len(repo.list_cash_transactions()), 4)

    def test_overlapping_date_range_xml_deduplicates_trades_and_cash(self) -> None:
        first_xml = FIXTURE_XML.read_bytes()
        overlapping_xml = (ROOT / "tests" / "fixtures" / "sample_u1_overlap.xml").read_bytes()

        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            repo = SQLiteRepository(db_path=tmp_path / "ibkr.db")
            repo.import_flex_xml(first_xml, source_type=ImportSourceType.MANUAL_FILE)
            second = repo.import_flex_xml(overlapping_xml, source_type=ImportSourceType.FLEX_API)

            self.assertFalse(second.already_imported)
            # trade 100003 skipped, trade 100009 inserted
            self.assertEqual(second.trades_inserted, 1)
            self.assertEqual(second.trades_skipped, 1)
            # cash tx 200001 skipped
            self.assertEqual(second.cash_tx_inserted, 0)
            self.assertEqual(second.cash_tx_skipped, 1)

            all_trades = repo.list_trades()
            self.assertEqual(len(all_trades), 5)
            total_realized = sum((t.fifo_pnl_realized for t in all_trades), Decimal("0"))
            self.assertEqual(total_realized, Decimal("1167.95"))

            # Latest positions returns U1 from 2025-04-05 (1 row) + U2 from 2025-03-31 (1 row)
            latest = repo.get_latest_positions()
            self.assertEqual(len(latest), 2)
            u1_pos = next(p for p in latest if p.account_id == "U0000001")
            self.assertEqual(u1_pos.snapshot_date, date(2025, 4, 5))
            self.assertEqual(u1_pos.mark_price, Decimal("135.00"))

            # Date filter query
            april_trades = repo.list_trades(since_date=date(2025, 4, 1))
            self.assertEqual([t.trade_id for t in april_trades], ["100009"])

    def test_settings_round_trip(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            repo = SQLiteRepository(db_path=Path(tmp) / "ibkr.db")
            self.assertIsNone(repo.get_setting("cutoff_date"))
            repo.set_setting("cutoff_date", "2025-01-01")
            self.assertEqual(repo.get_setting("cutoff_date"), "2025-01-01")
            repo.set_setting("cutoff_date", "2025-06-01")
            self.assertEqual(repo.get_setting("cutoff_date"), "2025-06-01")


if __name__ == "__main__":
    unittest.main()
