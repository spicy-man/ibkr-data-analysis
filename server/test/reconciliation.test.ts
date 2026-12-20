import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { loadConfig } from "../src/config.ts";
import { SQLiteRepository } from "../src/db/repository.ts";
import type { PortfolioSummary, Reconciliation } from "../../shared/src/types.ts";
import { createExpressApp } from "../src/api/expressApp.ts";
import { once } from "node:events";
import { action, buys, day, leg, opening, option, statement, stock, trade, xml } from "./fixtures/reconciliation.ts";

function setup(t: TestContext, body: string) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "controls-"));
  const config = loadConfig({ IBKR_DATA_DIR: dir });
  const repo = new SQLiteRepository(config.dbPath, config.archiveDir);
  t.after(() => { repo.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  repo.importFlexXml(xml(body), "manual_file");
  return { repo, config };
}
function verify(t: TestContext, body: string, expected: Record<string,string>) {
  const { repo } = setup(t, body);
  const result = repo.reconcile(null);
  assert.deepEqual(result.issues, []);
  assert.deepEqual(result.lines.filter(l => l.difference !== "0").slice(0,4), []);
  for (const [field, value] of Object.entries(expected))
    assert.equal(result.lines.find(l => l.field === field)?.system, value, field);
  return result;
}

test("1, 2: independent FIFO components, repeated lots and 10001 trades", t => {
  verify(t, opening() + statement(stock(100,12000),buys),
    { 账面:"12000", 股票已实现:"3000", 摊薄成本:"9000", 摊薄单价:"90" });
  const pairs = (n: number, price: number) => Array.from({length:n}, (_,i) =>
    trade("buy"+i,10,125) + trade("sell"+i,-10,price,price === 125 ? 0 : i < 10 ? 60 : 10)).join("");
  verify(t, opening() + statement(stock(100,12500),buys + pairs(20,126)),
    { 成交去重后:"43", 账面:"12500", 股票已实现:"3700", 摊薄单价:"88" });
  verify(t, opening() + statement(stock(100,12000),pairs(4999,125) + buys), { 成交去重后:"10001", 摊薄单价:"90" });
});

test("3, 4a: open premiums, partial close, explicit expiry only", t => {
  verify(t, opening(stock(100,10000)) + statement(stock(100,10000)+option(-1,-200)+option(-1,-100,"3"),
    leg("c",-1,2,0,false)+leg("p",-1,1,0,false,"","3",true)), { 摊薄单价:"100", 期权已实现:"0" });
  const trades = buys + leg("o",-2,2,0,false) + leg("x",1,0.5,150,true);
  verify(t, opening()+statement(stock(100,12000)+option(-1,-200),trades), { 摊薄单价:"88.5", 期权已实现:"150" });
  verify(t, opening()+statement(stock(100,12000),trades + leg("z",1,0,200,true,"Ep")),
    { 摊薄单价:"86.5", 期权已实现:"350" });
  for (const extra of ["",leg("z",1,0,200,true)]) {
    const { repo } = setup(t, opening()+statement(stock(100,12000),trades+extra));
    assert.ok(repo.reconcile(null).lines.some(l => l.difference !== "0"));
  }
});

test("4b: premium transferred once, missing, cross-day, ambiguous or mismatched legs blocked", t => {
  for (const put of [false,true]) {
    const code = put ? "A" : "Ex";
    const opts = leg("o",put ? -1 : 1,put ? 1 : 2,0,false,"","2",put) +
      leg("c",put ? 1 : -1,0,0,true,code,"2",put);
    const delivery = trade("d",100,put ? 90 : 100,0,`openCloseIndicator="O" notes="${code}"`);
    const body = (trades: string) => opening()+statement(stock(100,put ? 8900 : 10200),trades,"","","2025-01-02");
    verify(t,body(opts+delivery), { 摊薄单价:put ? "89":"102", 期权已实现:"0" });
    for (const bad of [opts, delivery, opts+delivery.replace(day,"2025-01-02"), opts.replace('multiplier="100"','multiplier="10"')+delivery,
      opts+delivery+delivery.replace('"d"','"e"')]) {
      const { repo } = setup(t, body(bad));
      assert.throws(() => repo.reconcile(null,repo.reconcile(null).fingerprint));
    }
  }
});

test("5, 5a: signed cash, interest excluded and commissions already in basis", t => {
  const cash = ["Dividends","Payment In Lieu Of Dividends","Withholding Tax","Other Fees","Broker Interest Paid"]
    .map((type,i) => `<CashTransaction currency="USD" reportDate="${day}" transactionID="${i}" type="${type}" conid="1" amount="${[100,20,-15,-5,-7][i]}"/>`).join("");
  verify(t,opening()+statement(stock(100,12000),buys,cash),{ 摊薄单价:"89", 股息及替代股息:"120", 预扣税:"-15", 个股费用:"-5", 账户利息:"-7" });
  verify(t,opening()+statement(stock(50,5000.5),trade("a",100,100,0,'ibCommission="-1"')+
    trade("b",-50,110,498.5,'ibCommission="-1"')), { 摊薄单价:"90.04", 账面:"5000.5", 股票已实现:"498.5" });
});

test("10, 10a: splits and cash in lieu retained separately", t => {
  verify(t,opening(stock(100,10000))+statement(stock(200,10000),"","",action("FS",100,"2:1")), { 账面:"10000", 摊薄单价:"50" });
  verify(t,opening(stock(200,10000))+statement(stock(100,10000),"","",action("RS",-100,"1:2")), { 账面:"10000", 摊薄单价:"100" });
  const exchange = action("TC",-100,"1:3",'newConid="2" proceeds="120" realizedPnl="20" oldCost="10000" newCost="9900"');
  verify(t,opening(stock(100,10000))+statement(stock(33,9900,"2"),"","",exchange),
    { 账面:"9900", 摊薄单价:"300", 零股成本:"100", "旧股零股收益（单列）":"20" });
  for (const a of ["",exchange.replace('newConid="2"',""),exchange.replace("USD","EUR"),action("SO",33,"1:3")]) {
    const { repo } = setup(t,opening(stock(100,10000))+statement(stock(33,9900,"2"),"","",a));
    assert.ok(repo.reconcile(null).lines.some(l => l.difference !== "0"));
  }
});

test("offsetting accounts, equal unit cost and sub-cent drift cannot pass", t => {
  const { repo, config } = setup(t,opening()+statement(stock(100,12000),buys)+opening("","U0000002")+
    statement(stock(100,12000),buys,"","",day,"U0000002"));
  const db = new DatabaseSync(config.dbPath);
  t.after(() => db.close());
  for (const [a,b,diff] of [["11990","2990","10"],["11000","2000","1000"],["11999.99999999","2999.99999999","0.00000001"]] as const) {
    db.prepare("UPDATE position_snapshots SET cost_basis_money = CASE WHEN account_id='U0000001' THEN ? ELSE '12010' END").run(a);
    db.prepare("UPDATE trades SET fifo_pnl_realized = CASE WHEN account_id='U0000001' THEN ? ELSE '3010' END WHERE quantity='-100'").run(b);
    const result = repo.reconcile(null);
    const at = (field: string) => result.lines.filter(l => l.field === field).map(l => l.difference);
    assert.deepEqual(at("摊薄单价"),["0","0"]);
    assert.deepEqual(at("账面"),[diff,"10"]);
    assert.deepEqual(at("股票已实现"),[diff,"10"]);
    assert.throws(() => repo.reconcile(null,result.fingerprint));
  }
});

test("empty, missing opening and missing field block confirmation", t => {
  for (const body of [opening()+statement(),statement(stock(100,12000),buys),
    opening()+statement(stock(100,12000).replace('costBasisMoney="12000"',''),buys)]) {
    const { repo } = setup(t,body);
    const result = repo.reconcile(null);
    assert.ok(result.issues.length || result.lines.some(l => l.difference === null));
    assert.throws(() => repo.reconcile(null,result.fingerprint));
  }
});

test("API binds confirmation to cutoff, versions, corrections and undo", async t => {
  const { repo, config } = setup(t,opening()+statement(stock(100,12000),buys));
  const server = createExpressApp({ repo, config }).listen(0,"127.0.0.1");
  t.after(() => { server.close(); });
  await once(server,"listening");
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");
  const url = "http://127.0.0.1:" + addr.port + "/api/reconciliation";
  const post = (confirm?: string) => fetch(url,{ method:"POST", headers:{"Content-Type":"application/json"}, body:JSON.stringify({ confirm }) });
  const read = async (confirm?: string) => (await (await post(confirm)).json()) as Reconciliation;
  const first = await read();
  assert.equal(first.verified,false);
  assert.equal((await read(first.fingerprint)).verified,true);
  assert.equal((await read()).verified,true);
  const corrected = repo.importFlexXml(xml(statement(stock(100,12010),buys)), "manual_file", { overwrite:true });
  assert.equal((await read()).verified,false);
  assert.equal((await post(first.fingerprint)).status,409);
  assert.equal((await read((await read()).fingerprint)).verified,true);
  repo.deleteImport(corrected.importId,corrected.sha256);
  assert.equal((await read()).verified,false);
  const current = await read();
  assert.equal((await read(current.fingerprint)).verified,true);
  repo.setSetting("cutoff_date","2025-01-02");
  assert.equal((await post(current.fingerprint)).status,409);
  repo.setSetting("cutoff_date","");
  assert.equal((await read()).verified,false);
  fs.writeFileSync(repo.listImports()[0]!.filePath!, "broken");
  assert.equal((await post()).status,409);
});

test("in-report duplicates, overlapping imports, action preview and reversal", t => {
  const cash = (id: string, amount: number) =>
    `<CashTransaction currency="USD" transactionID="${id}" reportDate="${day}" type="Dividends" conid="1" amount="${amount}"/>`;
  const { repo } = setup(t, opening()+statement(stock(100,12000),buys+buys,cash("a",100)));
  repo.importFlexXml(xml(statement(stock(100,12000),buys,cash("a",100)+cash("b",-100))),"manual_file");
  const report = repo.reconcile(null);
  assert.deepEqual(report.lines.filter(l => l.difference !== "0"),[]);
  for (const [field,value] of [["报表内去重","3"],["重叠流水","4"],["股息及替代股息","0"]])
    assert.equal(report.lines.find(l => l.field === field)?.source,value);
  for (const code of ["FS","RS","SD","SO","TO","DW","TC"]) {
    const preview = repo.previewFlexXml(xml(statement("","","",action(code,1,"1:1"))));
    assert.equal(preview.actions?.[0]?.kind,code);
  }
});

test("stored option terms must match archived evidence even when quantity and cost match", t => {
  const p = option(-1,-200);
  const { repo, config } = setup(t, opening(p)+statement(p));
  const first = repo.reconcile(null);
  assert.equal(repo.reconcile(null,first.fingerprint).verified,true);
  const db = new DatabaseSync(config.dbPath);
  try {
    const update = db.prepare("UPDATE position_snapshots SET put_call=?, strike=?, expiry=? WHERE snapshot_date=?");
    for (const terms of [["P",null,day], [null,"101",day], [null,null,"2025-02-01"]]) {
      update.run(...terms,day);
      const result = repo.reconcile(null);
      assert.equal(result.verified,false);
      assert.ok(result.lines.some(l => l.field === "合约属性不符" && l.date === day && l.conid === "2"));
      assert.throws(() => repo.reconcile(null,result.fingerprint));
    }
  } finally { db.close(); }
});

test("a complete account dropped from stored data is detected from the archive", t => {
  const { repo, config } = setup(t, opening()+statement(stock(100,12000),buys)+opening("","U0000002")+
    statement(stock(100,12000),buys,"","",day,"U0000002"));
  const db = new DatabaseSync(config.dbPath);
  db.exec(`DELETE FROM position_snapshots WHERE account_id='U0000002';
    DELETE FROM snapshot_dates WHERE account_id='U0000002';
    DELETE FROM trades WHERE account_id='U0000002';
    UPDATE report_state SET sections=(SELECT json_group_array(json(value)) FROM json_each(report_state.sections)
      WHERE json_extract(value,'$.accountId')='U0000001')`);
  db.close();
  const result = repo.reconcile(null);
  assert.match(result.issues.join(), /U0000002.*分户/);
  assert.throws(() => repo.reconcile(null,result.fingerprint));
});

test("ambiguous settlement, contract drift, invalid multiplier and unexplained action amount", t => {
  const p = option(-1,-200);
  const call = leg("o",1,2,0,false)+leg("x",-1,0,0,true,"Ex;Ep")+trade("d",100,100,0,'openCloseIndicator="O" notes="Ex"');
  for (const body of [
    opening(p)+statement(p.replace('underlyingConid="1"','underlyingConid="3"')),
    opening(p)+statement(p.replace("20250101","20250201")),
    (opening(p)+statement(p)).replaceAll('multiplier="100"','multiplier="0"'),
    opening()+statement(stock(100,10200),call),
    opening(p)+statement("",leg("x",1,0.5,150,true,"GEA")),
    opening(stock(100,10000))+statement(stock(200,10000),"","",action("FS",100,"2:1",'amount="120"')),
  ]) {
    const { repo } = setup(t,body);
    const result = repo.reconcile(null);
    assert.ok(result.lines.some(l => l.difference !== "0"));
    assert.throws(() => repo.reconcile(null,result.fingerprint));
  }
});

test("resolve superseded snapshots and explained isolation, preserve missing mappings on their own date", t => {
  const { repo } = setup(t,opening()+statement(stock(100,12000).replace('costBasisMoney="12000"',''),buys));
  const eur = stock(1,10,"3").replace("USD","EUR");
  repo.importFlexXml(xml(statement(stock(100,12000)+eur,buys)), "manual_file", { overwrite:true });
  const corrected = repo.reconcile(null);
  assert.equal(repo.reconcile(null,corrected.fingerprint).verified,true);
  const unmapped = '<CashTransaction currency="USD" reportDate="20250101" transactionID="missing" type="Dividends" amount="10"/>';
  repo.importFlexXml(xml(statement(stock(100,12000),buys,unmapped)+statement("","","","","2025-01-02","U0000002")),
    "manual_file",{overwrite:true});
  const result = repo.reconcile(null);
  assert.equal(result.lines.find(l => l.event === "missing")?.date,day);
  assert.ok(result.lines.some(l => l.field === "未映射记录" && l.source === "1" && l.system === "1"));
  assert.throws(() => repo.reconcile(null,result.fingerprint));
});

test("逐日报表缺周末区段时，重建不能将缺报当作零流水", t => {
  const daily = (date: string) => statement(stock(3, 90), "", "", "", date)
    .replace('fromDate="' + day + '"', 'fromDate="' + date + '"');
  const { repo } = setup(t, daily("2025-01-02") + daily("2025-01-03") + daily("2025-01-06"));
  const start = "2025-01-03";
  const result = repo.reconcile(start);
  for (const section of ["Trades", "CashTransactions"])
    assert.ok(result.issues.some(i => i.includes(section + " 缺少 2025-01-04 至 2025-01-05")));
  assert.ok(result.lines.some(l => l.field === "摊薄单价" && l.system === null));
  assert.throws(() => repo.reconcile(start, result.fingerprint), /核对未通过/);
  repo.rebuildFromArchives();
  assert.deepEqual(repo.reconcile(start), result);
});

test("同一合约跨户等量反向变化仍需逐户解释", t => {
  const other = "U0000002";
  const { repo } = setup(t, opening(stock(7, 70)) + statement(stock(4, 40)) +
    opening(stock(1, 10), other) + statement(stock(4, 40), "", "", "", day, other));
  const result = repo.reconcile(null);
  assert.deepEqual(result.issues, []);
  assert.deepEqual(result.lines.filter(l => l.difference !== "0")
    .map(l => [l.accountId, l.field, l.source, l.system]), [
    ["U0000001", "期末数量", "7", "4"],
    [other, "期末数量", "1", "4"],
  ]);
  assert.throws(() => repo.reconcile(null, result.fingerprint), /核对未通过/);
  repo.rebuildFromArchives();
  assert.deepEqual(repo.reconcile(null), result);
});

test("期权平仓已实现的微小差额在重建后仍阻止确认", t => {
  const trades = leg("open", -1, 3, 0, false) + leg("close", 1, 2, 99.99999999, true);
  const { repo } = setup(t, opening() + statement("", trades));
  const result = repo.reconcile(null);
  assert.deepEqual(result.issues, []);
  assert.deepEqual(result.lines.filter(l => l.difference !== "0").map(l => [l.field, l.difference]),
    [["平仓已实现", "0.00000001"]]);
  assert.throws(() => repo.reconcile(null, result.fingerprint), /核对未通过/);
  repo.rebuildFromArchives();
  assert.deepEqual(repo.reconcile(null), result);
});

test("旧库只在隔离副本恢复，分户异日不相加，空仓和未知市值有别", async t => {
  const { repo, config } = setup(t, statement(stock(4,0)) + statement("","","","","2025-01-02","U0000002"));
  const db = new DatabaseSync(config.dbPath);
  db.exec("DELETE FROM report_state; DELETE FROM snapshot_dates");
  db.close();
  const before = repo.readActivity();
  const server = createExpressApp({ repo, config }).listen(0,"127.0.0.1");
  t.after(() => { server.close(); });
  await once(server,"listening");
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");
  const base = "http://127.0.0.1:" + addr.port + "/api/";
  const post = (route: string, payload = {}) => fetch(base + route, {
    method:"POST", headers:{"Content-Type":"application/json"}, body:JSON.stringify(payload),
  });
  const live = await fetch(base + "portfolio");
  assert.equal(live.status,409);
  const summary = await live.json() as PortfolioSummary;
  assert.equal(summary.integrity?.legacy,true);
  assert.deepEqual(summary.accounts.map(a => a.totalBookCost),[null,null]);
  const report = await (await post("reconciliation")).json();
  assert.equal(report.issues.length,1);
  assert.equal(report.lines.length,0);
  assert.equal((await post("reconciliation",{confirm:"0".repeat(64)})).status,409);
  const preview = await (await post("recovery-preview")).json();
  assert.deepEqual(preview, JSON.parse(JSON.stringify(repo.previewRecovery(null))));
  assert.equal(preview.version,summary.version);
  assert.equal(preview.totalBookCost,null);
  assert.equal(preview.accounts[0].openPositions[0].openQty,"4");
  assert.equal(preview.accounts[0].totalMarketValue,null);
  assert.equal(preview.accounts[0].totalBookCost,"0");
  assert.equal(preview.accounts[1].asOfDate,"2025-01-02");
  assert.equal(preview.accounts[1].totalMarketValue,"0");
  assert.equal((await post("simulation-basis",{kind:"single",version:preview.version,underlyingConid:"1"})).status,409);
  assert.deepEqual(repo.readActivity(),before);
  fs.writeFileSync(repo.listImports()[0]!.filePath!,"broken");
  const failed = await post("recovery-preview");
  assert.equal(failed.status,409);
  assert.doesNotMatch(await failed.text(),/xml|U0000001|broken/);
  assert.ok(!fs.readdirSync(config.dataDir).some(name => name.startsWith("review-")));
});

test("缺快照索引重建保留账面和市值，缺报继续阻断摊薄", t => {
  const { repo, config } = setup(t,statement(stock(3,90).replace("/>",' positionValue="108"/>')).replace("<Trades></Trades>",""));
  const db = new DatabaseSync(config.dbPath);
  db.exec("DELETE FROM snapshot_dates");
  db.close();
  const copy = repo.previewRecovery(null);
  assert.equal(copy.totalBookCost,"90");
  assert.equal(copy.totalMarketValue,"108");
  assert.equal(copy.totalDilutedCost,null);
  assert.equal(copy.openPositions[0]?.dilutedUnitCost,null);
  assert.equal(copy.accounts[0]?.asOfDate,day);
});

test("区段差异逐条保留导入和日期，不能确认", t => {
  const { repo, config } = setup(t,Array.from({length:120},(_,i) =>
    statement("","","","",new Date(Date.UTC(2025,0,i+1)).toISOString().slice(0,10))).join(""));
  const db = new DatabaseSync(config.dbPath);
  db.exec(`UPDATE report_state SET sections=replace(sections,'"status":"empty"','"status":"complete"')`);
  db.close();
  const report = repo.reconcile(null);
  assert.equal(report.issues.filter(i => i.includes("U0000001 #1 Trades 区段状态不一致")).length,120);
  assert.ok(report.issues.some(i => i.includes("2025-04-30")));
  assert.throws(() => repo.reconcile(null,report.fingerprint));
});

test("双索引丢失不能反转同日保留决定，包括后报空仓", t => {
  for (const later of [stock(95,1000), stock(100,950), "",
    stock(100,1000).replace("/>", ' fifoPnlUnrealized="1"/>')]) {
    const { repo, config } = setup(t,statement(stock(100,1000)));
    repo.importFlexXml(xml(statement(later)),"manual_file",{overwrite:false});
    const db = new DatabaseSync(config.dbPath);
    db.exec("DELETE FROM report_state; DELETE FROM snapshot_dates");
    db.close();
    assert.throws(() => repo.previewRecovery(null),/版本不明确/);
  }
});

test("旧版缺市值曾落零，同一来源可以恢复未知", t => {
  const body = statement(stock(100,1000));
  const { repo, config } = setup(t,body);
  repo.importFlexXml(xml(body + " "),"manual_file",{overwrite:true});
  const db = new DatabaseSync(config.dbPath);
  db.exec("DELETE FROM report_state; DELETE FROM snapshot_dates; UPDATE position_snapshots SET market_value='0'");
  db.close();
  assert.equal(repo.previewRecovery(null).totalMarketValue,null);
});
