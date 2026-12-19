#!/usr/bin/env node
/**
 * Deterministic privacy & architecture gate:
 * 1. Blocks IBKR credentials, real account IDs, raw XML, and SQLite DB files.
 * 2. Bans React `useEffect` and `useLayoutEffect` anywhere inside `web/src/`.
 */

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ALLOWED_SYNTHETIC_ACCOUNTS = new Set(["U0000001", "U0000002"]);
const FORBIDDEN_EXTENSIONS = new Set([".db", ".sqlite", ".sqlite3", ".db-wal", ".db-shm"]);
const FORBIDDEN_TOP_DIRS = new Set(["data", "raw_xml", "exports"]);

const ACCOUNT_ID_RE = /\bU\d{6,}\b/g;
const FLEX_XML_TAG_RE =
  /<(?:FlexQueryResponse\s+queryName=|FlexStatement\s+accountId=|OpenPosition\s+accountId=)/;
const FLEX_TOKEN_RE = /IBKR_FLEX_TOKEN\s*=\s*['"]?(\d{12,})['"]?/;
const BANNED_REACT_EFFECT_RE = /\buse(?:Layout)?Effect\b/;

const SELF_EXEMPT_PATHS = new Set([
  path.join("scripts", "check-no-sensitive-data.mjs"),
  path.join("server", "test", "privacyGuard.test.ts"),
]);

function iterCandidateFiles(root, useGit) {
  if (useGit && fs.existsSync(path.join(root, ".git"))) {
    const stdout = execFileSync("git", ["ls-files", "-z"], {
      cwd: root,
      encoding: "buffer",
    });
    return stdout
      .toString("utf8")
      .split("\0")
      .filter(Boolean)
      .filter((rel) => fs.existsSync(path.join(root, rel)));
  }

  const results = [];
  function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === ".git" || entry.name === "node_modules" || entry.name === "dist") {
        continue;
      }
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile()) {
        results.push(path.relative(root, full));
      }
    }
  }
  walk(root);
  return results.sort();
}

export function scanRepository(root, { useGit = true } = {}) {
  const violations = [];
  for (const rel of iterCandidateFiles(root, useGit)) {
    const normalized = rel.split(path.sep).join("/");
    const parts = normalized.split("/");
    const baseName = path.basename(normalized);
    const ext = path.extname(normalized).toLowerCase();

    if (parts.length > 0 && FORBIDDEN_TOP_DIRS.has(parts[0])) {
      violations.push(`${normalized}: forbidden local runtime directory '${parts[0]}/'`);
      continue;
    }

    if (baseName === ".env" || (baseName.startsWith(".env.") && baseName !== ".env.example")) {
      violations.push(`${normalized}: forbidden environment file containing credentials`);
      continue;
    }

    if (FORBIDDEN_EXTENSIONS.has(ext)) {
      violations.push(`${normalized}: forbidden database file extension '${ext}'`);
      continue;
    }

    const isFixtureXml =
      parts.length >= 4 &&
      parts[0] === "server" &&
      parts[1] === "test" &&
      parts[2] === "fixtures";
    if (ext === ".xml" && !isFixtureXml) {
      violations.push(`${normalized}: raw XML files are only allowed in server/test/fixtures/`);
      continue;
    }

    if (SELF_EXEMPT_PATHS.has(rel)) {
      continue;
    }

    let content;
    try {
      content = fs.readFileSync(path.join(root, rel), "utf8");
    } catch {
      continue;
    }

    const inTests = parts[0] === "server" && parts[1] === "test";
    for (const match of content.matchAll(ACCOUNT_ID_RE)) {
      const accountId = match[0];
      if (inTests && ALLOWED_SYNTHETIC_ACCOUNTS.has(accountId)) {
        continue;
      }
      if (normalized === "AGENTS.md" && ALLOWED_SYNTHETIC_ACCOUNTS.has(accountId)) {
        continue;
      }
      violations.push(`${normalized}: potential real IBKR account ID '${accountId}'`);
    }

    if (!isFixtureXml && FLEX_XML_TAG_RE.test(content)) {
      violations.push(
        `${normalized}: raw IBKR Flex XML payload detected outside server/test/fixtures/`,
      );
    }

    if (FLEX_TOKEN_RE.test(content)) {
      violations.push(`${normalized}: potential real IBKR_FLEX_TOKEN value detected`);
    }

    const isWebSource =
      parts[0] === "web" &&
      parts[1] === "src" &&
      [".ts", ".tsx", ".js", ".jsx"].includes(ext);
    if (isWebSource && BANNED_REACT_EFFECT_RE.test(content)) {
      violations.push(`${normalized}: banned React useEffect/useLayoutEffect usage detected`);
    }
  }
  return violations;
}

function parseArgs(argv) {
  let root = process.cwd();
  let useGit = true;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--root" && argv[i + 1]) {
      root = path.resolve(argv[i + 1]);
      i += 1;
    } else if (argv[i] === "--all-files") {
      useGit = false;
    }
  }
  return { root, useGit };
}

const isEntrypoint =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isEntrypoint) {
  const { root, useGit } = parseArgs(process.argv.slice(2));
  const violations = scanRepository(root, { useGit });
  if (violations.length > 0) {
    console.error("GUARD CHECK FAILED:");
    for (const item of violations) {
      console.error(`  - ${item}`);
    }
    process.exit(1);
  }
  console.log("Guard check passed: 0 privacy or React useEffect violations found.");
}
