import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { computePortfolioCostBasis } from "../src/engine/costBasis.ts";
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
    const restored = repo.readActivity();
    assert.notEqual(restored.integrity!.version, original.integrity!.version);
    assert.deepEqual(restored, { ...original, integrity: { ...original.integrity!, version: restored.integrity!.version } });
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
    const second = repo.importFlexXml(xml.replace('amount="10.00"', 'amount="15.00"'), 'manual_file', { overwrite: false });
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

const sample = fs.readFileSync(OVERLAP_XML, "utf8");
const empty = sample.replace(/<OpenPositions>[\s\S]*?<\/OpenPositions>/, "<OpenPositions/>");

test("明确空仓推进日期，省略或过滤持仓不推进；撤销恢复原仓", () => {
  withRepo(repo => {
    repo.importFlexXml(sample);
    const next = empty.replace("20250405", "20250406");
    repo.importFlexXml(next.replace("<OpenPositions/>", ""));
    repo.importFlexXml(next.replace("<OpenPositions/>", '<OpenPositions><OpenPosition currency="HKD"/></OpenPositions>'));
    assert.equal(repo.getLatestPositions()[0]?.quantity, "100");
    assert.equal(repo.previewFlexXml(next).positions.removed.length, 1);
    const clear = repo.importFlexXml(next);
    assert.deepEqual(repo.getLatestPositions(), []);
    assert.equal(repo.previewFlexXml(sample + " ").positions.added.length, 0);
    assert.ok(repo.deleteImport(clear.importId, clear.sha256));
    assert.equal(repo.getLatestPositions()[0]?.quantity, "100");
  });
});

test("同日更正按分户整组替换，撤销恢复已删除期权", () => {
  withRepo(repo => {
    const xml = fs.readFileSync(FIXTURE_XML, "utf8");
    repo.importFlexXml(xml);
    const edited = xml.replace(/<OpenPosition [^>]*assetCategory="OPT"[^>]*\/>/, "");
    const before = repo.readActivity();
    const corrected = repo.importFlexXml(edited, "manual_file", { overwrite: true });
    assert.equal(repo.getLatestPositions().length, 2);
    repo.deleteImport(corrected.importId, corrected.sha256);
    const restored = repo.readActivity();
    assert.notEqual(restored.integrity!.version, before.integrity!.version);
    assert.deepEqual(restored, { ...before, integrity: { ...before.integrity!, version: restored.integrity!.version } });
  });
});

test("缺失关键金额与缺 ID 逐行隔离，明确零可核算", () => {
  withRepo(repo => {
    const broken = sample.replace('costBasisMoney="12050.00"', "").replace('fifoPnlRealized="150.00"', "")
      .replace('amount="10.00"', "").replace('tradeID="100003"', "");
    assert.equal(repo.previewFlexXml(broken).warnings.length, 4);
    repo.importFlexXml(broken);
    assert.equal(repo.getLatestPositions().length + repo.listTrades().length + repo.listCashTransactions().length, 0);
    repo.importFlexXml(sample.replace('costBasisMoney="12050.00"', 'costBasisMoney="0"'));
    assert.equal(repo.getLatestPositions()[0]?.costBasisMoney, "0");
  });
});

test("旧库待核，副本按旧版快照策略重建，原库和流水策略不变", () => {
  withRepo((repo, dir) => {
    repo.importFlexXml(sample);
    const changed = sample.replace('position="100"', 'position="95"').replace('amount="10.00"', 'amount="20.00"');
    repo.importFlexXml(changed, "manual_file", { overwrite: false });
    const legacy = new DatabaseSync(path.join(dir, "ibkr.db"));
    legacy.exec("DELETE FROM snapshot_dates; DELETE FROM report_state; UPDATE position_snapshots SET quantity='95'");
    legacy.close();
    assert.ok(repo.readActivity().integrity?.unavailable);
    assert.throws(() => repo.previewFlexXml(sample), /待核/);
    const target = path.join(dir, repo.rebuildCopy());
    const copy = new SQLiteRepository(path.join(target, "ibkr.db"), path.join(target, "raw_xml"));
    try {
      assert.equal(copy.getLatestPositions()[0]?.quantity, "95");
      assert.equal(copy.listCashTransactions()[0]?.amount, "10");
      const before = copy.readActivity();
      copy.rebuildFromArchives();
      assert.deepEqual(copy.readActivity(), before);
      assert.ok(repo.readActivity().integrity?.unavailable);
    } finally {
      copy.close();
    }
  });
});

