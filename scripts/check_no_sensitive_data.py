#!/usr/bin/env python3
"""Deterministic privacy gate blocking IBKR credentials, real account IDs, raw XML, and DB files."""

from __future__ import annotations

import argparse
import re
import subprocess
import sys
from pathlib import Path

ALLOWED_SYNTHETIC_ACCOUNTS = {"U0000001", "U0000002"}
FORBIDDEN_EXTENSIONS = {".db", ".sqlite", ".sqlite3", ".db-wal", ".db-shm"}
FORBIDDEN_TOP_DIRS = {"data", "raw_xml", "exports"}

ACCOUNT_ID_RE = re.compile(r"\bU\d{6,}\b")
FLEX_XML_TAG_RE = re.compile(
    r"<(?:FlexQueryResponse\s+queryName=|FlexStatement\s+accountId=|OpenPosition\s+accountId=)"
)
FLEX_TOKEN_RE = re.compile(r"IBKR_FLEX_TOKEN\s*=\s*['\"]?(\d{12,})['\"]?")

SELF_EXEMPT_PATHS = {
    Path("scripts/check_no_sensitive_data.py"),
    Path("tests/test_privacy_guard.py"),
}


def iter_candidate_files(root: Path, use_git: bool) -> list[Path]:
    """Return relative file paths to inspect under root."""
    if use_git and (root / ".git").exists():
        result = subprocess.run(
            ["git", "ls-files", "-z"],
            cwd=root,
            capture_output=True,
            check=True,
        )
        raw_paths = [p for p in result.stdout.decode("utf-8").split("\0") if p]
        return [Path(p) for p in raw_paths if (root / p).is_file()]

    files: list[Path] = []
    for path in root.rglob("*"):
        if not path.is_file():
            continue
        rel = path.relative_to(root)
        if ".git" in rel.parts or "__pycache__" in rel.parts or ".venv" in rel.parts:
            continue
        files.append(rel)
    return sorted(files)


def scan_repository(root: Path, use_git: bool = True) -> list[str]:
    """Scan files under root and return a list of human-readable privacy violations."""
    violations: list[str] = []
    for rel in iter_candidate_files(root, use_git=use_git):
        parts = rel.parts
        name = rel.name
        suffix = rel.suffix.lower()

        if parts and parts[0] in FORBIDDEN_TOP_DIRS:
            violations.append(f"{rel}: forbidden local runtime directory '{parts[0]}/'")
            continue

        if name == ".env" or (name.startswith(".env.") and name != ".env.example"):
            violations.append(f"{rel}: forbidden environment file containing credentials")
            continue

        if suffix in FORBIDDEN_EXTENSIONS:
            violations.append(f"{rel}: forbidden database file extension '{suffix}'")
            continue

        is_fixture_xml = len(parts) >= 3 and parts[0] == "tests" and parts[1] == "fixtures"
        if suffix == ".xml" and not is_fixture_xml:
            violations.append(f"{rel}: raw XML files are only allowed in tests/fixtures/")
            continue

        if rel in SELF_EXEMPT_PATHS:
            continue

        full_path = root / rel
        try:
            content = full_path.read_text(encoding="utf-8")
        except UnicodeDecodeError:
            continue

        for match in ACCOUNT_ID_RE.finditer(content):
            account_id = match.group(0)
            in_tests = bool(parts and parts[0] == "tests")
            if in_tests and account_id in ALLOWED_SYNTHETIC_ACCOUNTS:
                continue
            if (
                not in_tests
                and account_id in ALLOWED_SYNTHETIC_ACCOUNTS
                and rel == Path("AGENTS.md")
            ):
                continue
            violations.append(f"{rel}: potential real IBKR account ID '{account_id}'")

        if not is_fixture_xml and FLEX_XML_TAG_RE.search(content):
            violations.append(f"{rel}: raw IBKR Flex XML payload detected outside tests/fixtures/")

        if FLEX_TOKEN_RE.search(content):
            violations.append(f"{rel}: potential real IBKR_FLEX_TOKEN value detected")

    return violations


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Check repository for sensitive IBKR data.")
    parser.add_argument("--root", type=Path, default=Path.cwd(), help="Repository root path")
    parser.add_argument(
        "--all-files",
        action="store_true",
        help="Scan filesystem directly instead of git ls-files",
    )
    args = parser.parse_args(argv)

    violations = scan_repository(args.root.resolve(), use_git=not args.all_files)
    if violations:
        print("PRIVACY CHECK FAILED:", file=sys.stderr)
        for item in violations:
            print(f"  - {item}", file=sys.stderr)
        return 1

    print("Privacy check passed: 0 sensitive IBKR data violations found.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
