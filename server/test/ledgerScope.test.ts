import { spawnSync } from "node:child_process";
import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { createLocalApp } from "../src/api/localApp.ts";
import { handleGetPortfolio, handlePreviewFlexSync, handleSyncFlex } from "../src/api/handlers.ts";
import { loadConfig } from "../src/config.ts";
import { ledgerDirectory, openLocalRepository, readLedgers } from "../src/db/local.ts";

const xml = fs.readFileSync(new URL("./fixtures/sample_u1_overlap.xml", import.meta.url), "utf8");
const other = xml.replaceAll("U0000001", "U0000002");
const both = fs.readFileSync(new URL("./fixtures/sample_u1_u2.xml", import.meta.url), "utf8");
const a = { ledgerId: "a", name: "甲", accountIds: ["U0000001"] };
const b = { ledgerId: "b", name: "乙", accountIds: ["U0000002"] };

function setup(t: TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "scope-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "ledgers.json");
  fs.writeFileSync(file, JSON.stringify([a, b]));
  const config = loadConfig({ IBKR_DATA_DIR: dir, IBKR_FLEX_TOKEN: "dummy", IBKR_FLEX_QUERY_ID: "1", IBKR_NAV_FLEX_TOKEN: "globalNav", IBKR_NAV_FLEX_QUERY_ID: "3" });
  return { dir, file, config };
}

test("拒绝重复映射、空配置、账本重绑及配置丢失，不回退到独立库", t => {
  const { dir, file, config } = setup(t);
  for (const invalid of [[a, { ...b, accountIds: a.accountIds }], [a,a], [], [{ ...a, accountIds: [] }]]) {
    fs.writeFileSync(file, JSON.stringify(invalid));
    assert.throws(() => readLedgers(dir));
  }
  openLocalRepository(config, { kind: "ledger", ...a }).close();
  assert.throws(() => openLocalRepository(config, { kind: "ledger", ...a, accountIds: b.accountIds }));
  const nested = loadConfig({ IBKR_DATA_DIR: ledgerDirectory(dir, "a") });
  assert.throws(() => openLocalRepository(nested, { kind: "standalone" }), /独立库/);
  fs.unlinkSync(file);
  assert.throws(() => readLedgers(dir));
  assert.equal(fs.existsSync(config.dbPath), false);
});

test("越界分户、单引号明细和被过滤行在预览、同步和归档前整份拒绝", async t => {
  const { dir, config } = setup(t);
  const repo = openLocalRepository(config, { kind: "ledger", ...a });
  try {
    for (const bad of [both, other, xml.replace('Trade accountId="U0000001"', "Trade accountId='U0000002'"),
      xml.replace("<Trades>", "<Trades><Trade accountId='U0000002' levelOfDetail='SUMMARY'/>")]) {
      assert.throws(() => repo.previewFlexXml(bad), /账本/);
      assert.throws(() => repo.importFlexXml(bad, "manual_file"), /账本/);
      const ctx = { repo, config, flexFetch: async () => Buffer.from(bad) };
      assert.equal((await handlePreviewFlexSync(ctx)).status, 502);
      assert.equal((await handleSyncFlex(ctx)).status, 502);
    }
    assert.deepEqual(await repo.listImports(), []);
    assert.deepEqual(fs.readdirSync(path.join(ledgerDirectory(dir, "a"), "raw_xml")), []);
  } finally { repo.close(); }
});

test("同账本两个子账户业务编号相同时，预览、导入与撤销按分户区分", async t => {
  const { config } = setup(t);
  const repo = openLocalRepository(config, { kind: "ledger", ledgerId: "group", accountIds: [...a.accountIds, ...b.accountIds] });
  try {
    const first = await repo.importFlexXml(xml, "manual_file");
    assert.ok(first.warnings.some(w => w.accountId === b.accountIds[0] && w.section === "FlexStatement"));
    const preview = await repo.previewFlexXml(other);
    assert.equal(preview.trades.new, 2);
    assert.equal(preview.cashTransactions.new, 1);
    await repo.importFlexXml(other, "manual_file", { overwrite: true });
    assert.equal((await repo.readActivity()).trades.length, 4);
    await repo.deleteImport!(first.importId, first.sha256);
    const remaining = await repo.readActivity();
    assert.deepEqual(remaining.trades.map(t => t.accountId), ["U0000002", "U0000002"]);
    assert.deepEqual(remaining.cash.map(t => t.accountId), ["U0000002"]);
  } finally { repo.close(); }
});

