"""Behavior tests for scripts/check_no_sensitive_data.py."""

from __future__ import annotations

import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

SCRIPT_PATH = Path(__file__).resolve().parents[1] / "scripts" / "check_no_sensitive_data.py"


def _run_guard(root: Path) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        [sys.executable, str(SCRIPT_PATH), "--root", str(root), "--all-files"],
        capture_output=True,
        text=True,
        check=False,
    )


class PrivacyGuardTest(unittest.TestCase):
    def test_clean_repository_passes(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / ".env.example").write_text(
                "IBKR_FLEX_TOKEN=your_flex_token_here\n",
                encoding="utf-8",
            )
            (root / "tests" / "fixtures").mkdir(parents=True)
            (root / "tests" / "fixtures" / "sample.xml").write_text(
                '<FlexQueryResponse queryName="Synthetic">'
                '<FlexStatement accountId="U0000001" /></FlexQueryResponse>',
                encoding="utf-8",
            )
            result = _run_guard(root)
            self.assertEqual(result.returncode, 0, msg=result.stderr)

    def test_real_account_id_fails_loudly(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "notes.md").write_text("Account U1234567 balance", encoding="utf-8")
            result = _run_guard(root)
            self.assertNotEqual(result.returncode, 0)
            self.assertIn("U1234567", result.stderr)

    def test_raw_xml_outside_fixtures_fails_loudly(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "export.xml").write_text(
                '<FlexQueryResponse queryName="Real"><FlexStatement accountId="U0000001" />',
                encoding="utf-8",
            )
            result = _run_guard(root)
            self.assertNotEqual(result.returncode, 0)
            self.assertIn("export.xml", result.stderr)

    def test_sqlite_and_real_env_fail_loudly(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "ibkr.db").write_bytes(b"SQLite format 3\x00")
            (root / ".env").write_text(
                "IBKR_FLEX_TOKEN=12345678901234567890\n",
                encoding="utf-8",
            )
            result = _run_guard(root)
            self.assertNotEqual(result.returncode, 0)
            self.assertIn("ibkr.db", result.stderr)
            self.assertIn(".env", result.stderr)

    def test_embedded_numeric_flex_token_fails_loudly(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "config.txt").write_text(
                "IBKR_FLEX_TOKEN=98765432109876543210\n",
                encoding="utf-8",
            )
            result = _run_guard(root)
            self.assertNotEqual(result.returncode, 0)
            self.assertIn("IBKR_FLEX_TOKEN", result.stderr)


if __name__ == "__main__":
    unittest.main()
