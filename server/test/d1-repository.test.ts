import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { handleIbkrAnalysisRequest } from "../src/cloudflare/workerHandler.ts";
import {
  D1AnalysisRepository,
  type D1DatabaseLike,
  type D1PreparedStatementLike,
  type D1ResultLike,
} from "../src/db/d1Repository.ts";
import { SQLiteRepository } from "../src/db/repository.ts";
import { computePortfolioCostBasis } from "../src/engine/costBasis.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURES_DIR = path.join(__dirname, "fixtures");
const D1_SCHEMA_SQL = fs.readFileSync(path.join(__dirname, "../src/db/d1Schema.sql"), "utf8");

function createMockD1(): { d1: D1DatabaseLike; raw: DatabaseSync } {
  const raw = new DatabaseSync(":memory:");
  raw.exec("PRAGMA foreign_keys = ON;");
  raw.exec(D1_SCHEMA_SQL);

  class MockStmt implements D1PreparedStatementLike {
    readonly #sql: string;
    #params: unknown[] = [];

    constructor(sql: string) {
      this.#sql = sql;
    }

    bind(...values: unknown[]): D1PreparedStatementLike {
      this.#params = values;
      return this;
    }

    async all<T = Record<string, unknown>>(): Promise<D1ResultLike<T>> {
      const stmt = raw.prepare(this.#sql);
      const rows = stmt.all(...(this.#params as never[])) as T[];
      return { results: rows };
    }

    async first<T = Record<string, unknown>>(): Promise<T | null> {
      const stmt = raw.prepare(this.#sql);
      const row = stmt.get(...(this.#params as never[])) as T | undefined;
      return row ?? null;
    }

    async run(): Promise<D1ResultLike> {
      const stmt = raw.prepare(this.#sql);
      const res = stmt.run(...(this.#params as never[]));
      return {
        meta: {
          changes: Number(res.changes ?? 0),
          last_row_id: Number(res.lastInsertRowid ?? 0),
        },
      };
    }

    execSync(): D1ResultLike {
      const stmt = raw.prepare(this.#sql);
      if (/^\s*SELECT\b/i.test(this.#sql)) {
        return { results: stmt.all(...(this.#params as never[])) as Record<string, unknown>[] };
      }
      const res = stmt.run(...(this.#params as never[]));
      return {
        meta: {
          changes: Number(res.changes ?? 0),
          last_row_id: Number(res.lastInsertRowid ?? 0),
        },
      };
    }
  }

  const d1: D1DatabaseLike = {
    prepare(query: string) {
      return new MockStmt(query);
    },
    async batch<T = Record<string, unknown>>(statements: D1PreparedStatementLike[]): Promise<D1ResultLike<T>[]> {
      raw.exec("BEGIN");
      try {
        const results: D1ResultLike<T>[] = [];
        for (const s of statements) {
          results.push((s as MockStmt).execSync() as D1ResultLike<T>);
        }
        raw.exec("COMMIT");
        return results;
      } catch (err) {
        raw.exec("ROLLBACK");
        throw err;
      }
    },
  };

  return { d1, raw };
}

test("D1AnalysisRepository matches SQLiteRepository on sample_u1_u2 and overlap fixtures", async () => {
  const xml1 = fs.readFileSync(path.join(FIXTURES_DIR, "sample_u1_u2.xml"), "utf8");
  const xml2 = fs.readFileSync(path.join(FIXTURES_DIR, "sample_u1_overlap.xml"), "utf8");
  const navXml = fs.readFileSync(path.join(FIXTURES_DIR, "sample_nav_u1_u2.xml"), "utf8");

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ibkr-d1-parity-"));
  try {
    const sqliteRepo = new SQLiteRepository(path.join(tmpDir, "local.db"), path.join(tmpDir, "raw"));
    const { d1, raw } = createMockD1();
    try {
      const d1Repo = new D1AnalysisRepository(d1, "default");

      const sq1 = sqliteRepo.importFlexXml(xml1, "manual_file");
      const d1_1 = await d1Repo.importFlexXml(xml1, "manual_file");
      assert.equal(d1_1.alreadyImported, false);
      assert.equal(d1_1.tradesInserted, sq1.tradesInserted);
      assert.equal(d1_1.cashTxInserted, sq1.cashTxInserted);
      assert.equal(d1_1.positionsUpserted, sq1.positionsUpserted);

      // Re-importing same XML is idempotent.
      const d1_dup = await d1Repo.importFlexXml(xml1, "manual_file");
      assert.equal(d1_dup.alreadyImported, true);
      assert.equal(d1_dup.tradesInserted, 0);

      // Overlapping XML import matches SQLite counts.
      const sq2 = sqliteRepo.importFlexXml(xml2, "manual_file");
      const d1_2 = await d1Repo.importFlexXml(xml2, "manual_file");
      assert.equal(d1_2.tradesInserted, sq2.tradesInserted);
      assert.equal(d1_2.tradesSkipped, sq2.tradesSkipped);
      assert.equal(d1_2.cashTxInserted, sq2.cashTxInserted);

      // Equity NAV import parity.
      const sqNav = sqliteRepo.importEquityXml(navXml);
      const d1Nav = await d1Repo.importEquityXml(navXml);
      assert.equal(d1Nav.snapshotsUpserted, sqNav.snapshotsUpserted);
      assert.equal(d1Nav.latestReportDate, sqNav.latestReportDate);

      // Computed portfolio summary is byte-for-byte identical.
      const sqAct = sqliteRepo.readActivity("2025-01-01", true);
      const d1Act = await d1Repo.readActivity("2025-01-01", true);
      const sqSummary = computePortfolioCostBasis(
        sqAct.positions, sqAct.trades, sqAct.cash, "2025-01-01", sqAct.equitySummaries,
      );
      const d1Summary = computePortfolioCostBasis(
        d1Act.positions, d1Act.trades, d1Act.cash, "2025-01-01", d1Act.equitySummaries,
      );
      assert.deepEqual(d1Summary, sqSummary);
    } finally {
      sqliteRepo.close();
      raw.close();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("D1AnalysisRepository isolates ledgers with identical business IDs", async () => {
  const xml = fs.readFileSync(path.join(FIXTURES_DIR, "sample_u1_u2.xml"), "utf8");
  const { d1, raw } = createMockD1();
  try {
    const repoA = new D1AnalysisRepository(d1, "default");
    const repoB = new D1AnalysisRepository(d1, "ledger-2");

    const resA = await repoA.importFlexXml(xml, "manual_file");
    const resB = await repoB.importFlexXml(xml, "manual_file");

    assert.equal(resA.alreadyImported, false);
    assert.equal(resB.alreadyImported, false);
    assert.equal(resA.tradesInserted, resB.tradesInserted);

    await repoA.setSetting("cutoff_date", "2025-01-01");
    await repoB.setSetting("cutoff_date", "2025-06-01");
    assert.equal(await repoA.getSetting("cutoff_date"), "2025-01-01");
    assert.equal(await repoB.getSetting("cutoff_date"), "2025-06-01");
  } finally {
    raw.close();
  }
});

test("Cloudflare workerHandler supports preview/confirm, portfolio, and encrypted Flex credentials", async () => {
  const xml = fs.readFileSync(path.join(FIXTURES_DIR, "sample_u1_u2.xml"), "utf8");
  const { d1, raw } = createMockD1();
  try {
    const env = {
      ANALYSIS_DB: d1,
      SESSION_SECRET: "test-session-secret-for-unit-test",
    };

    // Preview XML -> stages in D1 pending_imports.
    const prevResp = await handleIbkrAnalysisRequest(
      new Request("https://example.test/ibkr/api/imports/preview", {
        method: "POST",
        headers: { "Content-Type": "application/xml" },
        body: xml,
      }),
      env,
    );
    assert.equal(prevResp.status, 200);
    const prevBody = (await prevResp.json()) as { pendingId: string; preview: { trades: { new: number } } };
    assert.ok(prevBody.pendingId);
    assert.ok(prevBody.preview.trades.new > 0);

    // Confirm import.
    const confResp = await handleIbkrAnalysisRequest(
      new Request("https://example.test/ibkr/api/imports/confirm", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ pendingId: prevBody.pendingId, overwrite: false }),
      }),
      env,
    );
    assert.equal(confResp.status, 200);
    const confBody = (await confResp.json()) as { tradesInserted: number };
    assert.equal(confBody.tradesInserted, prevBody.preview.trades.new);

    // Query portfolio.
    const portResp = await handleIbkrAnalysisRequest(
      new Request("https://example.test/ibkr/api/portfolio"),
      env,
    );
    assert.equal(portResp.status, 200);
    const portBody = (await portResp.json()) as { openPositions: unknown[] };
    assert.ok(portBody.openPositions.length > 0);

    // Save encrypted Flex credentials (analysis) and verify plaintext is never stored in DB.
    const credResp = await handleIbkrAnalysisRequest(
      new Request("https://example.test/ibkr/api/settings/flex-credentials", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ purpose: "analysis", token: "FAKE999TOKEN", queryId: "123456" }),
      }),
      env,
    );
    assert.equal(credResp.status, 200);

    const stored = raw
      .prepare("SELECT ciphertext, iv, query_id_hint FROM analysis_credentials WHERE ledger_id = 'default' AND purpose = 'analysis'")
      .get() as { ciphertext: string; iv: string; query_id_hint: string };
    assert.ok(stored.ciphertext);
    assert.ok(!stored.ciphertext.includes("FAKE999TOKEN"));
    assert.equal(stored.query_id_hint, "**3456");

    const healthResp = await handleIbkrAnalysisRequest(
      new Request("https://example.test/ibkr/api/health"),
      env,
    );
    const healthBody = (await healthResp.json()) as { hasFlexCredentials: boolean; hasFlexToken: boolean };
    assert.equal(healthBody.hasFlexToken, true);
    assert.equal(healthBody.hasFlexCredentials, true);
  } finally {
    raw.close();
  }
});