test("撤销后归档损坏不可静默复用", () => {
  withRepo(repo => {
    const item = repo.importFlexXml(sample);
    const file = repo.listImports()[0]!.filePath!;
    repo.deleteImport(item.importId, item.sha256);
    fs.writeFileSync(file, sample + " ");
    assert.throws(() => repo.importFlexXml(sample), /完整性/);
    assert.equal(repo.listImports().length, 0);
  });
});

test("独立库按户去重，同日缺成本不替换，后续完整版本解除待核", () => {
  withRepo(repo => {
    const other = sample.replaceAll("U0000001", "U0000002");
    repo.importFlexXml(other);
    repo.importFlexXml(sample.replace('costBasisMoney="12050.00"', 'costBasisMoney="bad"'));
    assert.ok(repo.readActivity().integrity?.unavailable);
    const item = repo.importFlexXml(sample);
    assert.equal(repo.listTrades().length, 4);
    assert.equal(repo.listCashTransactions().length, 2);
    assert.deepEqual(repo.readActivity().integrity?.issues, []);
    repo.deleteImport(item.importId, item.sha256);
    assert.ok(repo.readActivity().integrity?.unavailable);
  });
});

function portfolio(repo: SQLiteRepository, cutoff?: string) {
  const { positions, trades, cash, integrity } = repo.readActivity(cutoff);
  return computePortfolioCostBasis(positions, trades, cash, cutoff, integrity);
}

const stockOnly = sample.replace(/<Trades>[\s\S]*?<\/CashTransactions>/, "<Trades/><CashTransactions/>")
  .replace('costBasisMoney="12050.00"', 'costBasisMoney="10000"');
const sale = empty.replace(/<Trades>[\s\S]*?<\/CashTransactions>/,
  '<Trades><Trade currency="USD" assetCategory="STK" conid="4815747" symbol="NVDA" tradeID="100010" tradeDate="20250406" quantity="-100" tradePrice="110" openCloseIndicator="C" fifoPnlRealized="1000"/></Trades><CashTransactions/>')
  .replace("20250405", "20250406");

test("案例 6 清仓、撤销、重建仓位与起算日", () => {
  withRepo(repo => {
    repo.importFlexXml(stockOnly);
    const clear = repo.importFlexXml(sale);
    const closed = portfolio(repo);
    assert.equal(closed.asOfDate, "2025-04-06");
    assert.equal(closed.closedOrOptionOnly[0]?.openQty, "0");
    assert.equal(closed.closedOrOptionOnly[0]?.dilutedUnitCost, null);
    assert.equal(closed.totalStockRealizedPnl, "1000");
    repo.deleteImport(clear.importId, clear.sha256);
    assert.equal(portfolio(repo).openPositions[0]?.openQty, "100");
    repo.importFlexXml(sale);
    repo.importFlexXml(stockOnly.replaceAll("20250405", "20250407").replace('position="100"', 'position="50"')
      .replace('costBasisMoney="10000"', 'costBasisMoney="6000"'));
    assert.equal(portfolio(repo).openPositions[0]?.dilutedUnitCost, "100");
    assert.equal(portfolio(repo, "2025-04-07").openPositions[0]?.dilutedUnitCost, "120");
  });
});

