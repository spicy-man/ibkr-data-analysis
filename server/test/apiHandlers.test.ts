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
