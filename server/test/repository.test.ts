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
    assert.deepEqual(repo.readActivity(), { trades: [], cash: [], positions: [], equitySummaries: [] });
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

test("旧库平滑迁移补充 percent_of_nav 与 equity_summary_snapshots，且导入撤销能准确恢复 NAV", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ibkr-migrate-nav-"));
  const dbPath = path.join(dir, "ibkr.db");
  const archiveDir = path.join(dir, "raw");
  try {
    // 构造不含 percent_of_nav 与 equity_summary_snapshots 的旧版表结构
    const legacy = new DatabaseSync(dbPath);
    legacy.exec(`
      CREATE TABLE raw_xml_imports (
        import_id INTEGER PRIMARY KEY AUTOINCREMENT,
        sha256 TEXT NOT NULL UNIQUE,
        source_type TEXT NOT NULL,
        imported_at TEXT NOT NULL,
        query_name TEXT NOT NULL,
        statement_from TEXT,
        statement_to TEXT,
        file_path TEXT,
        account_ids_json TEXT NOT NULL
      );
      CREATE TABLE position_snapshots (
        snapshot_date TEXT NOT NULL,
        account_id TEXT NOT NULL,
        asset_category TEXT NOT NULL,
        conid TEXT NOT NULL,
        underlying_conid TEXT NOT NULL,
        symbol TEXT NOT NULL,
        underlying_symbol TEXT NOT NULL,
        quantity TEXT NOT NULL,
        cost_basis_money TEXT NOT NULL,
        cost_basis_price TEXT NOT NULL,
        mark_price TEXT NOT NULL,
        market_value TEXT NOT NULL,
        fifo_pnl_unrealized TEXT NOT NULL,
        put_call TEXT,
        strike TEXT,
        expiry TEXT,
        multiplier TEXT NOT NULL,
        currency TEXT NOT NULL,
        import_id INTEGER NOT NULL REFERENCES raw_xml_imports(import_id),
        PRIMARY KEY (snapshot_date, account_id, conid)
      );
      INSERT INTO raw_xml_imports (sha256, source_type, imported_at, query_name, statement_from, statement_to, file_path, account_ids_json)
      VALUES ('legacyhash', 'manual_file', '2025-01-01T00:00:00Z', 'Legacy', '2025-01-01', '2025-01-31', NULL, '["U0000001"]');
      INSERT INTO position_snapshots (
        snapshot_date, account_id, asset_category, conid, underlying_conid,
        symbol, underlying_symbol, quantity, cost_basis_money, cost_basis_price,
        mark_price, market_value, fifo_pnl_unrealized, put_call, strike, expiry,
        multiplier, currency, import_id
      ) VALUES (
        '2025-01-31', 'U0000001', 'STK', '4815747', '4815747',
        'NVDA', 'NVDA', '10', '1000', '100', '110', '1100', '100',
        NULL, NULL, NULL, '1', 'USD', 1
      );
    `);
    legacy.close();

    const repo = new SQLiteRepository(dbPath, archiveDir);
    try {
      const legacyPos = repo.getLatestPositions();
      assert.equal(legacyPos.length, 1);
      assert.equal(legacyPos[0]?.percentOfNAV, null);
      assert.deepEqual(repo.getLatestEquitySummaries(), []);

      const xml1 = fs.readFileSync(path.join(__dirname, "fixtures", "sample_nav_u1_u2.xml"), "utf8");
      repo.importFlexXml(xml1);
      const snap1 = repo.readActivity();
      assert.equal(snap1.positions.find((p) => p.accountId === "U0000001")?.percentOfNAV, "25");
      assert.equal(snap1.equitySummaries?.[0]?.total, "50000");
    } finally {
      repo.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("导入撤销能准确恢复同日覆盖前的 percent_of_nav 与 equity_summary_snapshots", () => {
  withRepo((repo) => {
    const xml1 = fs.readFileSync(path.join(__dirname, "fixtures", "sample_nav_u1_u2.xml"), "utf8");
    const xml2 = xml1.replace('total="50000.00"', 'total="60000.00"').replace('percentOfNAV="25.00"', 'percentOfNAV="21.67"');

    const imp1 = repo.importFlexXml(xml1);
    const snap1 = repo.readActivity();
    assert.equal(snap1.positions.find((p) => p.accountId === "U0000001")?.percentOfNAV, "25");
    assert.equal(snap1.equitySummaries?.[0]?.total, "50000");

    const imp2 = repo.importFlexXml(xml2);
    assert.equal(repo.getLatestPositions().find((p) => p.accountId === "U0000001")?.percentOfNAV, "21.67");
    assert.equal(repo.getLatestEquitySummaries()[0]?.total, "60000");

    assert.equal(repo.deleteImport(imp2.importId, imp2.sha256), true);
    assert.deepEqual(repo.readActivity(), snap1);

    assert.equal(repo.deleteImport(imp1.importId, imp1.sha256), true);
    assert.deepEqual(repo.readActivity(), { trades: [], cash: [], positions: [], equitySummaries: [] });

    // 删除较早导入时保留较新导入的 NAV 与持仓快照，且外键清理正常
    const early = repo.importFlexXml(xml1);
    const late = repo.importFlexXml(xml2);
    assert.equal(repo.deleteImport(early.importId, early.sha256), true);
    assert.equal(repo.getLatestEquitySummaries()[0]?.total, "60000");
    assert.equal(repo.getLatestPositions().find((p) => p.accountId === "U0000001")?.percentOfNAV, "21.67");
    assert.equal(repo.deleteImport(late.importId, late.sha256), true);
    assert.deepEqual(repo.readActivity(), { trades: [], cash: [], positions: [], equitySummaries: [] });
  });
});

test("旧库首次打开时自动从本地归档 XML 回填 percent_of_nav 与 equity_summary_snapshots", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ibkr-backfill-nav-"));
  const dbPath = path.join(dir, "ibkr.db");
  const archiveDir = path.join(dir, "raw");
  try {
    const xml = fs.readFileSync(path.join(__dirname, "fixtures", "sample_nav_u1_u2.xml"), "utf8");
    const first = new SQLiteRepository(dbPath, archiveDir);
    first.importFlexXml(xml);
    first.close();

    // 模拟升级前状态：清空 percent_of_nav、equity_summary_snapshots 与回填标记
    const db = new DatabaseSync(dbPath);
    try {
      db.exec("UPDATE position_snapshots SET percent_of_nav = NULL");
      db.exec("DELETE FROM equity_summary_snapshots");
      db.prepare("DELETE FROM app_settings WHERE key = ?").run("migration_nav_backfill_v1");
    } finally {
      db.close();
    }

    const reopened = new SQLiteRepository(dbPath, archiveDir);
    try {
      assert.equal(reopened.getLatestPositions().find((p) => p.accountId === "U0000001")?.percentOfNAV, "25");
      assert.equal(reopened.getLatestPositions().find((p) => p.accountId === "U0000002" && p.symbol === "SMH")?.percentOfNAV, "40");
      assert.equal(reopened.getLatestEquitySummaries()[0]?.total, "50000");
      assert.equal(reopened.getSetting("migration_nav_backfill_v1"), "1");
    } finally {
      reopened.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("独立同步持仓净清算（importEquityXml）不污染分析导入记录，且不受撤销分析导入影响", () => {
  withRepo((repo) => {
    const navXml = fs
      .readFileSync(path.join(__dirname, "fixtures", "sample_nav_u1_u2.xml"), "utf8")
      .replace(/<OpenPositions>[\s\S]*?<\/OpenPositions>/g, "");
    const summary = repo.importEquityXml(navXml);
    assert.equal(summary.snapshotsUpserted, 2);
    assert.equal(summary.latestReportDate, "2025-03-31");
    assert.equal(repo.listImports().length, 0);
    assert.equal(repo.getLatestEquitySummaries()[0]?.total, "50000");

    // 导入并撤销一份分析报表，独立同步的 NAV 记录应保持不受影响
    const analysis = repo.importFlexXml(fs.readFileSync(FIXTURE_XML));
    assert.equal(repo.deleteImport(analysis.importId, analysis.sha256), true);
    assert.equal(repo.getLatestEquitySummaries()[0]?.total, "50000");
  });
});
