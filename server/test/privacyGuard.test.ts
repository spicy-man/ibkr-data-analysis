import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT_PATH = path.resolve(__dirname, "../../scripts/check-no-sensitive-data.mjs");

function runGuard(root: string) {
  return spawnSync(process.execPath, [SCRIPT_PATH, "--root", root, "--all-files"], {
    encoding: "utf8",
  });
}

function withTempDir(fn: (dir: string) => void): void {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ibkr-guard-"));
  try {
    fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test("clean repository passes privacy and useEffect guard", () => {
  withTempDir((root) => {
    fs.writeFileSync(path.join(root, ".env.example"), "IBKR_FLEX_TOKEN=your_flex_token_here\n");
    const fixtureDir = path.join(root, "server", "test", "fixtures");
    fs.mkdirSync(fixtureDir, { recursive: true });
    fs.writeFileSync(
      path.join(fixtureDir, "sample.xml"),
      '<FlexQueryResponse queryName="Synthetic"><FlexStatement accountId="U0000001" /></FlexQueryResponse>',
    );
    const webDir = path.join(root, "web", "src");
    fs.mkdirSync(webDir, { recursive: true });
    fs.writeFileSync(path.join(webDir, "App.tsx"), "export function App() { return <div />; }\n");

    const res = runGuard(root);
    assert.equal(res.status, 0, res.stderr);
  });
});

test("real account ID fails loudly", () => {
  withTempDir((root) => {
    fs.writeFileSync(path.join(root, "notes.md"), "Account U1234567 balance\n");
    const res = runGuard(root);
    assert.notEqual(res.status, 0);
    assert.match(res.stderr, /U1234567/);
  });
});

test("raw XML outside server/test/fixtures fails loudly", () => {
  withTempDir((root) => {
    fs.writeFileSync(
      path.join(root, "export.xml"),
      '<FlexQueryResponse queryName="Real"><FlexStatement accountId="U0000001" />',
    );
    const res = runGuard(root);
    assert.notEqual(res.status, 0);
    assert.match(res.stderr, /export\.xml/);
  });
});

test("sqlite file and real .env fail loudly", () => {
  withTempDir((root) => {
    fs.writeFileSync(path.join(root, "ibkr.db"), Buffer.from("SQLite format 3\0"));
    fs.writeFileSync(path.join(root, ".env"), "IBKR_FLEX_TOKEN=12345678901234567890\n");
    const res = runGuard(root);
    assert.notEqual(res.status, 0);
    assert.match(res.stderr, /ibkr\.db/);
    assert.match(res.stderr, /\.env/);
  });
});

test("embedded numeric flex token fails loudly", () => {
  withTempDir((root) => {
    fs.writeFileSync(path.join(root, "config.txt"), "IBKR_FLEX_TOKEN=98765432109876543210\n");
    const res = runGuard(root);
    assert.notEqual(res.status, 0);
    assert.match(res.stderr, /IBKR_FLEX_TOKEN/);
  });
});

test("React useEffect and useLayoutEffect in web/src are blocked", () => {
  withTempDir((root) => {
    const webDir = path.join(root, "web", "src");
    fs.mkdirSync(webDir, { recursive: true });
    fs.writeFileSync(
      path.join(webDir, "Bad.tsx"),
      'import { useEffect } from "react";\nexport function Bad() { useEffect(() => {}, []); return null; }\n',
    );
    const res = runGuard(root);
    assert.notEqual(res.status, 0);
    assert.match(res.stderr, /useEffect/);
  });
});
