import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { SQLiteRepository } from "../src/db/repository.ts";
import { formatDecimal, parseDecimal, ZERO } from "../src/money.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE_XML = path.join(__dirname, "fixtures", "sample_u1_u2.xml");
const OVERLAP_XML = path.join(__dirname, "fixtures", "sample_u1_overlap.xml");

function withRepo(fn: (repo: SQLiteRepository, tmpDir: string) => void): void {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ibkr-repo-"));
  const repo = new SQLiteRepository(path.join(dir, "ibkr.db"), path.join(dir, "raw_xml"));
  try {
    fn(repo, dir);
  } finally {
    repo.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test("reimporting identical XML is fully idempotent", () => {
  const xmlBytes = fs.readFileSync(FIXTURE_XML);
  withRepo((repo) => {
    const first = repo.importFlexXml(xmlBytes, "manual_file");
    assert.equal(first.alreadyImported, false);
    assert.equal(first.positionsUpserted, 3);
    assert.equal(first.tradesInserted, 4);
    assert.equal(first.cashTxInserted, 4);

    const second = repo.importFlexXml(xmlBytes, "manual_file");
    assert.equal(second.alreadyImported, true);
    assert.equal(second.importId, first.importId);
    assert.equal(second.tradesInserted, 0);
    assert.equal(second.tradesSkipped, 4);
    assert.equal(second.cashTxInserted, 0);
    assert.equal(second.cashTxSkipped, 4);

    assert.equal(repo.listImports().length, 1);
    assert.equal(repo.getLatestPositions().length, 3);
    assert.equal(repo.listTrades().length, 4);
    assert.equal(repo.listCashTransactions().length, 4);
  });
});

test("overlapping date-range XML deduplicates trades and cash", () => {
  const firstXml = fs.readFileSync(FIXTURE_XML);
  const overlapXml = fs.readFileSync(OVERLAP_XML);
  withRepo((repo) => {
    repo.importFlexXml(firstXml, "manual_file");
    const second = repo.importFlexXml(overlapXml, "flex_api");

    assert.equal(second.alreadyImported, false);
    assert.equal(second.tradesInserted, 1);
    assert.equal(second.tradesSkipped, 1);
    assert.equal(second.cashTxInserted, 0);
    assert.equal(second.cashTxSkipped, 1);

    const allTrades = repo.listTrades();
    assert.equal(allTrades.length, 5);
    const totalRealized = allTrades.reduce((acc, t) => acc + parseDecimal(t.fifoPnlRealized), ZERO);
    assert.equal(formatDecimal(totalRealized), "1167.95");

    const latest = repo.getLatestPositions();
    assert.equal(latest.length, 2);
    const u1 = latest.find((p) => p.accountId === "U0000001");
    assert.equal(u1?.snapshotDate, "2025-04-05");
    assert.equal(u1?.markPrice, "135");

    const aprilTrades = repo.listTrades("2025-04-01");
    assert.deepEqual(aprilTrades.map((t) => t.tradeId), ["100009"]);
  });
});

test("settings round-trip persists cutoff_date", () => {
  withRepo((repo) => {
    assert.equal(repo.getSetting("cutoff_date"), null);
    repo.setSetting("cutoff_date", "2025-01-01");
    assert.equal(repo.getSetting("cutoff_date"), "2025-01-01");
    repo.setSetting("cutoff_date", "2025-06-01");
    assert.equal(repo.getSetting("cutoff_date"), "2025-06-01");
  });
});