test("案例 9 更正、重建和撤销保持单价，缺失平仓盈亏禁止推演", () => {
  withRepo(repo => {
    const xml = sale.replace("<OpenPositions/>", stockOnly.match(/<OpenPositions>[\s\S]*?<\/OpenPositions>/)![0]!
      .replace("20250405", "20250406").replace('costBasisMoney="10000"', 'costBasisMoney="12000"'))
      .replace('fifoPnlRealized="1000"', 'fifoPnlRealized="3000"');
    repo.importFlexXml(xml);
    assert.ok(repo.importFlexXml(xml).alreadyImported);
    const corrected = xml.replace('fifoPnlRealized="3000"', 'fifoPnlRealized="2990"');
    assert.equal(repo.previewFlexXml(corrected).trades.changed, 1);
    assert.equal(portfolio(repo).openPositions[0]?.dilutedUnitCost, "90");
    const item = repo.importFlexXml(corrected, "manual_file", { overwrite: true });
    assert.equal(portfolio(repo).openPositions[0]?.dilutedUnitCost, "90.1");
    const before = repo.readActivity();
    repo.rebuildFromArchives();
    assert.deepEqual(repo.readActivity(), before);
    repo.deleteImport(item.importId, item.sha256);
    assert.equal(portfolio(repo).openPositions[0]?.dilutedUnitCost, "90");
    repo.importFlexXml(xml.replace('fifoPnlRealized="3000"', ""));
    assert.equal(portfolio(repo).openPositions[0]?.dilutedUnitCost, null);
    assert.equal(portfolio(repo).totalDilutedCost, null);
  });
});

test("现金按资产类别校验归属，不以非支持资产抵扣", () => {
  withRepo(repo => {
    const xml = sample.replace("<CashTransaction ", '<CashTransaction assetCategory="FUT" ');
    assert.equal(repo.previewFlexXml(xml).cashTransactions.total, 0);
    assert.equal(repo.previewFlexXml(xml.replace("FUT", "opt").replace('underlyingConid="4815747" transactionID', "transactionID")).cashTransactions.total, 0);
    repo.importFlexXml(xml.replace("FUT", "STK").replace('underlyingConid="4815747" transactionID', 'underlyingConid="1234567" transactionID'));
    assert.equal(repo.listCashTransactions()[0]?.underlyingConid, "4815747");
  });
});

test("12a 现金区间并集包含明确空段，补齐和撤销可逆", () => {
  withRepo(repo => {
    repo.importFlexXml(stockOnly.replace("20250301", "20250404"));
    repo.importFlexXml(stockOnly.replaceAll("20250405", "20250402").replace("20250301", "20250401"));
    const gap = portfolio(repo);
    assert.equal(gap.openPositions[0]?.bookCostTotal, "10000");
    assert.equal(gap.openPositions[0]?.dilutedUnitCost, null);
    assert.match(gap.integrity!.issues.join(), /CashTransactions.*2025-04-03/);
    const bridge = stockOnly.replaceAll("20250405", "20250403").replace("20250301", "20250403")
      .replace(/<OpenPositions>[\s\S]*?<\/OpenPositions>/, "");
    repo.importFlexXml(bridge.replace("<CashTransactions/>", ""));
    assert.equal(portfolio(repo).openPositions[0]?.dilutedUnitCost, null);
    const item = repo.importFlexXml(bridge);
    assert.equal(portfolio(repo).openPositions[0]?.dilutedUnitCost, "100");
    repo.deleteImport(item.importId, item.sha256);
    assert.equal(portfolio(repo).openPositions[0]?.dilutedUnitCost, null);
    assert.equal(portfolio(repo, "2025-04-04").openPositions[0]?.dilutedUnitCost, "100");
  });
});

