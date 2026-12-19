"""Behavior tests for scripts/check_no_sensitive_data.py."""

from __future__ import annotations

import importlib.util
import tempfile
import unittest
from pathlib import Path

SCRIPT_PATH = Path(__file__).resolve().parents[1] / "scripts" / "check_no_sensitive_data.py"
SPEC = importlib.util.spec_from_file_location("check_no_sensitive_data", SCRIPT_PATH)
assert SPEC is not None and SPEC.loader is not None
PRIVACY_MODULE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(PRIVACY_MODULE)


class PrivacyGuardTest(unittest.TestCase):
    def test_clean_repository_passes(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / ".env.example").write_text(
                "IBKR_FLEX_TOKEN=your_flex_token_here\n", encoding="utf-8"
            )
            (root / "tests" / "fixtures").mkdir(parents=True)
            (root / "tests" / "fixtures" / "sample.xml").write_text(
                '<FlexQueryResponse queryName="Synthetic">'
                '<FlexStatement accountId="U0000001" /></FlexQueryResponse>',
                encoding="utf-8",
            )
            violations = PRIVACY_MODULE.scan_repository(root, use_git=False)
            self.assertEqual(violations, [])

    def test_real_account_id_fails_loudly(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "notes.md").write_text("Account U1234567 balance", encoding="utf-8")
            violations = PRIVACY_MODULE.scan_repository(root, use_git=False)
            self.assertTrue(any("U1234567" in item for item in violations))

    def test_raw_xml_outside_fixtures_fails_loudly(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "export.xml").write_text(
                '<FlexQueryResponse queryName="Real"><FlexStatement accountId="U0000001" />',
                encoding="utf-8",
            )
            violations = PRIVACY_MODULE.scan_repository(root, use_git=False)
            self.assertTrue(any("export.xml" in item for item in violations))

    def test_sqlite_and_real_env_fail_loudly(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "ibkr.db").write_bytes(b"SQLite format 3\x00")
            (root / ".env").write_text(
                "IBKR_FLEX_TOKEN=12345678901234567890\n", encoding="utf-8"
            )
            violations = PRIVACY_MODULE.scan_repository(root, use_git=False)
            self.assertEqual(len(violations), 2)

    def test_embedded_numeric_flex_token_fails_loudly(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "config.txt").write_text(
                "IBKR_FLEX_TOKEN=98765432109876543210\n", encoding="utf-8"
            )
            violations = PRIVACY_MODULE.scan_repository(root, use_git=False)
            self.assertTrue(any("IBKR_FLEX_TOKEN" in item for item in violations))


if __name__ == "__main__":
    unittest.main()
