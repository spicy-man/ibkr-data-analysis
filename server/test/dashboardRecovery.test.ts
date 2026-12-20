import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { dashboardStore as store } from "../../web/src/store.ts";
import { createExpressApp } from "../src/api/expressApp.ts";
import { loadConfig } from "../src/config.ts";
import { SQLiteRepository } from "../src/db/repository.ts";
import { day, statement, stock, trade, xml } from "./fixtures/reconciliation.ts";

test("旧库首页、异日分户、日历和个股流水使用同一副本，刷新失败不回退原库", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dashboard-"));
  const config = loadConfig({ IBKR_DATA_DIR: dir });
  const repo = new SQLiteRepository(config.dbPath, config.archiveDir);
  t.after(() => { repo.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const next = "2025-01-02";
  const dividend = '<CashTransaction currency="USD" reportDate="20250101" transactionID="div" type="Dividends" conid="1" amount="3.25"/>';
  repo.importFlexXml(xml(
    statement(stock(8,80),trade("same",8,10,0,"",next),dividend,"",next) +
    statement(stock(2,20).replace("/>", ' reportDate="20250101"/>'),
      trade("same",2,10) + trade("late",-1,11,1,"",next),"","",next,"U0000002")
  ));
  const db = new DatabaseSync(config.dbPath);
  db.exec("DELETE FROM report_state; DELETE FROM snapshot_dates; UPDATE trades SET quantity='999'");
  db.close();
  repo.setSetting("cutoff_date", day);
  const before = repo.readActivity();
  const server = createExpressApp({ config, repo }).listen(0,"127.0.0.1");
  t.after(() => { server.close(); });
  await once(server,"listening");
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");
  const local = "http://127.0.0.1:" + addr.port;
  const send = globalThis.fetch;
  const requests: string[] = [];
  t.mock.method(globalThis, "fetch", (url: string, init?: RequestInit) => {
    assert.match(url, /^\/api\//);
    requests.push(url);
    return send(local + url, init);
  });

  await store.loadInitial();
  const state = store.getSnapshot();
  assert.equal(state.error,null);
  assert.ok(state.portfolio?.recovery);
  assert.equal(state.portfolio.totalBookCost,null);
  assert.deepEqual(state.portfolio.accounts.map(a => [a.asOfDate,a.openPositions[0]?.openQty]),[[next,"8"],[day,"2"]]);
  assert.deepEqual(state.calendar.map(d => [d.eventDate,d.tradeCount,d.dividends,!!d.excluded]),
    [[next,1,"0",false],[next,1,"0",true],[day,1,"3.25",false]]);
  await store.openLedger("1","", "U0000001");
  assert.deepEqual(store.getSnapshot().ledgerEvents.map(e => e.eventId),["same","div"]);
  assert.equal(store.getSnapshot().ledgerEvents[0]?.quantity,"8");
  await store.openLedger("1","", "U0000002");
  assert.deepEqual(store.getSnapshot().ledgerEvents.map(e => [e.eventId,!!e.excluded]),[["late",true],["same",false]]);
  assert.equal(await store.validateSimulation("1","single"),false);
  assert.deepEqual(repo.readActivity(),before);
  assert.equal(requests.filter(url => url === "/api/recovery-preview").length,1);
  assert.ok(!requests.some(url => /calendar|symbols|simulation-basis/.test(url)));

  await store.updateCutoffDate(next);
  assert.equal(store.getSnapshot().selectedConid,null);
  assert.equal(store.getSnapshot().calendar.length,2);
  await store.openLedger("1","", "U0000001");
  assert.deepEqual(store.getSnapshot().ledgerEvents.map(e => e.eventId),["same"]);
  await store.updateCutoffDate("");
  assert.equal(store.getSnapshot().portfolio?.cutoffDate,null);
  assert.equal(store.getSnapshot().calendar.length,3);
  assert.equal(repo.getSetting("cutoff_date"),day);
  assert.deepEqual(repo.readActivity(),before);
  assert.ok(!requests.some(url => url.includes("/settings/cutoff-date")));
  fs.writeFileSync(repo.listImports()[0]!.filePath!,"broken");
  await store.refreshData();
  const failed = store.getSnapshot();
  assert.match(failed.error ?? "",/无法重建/);
  assert.equal(failed.portfolio,null);
  assert.equal(failed.notice,null);
  assert.deepEqual(failed.imports,[]);
  assert.deepEqual(failed.calendar,[]);
  assert.deepEqual(failed.ledgerEvents,[]);
  assert.ok(!fs.readdirSync(dir).some(name => name.startsWith("review-")));
});