test("12a 异日保留分户，完整共同日另算，快照之后的成交不抵扣", async () => {
  const { summarizeActivity } = await import("../src/engine/costBasis.ts");
  withRepo(repo => {
    repo.importFlexXml(stockOnly);
    const second = stockOnly.replaceAll("U0000001", "U0000002");
    repo.importFlexXml(second.replaceAll("20250405", "20250407"));
    const read = () => summarizeActivity(repo.readActivity(), null);
    assert.equal(read().asOfDate, null);
    assert.equal(read().totalBookCost, null);
    assert.equal(read().common, undefined);
    assert.deepEqual(read().accounts.map(a => a.asOfDate), ["2025-04-05", "2025-04-07"]);
    repo.importFlexXml(second);
    assert.equal(read().common?.asOfDate, "2025-04-05");
    assert.equal(read().common?.openPositions[0]?.openQty, "200");
    repo.importFlexXml(sale.replace("<OpenPositions/>", ""));
    const late = read();
    assert.equal(late.accounts[0]?.openPositions[0]?.dilutedUnitCost, null);
    assert.equal(late.accounts[0]?.totalStockRealizedPnl, "0");
    assert.match(late.integrity!.issues.join(), /晚于快照/);
    assert.equal(late.common?.openPositions[0]?.dilutedUnitCost, "100");
  });
});

test("未指定起点时分户按本户期间，合并须有相同区间", () => {
  withRepo(repo => {
    repo.importFlexXml(stockOnly);
    repo.importFlexXml(stockOnly.replaceAll("U0000001", "U0000002").replace("20250301", "20250401"));
    const result = portfolio(repo);
    assert.equal(result.accounts[1]?.openPositions[0]?.dilutedUnitCost, "100");
    assert.equal(result.openPositions[0]?.dilutedUnitCost, null);
    assert.equal(portfolio(repo, "2025-04-01").openPositions[0]?.dilutedUnitCost, "100");
  });
});

test("同户同号更正隔离时同时保护原合约", () => {
  withRepo(repo => {
    repo.importFlexXml(sample);
    const rejected = sample.replace('conid="700009" underlyingConid="4815747"', 'conid="700009" underlyingConid="265598"')
      .replace('fifoPnlRealized="150.00"', "");
    repo.importFlexXml(rejected);
    const result = portfolio(repo);
    assert.equal(result.openPositions[0]?.dilutedUnitCost, null);
    assert.deepEqual(result.integrity?.coverage[0]?.symbolIssues.map(i => i.conid).sort(), ["265598","4815747"]);
  });
});

test("跨期更正隔离不能放行原期间同号交易", () => {
  withRepo(repo => {
    repo.importFlexXml(sample);
    const rejected = sample.replace(/<OpenPositions>[\s\S]*?<\/OpenPositions>/, "")
      .replace("20250405", "20250331").replace("20250404", "20250331")
      .replace('fifoPnlRealized="150.00"', "");
    repo.importFlexXml(rejected);
    const result = portfolio(repo, "2025-04-01");
    assert.equal(result.openPositions[0]?.dilutedUnitCost, null);
    assert.match(result.integrity!.issues.join(), /跨期更正/);
  });
});

test("副本缺档、分户越界、版本混杂或更正策略不明均失败，不留残缺副本", () => {
  for (const fault of ["missing","scope","mixed","overwrite"]) withRepo((repo,dir) => {
    repo.importFlexXml(sample);
    repo.importFlexXml(sample.replace('amount="10.00"', 'amount="20.00"'),"manual_file",{overwrite:false});
    const db = new DatabaseSync(path.join(dir,"ibkr.db"));
    db.exec("DELETE FROM snapshot_dates; DELETE FROM report_state WHERE import_id=1");
    if (fault !== "mixed") db.exec("DELETE FROM report_state");
    if (fault === "missing") fs.unlinkSync(repo.listImports()[0]!.filePath!);
    if (fault === "scope") db.exec(`UPDATE raw_xml_imports SET account_ids_json='["U0000002"]'`);
    if (fault === "overwrite") db.exec("DELETE FROM app_settings WHERE key='import_overwrite:2'");
    db.close();
    if (fault === "scope") assert.equal(repo.readActivity().integrity?.coverage.length,2);
    const before = repo.readActivity();
    assert.throws(() => repo.previewRecovery(null),fault);
    assert.deepEqual(repo.readActivity(),before);
    assert.ok(!fs.readdirSync(dir).some(name => name.startsWith("review-")));
  });
});
