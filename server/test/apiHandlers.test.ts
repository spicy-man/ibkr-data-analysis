import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  handleGetCalendar,
  handleGetPortfolio,
  handleGetSettings,
  handleGetSymbolLedger,
  handleHealth,
  handleImportXml,
  handleListImports,
  handleSetCutoffDate,
  handleSyncFlex,
  type ApiContext,
} from "../src/api/handlers.ts";
import { loadConfig } from "../src/config.ts";
import { SQLiteRepository } from "../src/db/repository.ts";
import { FlexApiError } from "../src/sync/flexClient.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE_XML = path.join(__dirname, "fixtures", "sample_u1_u2.xml");

function withContext(
  fn: (ctx: ApiContext) => void | Promise<void>,
  flexFetch?: () => Promise<Buffer>,
): Promise<void> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ibkr-api-"));
  const config = loadConfig({ IBKR_DATA_DIR: dir, IBKR_DEFAULT_CUTOFF_DATE: "2025-01-01" });
  const repo = new SQLiteRepository(config.dbPath, config.archiveDir);
  const ctx: ApiContext = { repo, config, flexFetch };
  return Promise.resolve(fn(ctx)).finally(() => {
    repo.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
}

test("API handlers cover full import, cutoff switching, portfolio, calendar, and drill-down", async () => {
  const xmlText = fs.readFileSync(FIXTURE_XML, "utf8");
  await withContext(async (ctx) => {
    assert.equal((await handleHealth(ctx)).status, 200);
    assert.deepEqual((await handleGetSettings(ctx)).body, { cutoffDate: "2025-01-01" });

    const badImport = await handleImportXml(ctx, { xml: "<broken" });
    assert.equal(badImport.status, 400);

    const imp = await handleImportXml(ctx, xmlText);
    assert.equal(imp.status, 200);
    assert.equal(((await handleListImports(ctx)).body as { imports: unknown[] }).imports.length, 1);

    const fullPortfolio = await handleGetPortfolio(ctx);
    assert.equal(fullPortfolio.status, 200);
    const body = fullPortfolio.body as {
      openPositions: Array<{ dilutedTotalCost: string }>;
      closedOrOptionOnly: unknown[];
    };
    assert.equal(body.openPositions[0]?.dilutedTotalCost, "16823.05");
    assert.equal(body.closedOrOptionOnly.length, 1);

    // Update cutoffDate to March 1 and verify instant recalculation
    assert.equal((await handleSetCutoffDate(ctx, { cutoffDate: "bad-date" })).status, 400);
    assert.equal((await handleSetCutoffDate(ctx, { cutoffDate: "2025-03-01" })).status, 200);

    const marchPortfolio = (await handleGetPortfolio(ctx)).body as {
      openPositions: Array<{ dilutedTotalCost: string }>;
      closedOrOptionOnly: unknown[];
    };
    assert.equal(marchPortfolio.openPositions[0]?.dilutedTotalCost, "17541");
    assert.equal(marchPortfolio.closedOrOptionOnly.length, 0);

    const calendar = (await handleGetCalendar(ctx)).body as { entries: Array<{ eventDate: string }> };
    assert.deepEqual(calendar.entries.map((e) => e.eventDate), ["2025-03-21", "2025-03-10"]);

    const ledger = (await handleGetSymbolLedger(ctx, "4815747")).body as {
      events: Array<{ eventId: string }>;
    };
    assert.deepEqual(ledger.events.map((e) => e.eventId), ["100003", "200002", "200001"]);
  });
});

test("handleSyncFlex imports fetched statement idempotently and maps API errors to 502", async () => {
  const xmlBuf = fs.readFileSync(FIXTURE_XML);
  await withContext(
    async (ctx) => {
      const first = await handleSyncFlex(ctx);
      assert.equal(first.status, 200);
      assert.equal((first.body as { alreadyImported: boolean }).alreadyImported, false);

      const second = await handleSyncFlex(ctx);
      assert.equal(second.status, 200);
      assert.equal((second.body as { alreadyImported: boolean }).alreadyImported, true);
    },
    async () => xmlBuf,
  );

  await withContext(
    async (ctx) => {
      const fail = await handleSyncFlex(ctx);
      assert.equal(fail.status, 502);
      assert.equal((fail.body as { code: string | null }).code, "1012");
    },
    async () => {
      throw new FlexApiError("Token expired", "1012");
    },
  );
});

test("预览、日历与持仓版本一致，两种推演拒绝旧版本及局部待核", async () => {
  const { handleSimulationBasis } = await import("../src/api/handlers.ts");
  const xml = fs.readFileSync(FIXTURE_XML, "utf8");
  await withContext(async ctx => {
    const preview = await ctx.repo.previewFlexXml(xml, ctx.config.defaultCutoffDate);
    assert.deepEqual(await ctx.repo.listImports(), []);
    await ctx.repo.importFlexXml(xml, "manual_file");
    const read = async () => (await handleGetPortfolio(ctx)).body as import("../../shared/src/types.ts").PortfolioSummary;
    const original = await read();
    assert.deepEqual(preview.projected?.keep, original);
    const calendar = (await handleGetCalendar(ctx)).body as typeof original;
    assert.deepEqual(calendar.integrity, original.integrity);
    const check = async (version: string, code: number, underlyingConid = "4815747") => {
      for (const kind of ["single", "batches"]) {
        const res = await handleSimulationBasis(ctx, { kind, version, underlyingConid, status: "ready" });
        assert.equal(res.status, code);
      }
    };
    await check(original.version, 200);
    await handleSetCutoffDate(ctx, { cutoffDate: "2025-02-01" });
    await check(original.version, 409);
    const changed = await read();
    const edited = xml.replace('fifoPnlRealized="218.95"', 'fifoPnlRealized="220"');
    const correction = await ctx.repo.importFlexXml(edited, "manual_file", { overwrite: true });
    await check(changed.version, 409);
    const corrected = await read();
    await ctx.repo.deleteImport!(correction.importId, correction.sha256);
    await check(corrected.version, 409);
    await check(changed.version, 409);
    await ctx.repo.importFlexXml(xml.replace('fifoPnlRealized="300.00"', ""), "manual_file");
    const partial = await read();
    assert.equal(partial.status, "review");
    assert.equal(partial.totalDilutedCost, null);
    await check(partial.version, 200);
    await ctx.repo.importFlexXml(xml.replace('fifoPnlRealized="218.95"', ""), "manual_file");
    const blocked = await read();
    assert.equal(blocked.openPositions[0]?.dilutedUnitCost, null);
    await check(blocked.version, 409);
  });
});

test("日历和标的明细单列快照后流水，保留隔离原因", async () => {
  const xml = fs.readFileSync(FIXTURE_XML, "utf8");
  await withContext(async ctx => {
    await ctx.repo.importFlexXml(xml, "manual_file");
    const later = xml.replace(/<OpenPositions>[\s\S]*?<\/OpenPositions>/g, "")
      .replaceAll("20250331", "20250402").replace('tradeID="100001"', 'tradeID="100011"')
      .replace('tradeDate="20250115"', 'tradeDate="20250401"');
    await ctx.repo.importFlexXml(later, "manual_file");
    const calendar = (await handleGetCalendar(ctx)).body as {
      entries: { eventDate: string }[]; excluded: { stockRealizedPnl: string }[];
      integrity: import("../../shared/src/types.ts").ImportIntegrity;
    };
    assert.equal(calendar.entries.some(e => e.eventDate === "2025-04-01"), false);
    assert.equal(calendar.excluded[0]?.stockRealizedPnl, "499");
    assert.match(calendar.integrity.coverage[0]!.sections.flatMap(s => s.reasons).join(), /HKD/);
    const ledger = (await handleGetSymbolLedger(ctx, "4815747")).body as { excluded: { eventId: string }[] };
    assert.equal(ledger.excluded[0]?.eventId, "100011");
  });
});
