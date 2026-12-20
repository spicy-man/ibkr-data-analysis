import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { loadConfig } from "../src/config.ts";
import { openLocalRepository } from "../src/db/local.ts";
import type { AnalysisRepository } from "../src/db/analysisRepository.ts";
import { SQLiteRepository } from "../src/db/repository.ts";
import {
  handleCancelImport, handleConfirmImport, handleGetPortfolio, handleHealth,
  handlePreviewXml, handleSetCutoffDate, type ApiContext,
} from "../src/api/handlers.ts";

const xml = fs.readFileSync(new URL("./fixtures/sample_u1_u2.xml", import.meta.url), "utf8");

test("standalone reopens the original database, named ledgers isolate accounts, archives and settings", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ibkr-scope-"));
  const config = loadConfig({ IBKR_DATA_DIR: dir });
  const legacy = new SQLiteRepository(config.dbPath, config.archiveDir);
  legacy.importFlexXml(xml);
  legacy.close();
  const standalone = openLocalRepository(config, { kind: "standalone" });
  const a = openLocalRepository(config, { kind: "ledger", accountIds: ["U0000001", "U0000002"], ledgerId: "A" });
  const b = openLocalRepository(config, { kind: "ledger", accountIds: ["U0000001", "U0000002"], ledgerId: "B" });
  t.after(() => {
    for (const repo of [a, b, standalone]) repo.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  assert.throws(() => openLocalRepository(config, { kind: "ledger", accountIds: ["U0000001", "U0000002"], ledgerId: " " }));
  assert.equal((await standalone.listImports()).length, 1);
  assert.equal((await a.listImports()).length, 0);
  await a.setSetting("cutoff_date", "2025-01-01");
  assert.equal((await a.importFlexXml(xml, "manual_file")).alreadyImported, false);
  assert.equal((await a.importFlexXml(xml, "manual_file")).alreadyImported, true);
  const snapshot = await a.readActivity();
  assert.deepEqual(new Set(snapshot.positions.map(p => p.accountId)), new Set(["U0000001", "U0000002"]));
  assert.equal(snapshot.trades.length, 4);
  assert.equal(snapshot.cash.length, 4);
  assert.deepEqual(await b.readActivity(), { positions: [], equitySummaries: [], cash: [], trades: [] });
  assert.equal(await b.getSetting("cutoff_date"), null);
  assert.equal((await b.previewFlexXml(xml)).alreadyImported, false);
  assert.equal((await b.importFlexXml(xml, "manual_file")).alreadyImported, false);
  const paths = await Promise.all([a, b, standalone].map(async repo => (await repo.listImports())[0]?.filePath));
  assert.equal(new Set(paths).size, 3);
  assert.ok(paths.every(file => file && fs.existsSync(file)));
  const reopened = openLocalRepository(config, { kind: "ledger", accountIds: ["U0000001", "U0000002"], ledgerId: "A" });
  try {
    assert.equal(await reopened.getSetting("cutoff_date"), "2025-01-01");
    assert.deepEqual(await reopened.readActivity(), snapshot);
  } finally {
    reopened.close();
  }
});

test("async repository supports preview, single confirmation and portfolio without leaking pending IDs", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ibkr-async-"));
  const config = loadConfig({ IBKR_DATA_DIR: dir });
  const local = openLocalRepository(config, { kind: "ledger", accountIds: ["U0000001", "U0000002"], ledgerId: "A" });
  const other = openLocalRepository(config, { kind: "ledger", accountIds: ["U0000001", "U0000002"], ledgerId: "B" });
  t.after(() => {
    local.close();
    other.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2025, 4, 1) });
  let writes = 0;
  let failNext = false;
  const repo: AnalysisRepository = {
    readActivity: async (...args) => local.readActivity(...args),
    listImports: async () => local.listImports(),
    previewFlexXml: async input => local.previewFlexXml(input),
    importFlexXml: async (...args) => {
      if (failNext) {
        failNext = false;
        throw new Error("storage unavailable");
      }
      writes++;
      await Promise.resolve();
      return local.importFlexXml(...args);
    },
    getSetting: async key => local.getSetting(key),
    setSetting: async (...args) => local.setSetting(...args),
  };
  const ctx: ApiContext = { config, repo };
  const { pendingId } = (await handlePreviewXml(ctx, xml)).body as { pendingId: string };
  failNext = true;
  await assert.rejects(handleConfirmImport(ctx, { pendingId }), /storage unavailable/);
  const wrong = { ...ctx, repo: other };
  handleCancelImport(wrong, pendingId);
  assert.equal((await handleConfirmImport(wrong, { pendingId })).status, 404);
  const results = await Promise.all([handleConfirmImport(ctx, { pendingId }), handleConfirmImport(ctx, { pendingId })]);
  assert.deepEqual(results.map(r => r.status), [200, 404]);
  const expired = (await handlePreviewXml(ctx, xml)).body as { pendingId: string };
  t.mock.timers.tick(30 * 60 * 1000);
  assert.equal((await handleConfirmImport(ctx, expired)).status, 404);
  assert.equal(ctx.pendingImports?.size, 0);
  assert.equal(writes, 1);
  assert.equal((await other.listImports()).length, 0);
  assert.equal(((await handleHealth(ctx)).body as { importCount: number }).importCount, 1);
  await handleSetCutoffDate(ctx, { cutoffDate: "2025-03-01" });
  const body = (await handleGetPortfolio(ctx)).body as { openPositions: { dilutedTotalCost: string }[] };
  assert.equal(body.openPositions[0]?.dilutedTotalCost, "17541");
});

test("删除需要匹配导入 ID 和摘要，成功后旧预览失效，失败不回显内部信息", async t => {
  const { handleDeleteImport } = await import("../src/api/handlers.ts");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ibkr-delete-"));
  const config = loadConfig({ IBKR_DATA_DIR: dir });
  const repo = openLocalRepository(config, { kind: "standalone" });
  t.after(() => {
    repo.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const ctx = { config, repo };
  const { importId, sha256 } = await repo.importFlexXml(xml, "manual_file");
  const { pendingId } = (await handlePreviewXml(ctx, xml)).body as { pendingId: string };
  assert.equal((await handleDeleteImport(ctx, "1.5", { sha256 })).status, 400);
  assert.equal((await handleDeleteImport(ctx, String(importId), {})).status, 400);
  assert.equal((await handleDeleteImport(ctx, String(importId), { sha256: "0".repeat(64) })).status, 404);
  assert.equal((await repo.listImports()).length, 1);
  assert.equal((await handleDeleteImport(ctx, String(importId), { sha256 })).status, 200);
  assert.equal((await handleConfirmImport(ctx, { pendingId })).status, 404);
  assert.equal((await repo.listImports()).length, 0);
  repo.deleteImport = () => { throw new Error("private detail"); };
  const failed = await handleDeleteImport(ctx, String(importId), { sha256 });
  assert.equal(failed.status, 409);
  assert.doesNotMatch(JSON.stringify(failed.body), /private detail/);
});