test("本地会话切换使旧预览失效，凭证、统计起点与历史各自独立", async t => {
  const { config, dir } = setup(t);
  const local = createLocalApp(config, path.join(dir, ".env"));
  const server = local.app.listen(0, "127.0.0.1");
  t.after(() => { server.close(); local.close(); });
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const base = "http://127.0.0.1:" + address.port + "/api/";
  let token = "";
  const call = (url: string, body?: unknown, method = body ? "POST" : "GET") => fetch(base + url, {
    method, headers: { "Content-Type": "application/json", "X-Ledger-Session": token },
    body: JSON.stringify(body),
  });
  async function select(ledgerId: string) {
    const result = await call("ledger-session", { ledgerId });
    assert.equal(result.status, 200);
    token = (await result.json()).token;
  }
  assert.equal((await call("imports")).status, 403);
  assert.equal((await call("ledger-session", { ledgerId: "missing" })).status, 403);
  await select("a");
  assert.equal((await (await call("health")).json()).hasFlexCredentials, false);
  assert.equal((await (await call("health")).json()).hasNavCredentials, false);
  assert.equal((await call("settings/flex-credentials", { purpose: "nav", token: "navA", queryId: "4" }, "PUT")).status, 200);
  assert.equal((await call("settings/flex-credentials?purpose=nav", { token: "wrong", queryId: "8" }, "PUT")).status, 400);
  assert.equal((await call("sync/flex?purpose=nav", { purpose: "analysis" })).status, 400);
  assert.equal((await call("sync/flex/preview", { purpose: null })).status, 400);
  const navOnly = await (await call("health")).json();
  assert.equal(navOnly.hasNavCredentials, true);
  assert.equal(navOnly.hasFlexCredentials, false);
  assert.doesNotMatch(JSON.stringify(navOnly), /navA|globalNav|queryId/i);
  assert.equal((await call("sync/flex/preview", { purpose: "nav" })).status, 400);
  assert.equal((await call("settings/flex-credentials", { token: "dummyA", queryId: "2" }, "PUT")).status, 200);
  assert.equal((await call("settings/cutoff-date", { cutoffDate: "2025-03-01" }, "PUT")).status, 200);
  const { pendingId } = await (await call("imports/preview", { xml })).json();
  assert.ok(pendingId);
  const previous = token;
  await select("b");
  assert.equal((await (await call("health")).json()).hasNavCredentials, false);
  assert.equal((await fetch(base + "health", { headers: { "X-Ledger-Session": previous } })).status, 403);
  assert.equal((await call("imports/confirm", { pendingId })).status, 404);
  assert.equal((await call("imports/xml", { xml })).status, 400);
  assert.equal((await call("imports/xml", { xml: other })).status, 200);
  assert.equal((await (await call("health")).json()).hasFlexCredentials, false);
  assert.equal((await (await call("settings")).json()).cutoffDate, null);
  await select("a");
  assert.equal((await call("imports/confirm", { pendingId })).status, 404);
  assert.equal((await (await call("health")).json()).hasFlexCredentials, true);
  assert.equal((await (await call("health")).json()).hasNavCredentials, true);
  assert.equal((await (await call("settings")).json()).cutoffDate, "2025-03-01");
  assert.deepEqual((await (await call("imports")).json()).imports, []);
  assert.equal(fs.existsSync(config.dbPath), false);
});

test("独立模式拒绝旧账本页面的写入", async t => {
  const { config, dir, file } = setup(t);
  fs.unlinkSync(file);
  const local = createLocalApp(config, path.join(dir, ".env"));
  const server = local.app.listen(0, "127.0.0.1");
  t.after(() => { server.close(); local.close(); });
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const base = "http://127.0.0.1:" + address.port + "/api/";
  const response = await fetch(base + "imports/xml", {
    method: "POST", headers: { "Content-Type": "application/xml", "X-Ledger-Session": "old" }, body: xml,
  });
  assert.equal(response.status, 403);
  assert.deepEqual((await (await fetch(base + "imports")).json()).imports, []);
});

test("启动器跳过具名账本，CLI 批量导入先检查全部账户", async t => {
  const { dir } = setup(t);
  // Run a temporary copy so the CLI cannot read the project's .env.
  fs.cpSync("server/src", path.join(dir, "server/src"), { recursive: true });
  fs.symlinkSync(path.resolve("node_modules"), path.join(dir, "node_modules"), "junction");
  fs.writeFileSync(path.join(dir, "first.xml"), xml);
  fs.writeFileSync(path.join(dir, "second.xml"), other);
  const run = (...args: string[]) => spawnSync(process.execPath, ["server/src/cli.ts", ...args], {
    cwd: dir, env: { IBKR_DATA_DIR: dir, IBKR_LEDGER_ID: "a" }, encoding: "utf8",
  });
  assert.equal(run("bootstrap").status, 0);
  assert.equal(fs.existsSync(path.join(dir, "ledgers")), false);
  const result = run("import", "first.xml", "second.xml");
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /账本范围/);
  assert.deepEqual(fs.readdirSync(path.join(ledgerDirectory(dir, "a"), "raw_xml")), []);
  assert.equal(run("import", "first.xml").status, 0);
  const summary = run("summary");
  assert.equal(summary.status, 0);
  const repo = openLocalRepository(loadConfig({ IBKR_DATA_DIR: dir }), { kind: "ledger", ...a });
  try {
    const result = await handleGetPortfolio({ repo, config: loadConfig({ IBKR_DATA_DIR: dir }) });
    const { openCount, closedOrOptionOnlyCount, ...cli } = JSON.parse(summary.stdout);
    assert.deepEqual(cli, JSON.parse(JSON.stringify(result.body)));
  } finally { repo.close(); }
});

test("纯净值报表不会进入分析归档，保留空分析区段兼容性", async t => {
  const { config, dir } = setup(t);
  const repo = openLocalRepository(config, { kind: "ledger", ...a });
  const nav = xml.replace(/<OpenPositions>[\s\S]*?<\/CashTransactions>/, "<EquitySummaryInBase/>");
  try {
    assert.throws(() => repo.previewFlexXml(nav), /持仓分析查询/);
    assert.throws(() => repo.importFlexXml(nav, "manual_file"), /持仓分析查询/);
    const ctx = { config, repo, flexFetch: async () => Buffer.from(nav) };
    assert.equal((await handleSyncFlex(ctx)).status, 502);
    assert.deepEqual(await repo.listImports(), []);
    assert.deepEqual(fs.readdirSync(path.join(ledgerDirectory(dir, "a"), "raw_xml")), []);
    assert.equal((await repo.previewFlexXml(nav.replace("<EquitySummaryInBase/>", "<Trades/>"))).trades.total, 0);
  } finally { repo.close(); }
});
