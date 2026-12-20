import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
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

test("删除较早导入后保留后续报表覆盖的流水，保留归档和设置，可重新导入", () => {
  withRepo(repo => {
    const xml = fs.readFileSync(FIXTURE_XML);
    const first = repo.importFlexXml(xml);
    const archived = repo.listImports()[0]!.filePath!;
    const second = repo.importFlexXml(fs.readFileSync(OVERLAP_XML));
    repo.setSetting("cutoff_date", "2025-01-01");
    assert.equal(repo.deleteImport(first.importId, second.sha256), false);
    assert.equal(repo.deleteImport(first.importId, first.sha256), true);
    assert.deepEqual(repo.listTrades().map(t => t.tradeId), ["100003", "100009"]);
    assert.equal(repo.listCashTransactions().length, 1);
    assert.equal(repo.getLatestPositions().length, 1);
    assert.equal(repo.listImports()[0]?.importId, second.importId);
    assert.equal(repo.getSetting("cutoff_date"), "2025-01-01");
    assert.ok(fs.existsSync(archived));
    assert.equal(repo.deleteImport(first.importId, first.sha256), false);
    assert.equal(repo.deleteImport(second.importId, second.sha256), true);
    assert.deepEqual(repo.readActivity(), { trades: [], cash: [], positions: [] });
    assert.equal(repo.importFlexXml(xml).alreadyImported, false);
  });
});

test("撤销同日覆盖恢复原成交、现金及持仓，损坏归档时原子回滚", () => {
  withRepo(repo => {
    const xml = fs.readFileSync(OVERLAP_XML, "utf8");
    repo.importFlexXml(xml);
    const archived = repo.listImports()[0]!.filePath!;
    const original = repo.readActivity();
    const second = repo.importFlexXml(xml.replace('markPrice="135.00"', 'markPrice="140.00"')
      .replace('amount="10.00"', 'amount="20.00"')
      .replace('fifoPnlRealized="150.00"', 'fifoPnlRealized="180.00"'), "manual_file", { overwrite: true });
    assert.equal(second.cashTxUpdated + second.tradesUpdated, 2);
    const changed = repo.readActivity();
    fs.writeFileSync(archived, xml + " ");
    assert.throws(() => repo.deleteImport(second.importId, second.sha256));
    assert.deepEqual(repo.readActivity(), changed);
    assert.equal(repo.listImports().length, 2);
    fs.writeFileSync(archived, xml);
    assert.ok(repo.deleteImport(second.importId, second.sha256));
    assert.deepEqual(repo.readActivity(), original);
  });
});

test("待删归档缺失时不能删除最后一份报表", () => {
  withRepo(repo => {
    const item = repo.importFlexXml(fs.readFileSync(FIXTURE_XML));
    const snapshot = repo.readActivity();
    fs.unlinkSync(repo.listImports()[0]!.filePath!);
    assert.throws(() => repo.deleteImport(item.importId, item.sha256));
    assert.deepEqual(repo.readActivity(), snapshot);
    assert.equal(repo.listImports().length, 1);
  });
});

test("删除被覆盖的旧记录时恢复保留报表中调整过的标的归属", () => {
  withRepo(repo => {
    const xml = fs.readFileSync(OVERLAP_XML, "utf8");
    const first = repo.importFlexXml(xml);
    const edited = xml.replaceAll("4815747", "1234567")
      .replace('amount="10.00"', 'amount="20.00"')
      .replace('fifoPnlRealized="150.00"', 'fifoPnlRealized="180.00"');
    repo.importFlexXml(edited, "manual_file", { overwrite: true });
    assert.ok(repo.deleteImport(first.importId, first.sha256));
    assert.equal(repo.listCashTransactions()[0]?.underlyingConid, "1234567");
    assert.ok(repo.listTrades().every(t => t.underlyingConid === "1234567"));
  });
});

test("旧报表无法确定历史覆盖策略时阻止歧义重放", () => {
  withRepo((repo, dir) => {
    const xml = fs.readFileSync(OVERLAP_XML, "utf8");
    repo.importFlexXml(xml);
    const second = repo.importFlexXml(xml.replace('amount="10.00"', 'amount="15.00"'));
    const third = repo.importFlexXml(xml.replace('amount="10.00"', 'amount="25.00"'), "manual_file", { overwrite: true });
    const db = new DatabaseSync(path.join(dir, "ibkr.db"));
    try {
      db.prepare("DELETE FROM app_settings WHERE key = ?").run(`import_overwrite:${second.importId}`);
    } finally {
      db.close();
    }
    const snapshot = repo.readActivity();
    assert.throws(() => repo.deleteImport(third.importId, third.sha256));
    assert.deepEqual(repo.readActivity(), snapshot);
    assert.equal(repo.listImports().length, 3);
  });
});
