import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  handleConfirmImport,
  handleGetPortfolio,
  handlePreviewXml,
  type ApiContext,
} from "../src/api/handlers.ts";
import { SQLiteRepository } from "../src/db/repository.ts";
import type { ImportPreview } from "../../shared/src/types.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE = fs.readFileSync(path.join(__dirname, "fixtures", "sample_u1_u2.xml"), "utf8");
const CORRECTED = FIXTURE.replace('proceeds="6500.00" ibCommission="-1.00" fifoPnlRealized="499.00"', 'proceeds="6500.00" ibCommission="-1.00" fifoPnlRealized="480.00"');

async function withRepo(fn: (repo: SQLiteRepository) => void | Promise<void>): Promise<void> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ibkr-prev-"));
  const repo = new SQLiteRepository(path.join(dir, "ibkr.db"), path.join(dir, "raw"));
  try {
    await fn(repo);
  } finally {
    repo.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test("预览不落库，且给出新增数量与日历分布", async () => {
  await withRepo(async (repo) => {
    const p = repo.previewFlexXml(FIXTURE);
    assert.equal(p.trades.new, 4);
    assert.equal(p.cashTransactions.new, 4);
    assert.equal(p.alreadyImported, false);
    assert.ok(p.calendar.length > 0);
    assert.equal(p.positions.added.length, 3);
    assert.equal(repo.listImports().length, 0);
    assert.equal(repo.listTrades().length, 0);
  });
});

test("导入后再预览同一份：全部为已存在，无变化", async () => {
  await withRepo(async (repo) => {
    repo.importFlexXml(FIXTURE, "manual_file");
    const p = repo.previewFlexXml(FIXTURE);
    assert.equal(p.alreadyImported, true);
    assert.equal(p.trades.new, 0);
    assert.equal(p.trades.unchanged, 4);
    assert.equal(p.trades.changed, 0);
    assert.equal(p.positions.added.length + p.positions.removed.length + p.positions.changed.length, 0);
  });
});

test("内容被更正的已有记录：预览标记为变化，必须明确保留或覆盖", async () => {
  await withRepo(async (repo) => {
    repo.importFlexXml(FIXTURE, "manual_file");
    const p = repo.previewFlexXml(CORRECTED);
    assert.equal(p.trades.changed, 1);
    assert.equal(p.changedRecords[0]?.fields[0]?.field, "fifo_pnl_realized");

    assert.throws(() => repo.importFlexXml(CORRECTED, "flex_api"), /选择保留或覆盖/);
    const keep = repo.importFlexXml(CORRECTED, "flex_api", { overwrite: false });
    assert.equal(keep.tradesUpdated, 0);
    assert.equal(repo.listTrades().find((t) => t.tradeId === "100001")?.fifoPnlRealized, "499");
  });
  await withRepo(async (repo) => {
    repo.importFlexXml(FIXTURE, "manual_file");
    const res = repo.importFlexXml(CORRECTED, "flex_api", { overwrite: true });
    assert.equal(res.tradesUpdated, 1);
    assert.match(
      repo.listTrades().find((t) => t.tradeId === "100001")?.fifoPnlRealized ?? "",
      /^480/,
    );
  });
});

test("API：预览暂存 → 确认导入；过期 id 返回 404", async () => {
  await withRepo(async (repo) => {
    const ctx = { repo, config: {} as ApiContext["config"] } as ApiContext;
    const res = await handlePreviewXml(ctx, FIXTURE);
    assert.equal(res.status, 200);
    const body = res.body as { pendingId: string; preview: ImportPreview };
    assert.equal(repo.listImports().length, 0);
    const done = await handleConfirmImport(ctx, { pendingId: body.pendingId });
    assert.equal(done.status, 200);
    assert.equal(repo.listImports().length, 1);
    assert.equal((await handleConfirmImport(ctx, { pendingId: body.pendingId })).status, 404);
  });
});

test("前一份确认后，排队预览必须先刷新冲突再选择", async () => {
  await withRepo(async repo => {
    const ctx: ApiContext = { repo, config: {} as ApiContext["config"] };
    const first = (await handlePreviewXml(ctx, CORRECTED)).body as { pendingId: string };
    repo.importFlexXml(FIXTURE);
    const stale = await handleConfirmImport(ctx, { pendingId: first.pendingId, overwrite: true });
    assert.equal(stale.status, 409);
    const next = stale.body as { pendingId: string; preview: ImportPreview };
    assert.equal(next.preview.trades.changed, 1);
    assert.deepEqual(next.preview.sameDayChanges, []);
    assert.equal(repo.listImports().length, 1);
    assert.equal((await handleConfirmImport(ctx, { pendingId: next.pendingId })).status, 400);
    assert.equal((await handleConfirmImport(ctx, { pendingId: next.pendingId, overwrite: true })).status, 200);
  });
});

test("案例 6b 无快照的流水不认作清仓，补齐该户快照后恢复，撤销再阻断", async () => {
  await withRepo(async repo => {
    const ctx: ApiContext = { repo, config: {} as ApiContext["config"] };
    const xml = fs.readFileSync(path.join(__dirname, "fixtures", "sample_u1_overlap.xml"), "utf8");
    repo.importFlexXml(xml.replace(/<OpenPositions>[\s\S]*?<\/OpenPositions>/, ""));
    assert.equal((await handleGetPortfolio(ctx)).status, 409);
    repo.importFlexXml(xml.replaceAll("U0000001", "U0000002"));
    assert.equal((await handleGetPortfolio(ctx)).status, 409);
    const item = repo.importFlexXml(xml);
    assert.equal((await handleGetPortfolio(ctx)).status, 200);
    repo.deleteImport(item.importId, item.sha256);
    assert.equal((await handleGetPortfolio(ctx)).status, 409);
  });
});
