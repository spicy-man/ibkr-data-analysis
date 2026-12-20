import type { PortfolioSummary, Reconciliation, ParsedWarning, TradeRecord, CashTransactionRecord } from "../../../shared/src/types.ts";
import { absDecimal, divDecimal, formatDecimal as fmt, parseDecimal as dec } from "../money.ts";
import { collectEvidence, type Archive, type Control, type Snapshot } from "./evidence.ts";
import { checkAction, checkLegs } from "./settlement.ts";

export interface StoredEvidence {
  warnings: Map<number, readonly ParsedWarning[]>;
  snapshots: Map<string, Map<string, Snapshot>>;
  trades: (TradeRecord & { importId: number })[];
  cash: (CashTransactionRecord & { importId: number })[];
}

const count = (n?: number | null) => n == null ? null : String(n);

// Source controls never call the portfolio engine. The summary is only the system side.
export function reconcile(archives: Archive[], stored: StoredEvidence, summary: PortfolioSummary) {
  const lines: Reconciliation["lines"] = [];
  const issues = [...(summary.integrity?.issues ?? [])];
  const actions: Reconciliation["actions"] = [];
  if (!summary.accounts.length || summary.status !== "ready") issues.push("账本覆盖不完整或存在待核记录");
  const expectedAccounts = new Set(archives.flatMap(a => a.report.accountIds));
  const actual = new Set(summary.accounts.map(a => a.accountId));
  const recordedIds = new Set([...stored.snapshots.keys(), ...stored.trades.map(t => t.accountId),
    ...stored.cash.map(c => c.accountId)]);
  for (const id of new Set([...expectedAccounts, ...actual, ...recordedIds])) {
    if (!expectedAccounts.has(id) || !actual.has(id) || !recordedIds.has(id)) issues.push(id + " 归档、数据库与汇总分户不一致");
  }
  for (const account of summary.accounts) {
    const { accountId, asOfDate, cutoffDate } = account;
    const coverage = account.integrity?.coverage[0];
    const from = cutoffDate ?? coverage?.earliestDate;
    const check: Control = (date, importId, conid, event, field, source, system) => {
      const difference = source == null || system == null ? null : fmt(absDecimal(dec(source) - dec(system)));
      lines.push({ accountId, date, importId, conid, event, field, source: source ?? null, system: system ?? null, difference });
    };
    const source = collectEvidence(archives, accountId, issues);
    const sections = coverage?.sections ?? [];
    let received = 0;
    for (const { report, importId } of archives) {
      const recorded = sections.filter(s => s.importId === importId);
      for (const s of report.sections.filter(s => s.accountId === accountId)) {
        const index = recorded.findIndex(r => r.section === s.section && r.from === s.from && r.to === s.to);
        const r = index < 0 ? undefined : recorded.splice(index, 1)[0];
        check(s.to ?? "", importId, "", s.section, "收录", count(s.accepted), count(r?.accepted));
        check(s.to ?? "", importId, "", s.section, "隔离", count(s.isolated), count(r?.isolated));
        if (s.duplicates || r?.duplicates)
          check(s.to ?? "", importId, "", s.section, "报表内去重", count(s.duplicates), count(r?.duplicates));
        if (r?.status !== s.status || r.snapshotDate !== s.snapshotDate) issues.push(accountId + " #" + importId + " " + s.section + " 区段状态不一致 · " + (s.from ?? "?") + " 至 " + (s.to ?? "?"));
        if (s.section !== "OpenPositions") received += r?.accepted ?? 0;
      }
      if (recorded.length) issues.push(accountId + " #" + importId + " 存在归档外区段");
      for (const m of report.missingMultipliers)
        if (m.accountId === accountId && source.snapshots.get(m.date)?.importId === importId)
          check(m.date, importId, m.conid, "期权快照", "缺少原始乘数");
      const own = (w: ParsedWarning) => w.accountId === accountId && w.section !== "FlexStatement";
      const sourceWarnings = report.warnings.filter(own);
      const saved = stored.warnings.get(importId)?.filter(own) ?? [];
      const missingMapping = (w: ParsedWarning) => /conid|归属/i.test(w.reason);
      if (report.accountIds.includes(accountId)) {
        const end = report.sections.filter(s => s.accountId === accountId).map(s => s.to ?? "").sort().at(-1) ?? "";
        check(end, importId, "", "隔离", "未映射记录", count(sourceWarnings.filter(missingMapping).length),
          count(saved.filter(missingMapping).length));
      }
      for (const w of sourceWarnings) {
        const day = report.sections[(w.statementIndex ?? 0) * 3]?.to ?? "";
        const index = saved.findIndex(r => r.statementIndex === w.statementIndex && r.section === w.section &&
          r.rawId === w.rawId && r.affectedConid === w.affectedConid && r.reason === w.reason);
        if (index >= 0) saved.splice(index, 1);
        const replaced = w.section === "OpenPositions" && (source.snapshots.get(day)?.importId ?? 0) > importId;
        const isolated = w.reason.startsWith("Skipped non-USD") || w.reason.startsWith("Skipped unsupported");
        const resolved = replaced || isolated;
        check(day, importId, w.affectedConid ?? "", w.rawId ?? w.section,
          (replaced ? "已更正 " : isolated ? "已隔离 " : "") + w.reason, "1", resolved && index >= 0 ? "1" : null);
      }
      if (saved.length) issues.push(accountId + " #" + importId + " 存在归档外告警");
    }
    const trades = stored.trades.filter(t => t.accountId === accountId);
    const cash = stored.cash.filter(t => t.accountId === accountId);
    const days = stored.snapshots.get(accountId);
    const date = asOfDate ?? "";
    const anchor = coverage?.snapshotImportId ?? null;
    const total = (field: string, a: string, b?: string | null, uid = "") => check(date, anchor, uid, "汇总", field, a, b);
    total("成交去重后", String(source.trades.size), String(trades.length));
    total("现金去重后", String(source.cash.size), String(cash.length));
    total("重叠流水", String(source.duplicates), String(received - trades.length - cash.length));
    const unmapped = (c: CashTransactionRecord) => !c.underlyingConid &&
      !["Other Fees","Broker Interest Paid","Broker Interest Received","Deposits/Withdrawals"].includes(c.txType);
    total("已收录但未映射现金", String([...source.cash.values()].filter(unmapped).length), String(cash.filter(unmapped).length));
    const actualTrades = new Map(trades.map(t => [t.tradeId, t]));
    for (const t of source.trades.values()) {
      const row = actualTrades.get(t.tradeId);
      const line = (field: string, a: string, b?: string | null) =>
        check(t.tradeDate, t.importId, t.conid, t.tradeId, field, a, b);
      line("成交数量", t.quantity, row?.quantity);
      line("已实现", t.fifoPnlRealized, row?.fifoPnlRealized);
      line("佣金", t.ibCommission, row?.ibCommission);
      line("成交对价", t.proceeds, row?.proceeds);
      line("成交价格", t.tradePrice, row?.tradePrice);
      if (row && Object.keys(row).some(k => row[k as keyof typeof row] !== t[k as keyof typeof row]))
        line("成交版本、字段或归属不符", "1", "0");
    }
    const actualCash = new Map(cash.map(c => [c.transactionId, c]));
    for (const c of source.cash.values()) {
      const row = actualCash.get(c.transactionId);
      check(c.reportDate, c.importId, c.underlyingConid ?? "", c.transactionId, c.txType, c.amount, row?.amount);
      if (row && Object.keys(row).some(k => row[k as keyof typeof row] !== c[k as keyof typeof row]))
        check(c.reportDate, c.importId, c.underlyingConid ?? "", c.transactionId, "现金版本、字段或归属不符");
    }
    total("快照数", String(source.snapshots.size), String(days?.size ?? 0));
    const dates = [...source.snapshots.keys()].sort();
    if (!from) issues.push(accountId + " 缺少起算日");
    for (const [day, snap] of source.snapshots) {
      const actual = days?.get(day);
      check(day, snap.importId, "", "快照", "版本", count(snap.importId), count(actual?.importId));
      check(day, snap.importId, "", "快照", "合约数", count(snap.positions.size), count(actual?.positions.size));
      for (const [id, p] of snap.positions) {
        const row = actual?.positions.get(id);
        check(day, snap.importId, id, "快照", "数量", p.quantity, row?.quantity);
        check(day, snap.importId, id, "快照", "成本", p.costBasisMoney, row?.costBasisMoney);
        if (row && (row.underlyingConid !== p.underlyingConid || row.assetCategory !== p.assetCategory ||
            row.currency !== p.currency || row.multiplier !== p.multiplier ||
            row.putCall !== p.putCall || row.strike !== p.strike || row.expiry !== p.expiry))
          check(day, snap.importId, id, "快照", "合约属性不符");
      }
    }
    const ownActions = [...source.actions.values()].filter(a => !a.date || !from || a.date >= from);
    actions.push(...ownActions);
    for (const a of ownActions) if (a.issue || !a.date || a.date > date)
      check(a.date ?? "", a.importId, a.conid, a.id, a.issue ?? "行动晚于快照");
    const closing = source.snapshots.get(date);
    if (!from || !closing || dates.at(-1) !== date) {
      issues.push(accountId + " 缺少有效区间或最新快照");
      continue;
    }
    const openingDate = new Date(Date.parse(from) - 86400000).toISOString().slice(0,10);
    let previous = source.snapshots.get(openingDate);
    if (!previous) check(openingDate, null, "", "期初", "缺少前一日完整持仓快照");
    let cursor = from;
    const active = [...source.trades.values()].filter(t => t.tradeDate >= from && t.tradeDate <= date)
      .sort((a,b) => a.tradeDate.localeCompare(b.tradeDate));
    for (const day of dates.filter(d => d >= from)) {
      const next = source.snapshots.get(day)!;
      const period = active.filter(t => t.tradeDate >= cursor && t.tradeDate <= day);
      if (previous) {
        const delta = new Map<string,bigint>();
        for (const t of period) delta.set(t.conid, (delta.get(t.conid) ?? 0n) + dec(t.quantity));
        checkLegs(previous, next, period, check);
        for (const a of ownActions) if (a.date && a.date >= cursor && a.date <= day)
          checkAction(a, previous, next, delta, check);
        for (const id of new Set([...previous.positions.keys(), ...delta.keys(), ...next.positions.keys()])) {
          const expected = dec(previous.positions.get(id)?.quantity ?? "0") + (delta.get(id) ?? 0n);
          check(day, next.importId, id, "期初 #" + previous.importId + " + 变动", "期末数量", fmt(expected),
            days?.get(day) ? days.get(day)?.positions.get(id)?.quantity ?? "0" : null);
        }
      }
      previous = next;
      cursor = new Date(Date.parse(day) + 86400000).toISOString().slice(0,10);
    }

    const groups = new Map<string, ReturnType<typeof components>>();
    function components() { return { qty: 0n, book: 0n, stock: 0n, option: 0n, dividend: 0n, tax: 0n, fee: 0n }; }
    function group(uid: string) {
      if (!groups.has(uid)) groups.set(uid, components());
      return groups.get(uid)!;
    }
    for (const p of closing.positions.values()) {
      const g = group(p.underlyingConid);
      if (p.assetCategory === "STK") { g.qty += dec(p.quantity); g.book += dec(p.costBasisMoney); }
    }
    for (const t of active) group(t.underlyingConid)[t.assetCategory === "STK" ? "stock" : "option"] += dec(t.fifoPnlRealized);
    let interest = 0n, deposits = 0n, fees = 0n;
    for (const c of source.cash.values()) {
      if (c.reportDate < from || c.reportDate > date) continue;
      const amount = dec(c.amount);
      if (!c.underlyingConid) {
        if (c.txType === "Deposits/Withdrawals") deposits += amount;
        else if (c.txType === "Other Fees") fees += amount;
        else interest += amount;
      } else {
        const g = group(c.underlyingConid);
        if (c.txType === "Withholding Tax") g.tax += amount;
        else if (c.txType === "Other Fees") g.fee += amount;
        else g.dividend += amount;
      }
    }
    total("账户利息", fmt(interest), account.accountLevelInterest);
    total("出入金", fmt(deposits), account.accountLevelDeposits);
    total("账户费用", fmt(fees), account.accountLevelFees);
    const rows = [...account.openPositions, ...account.closedOrOptionOnly];
    for (const row of rows) {
      const options = [...closing.positions.values()].filter(p => p.assetCategory === "OPT" && p.underlyingConid === row.underlyingConid);
      total("期权腿数", String(options.length), String(row.openOptions.length), row.underlyingConid);
      for (const p of options)
        total("未平张数", p.quantity, row.openOptions.find(o => o.conid === p.conid)?.quantity, p.conid);
    }
    total("标的数", String(groups.size), String(rows.length));
    if (!groups.size && !active.length && !cash.some(c => c.reportDate >= from && c.reportDate <= date))
      issues.push(accountId + " 区间内无可核对项目");
    for (const [uid, g] of groups) {
      const r = rows.find(r => r.underlyingConid === uid);
      const offset = g.stock + g.option + g.dividend + g.tax + g.fee;
      total("股数", fmt(g.qty), r?.openQty, uid);
      total("账面", fmt(g.book), r?.bookCostTotal, uid);
      total("股票已实现", fmt(g.stock), r?.stockRealizedPnl, uid);
      total("期权已实现", fmt(g.option), r?.optionRealizedPnl, uid);
      total("股息及替代股息", fmt(g.dividend), r?.dividends, uid);
      total("预扣税", fmt(g.tax), r?.withholdingTax, uid);
      total("个股费用", fmt(g.fee), r?.stockOtherFees, uid);
      total("净抵扣", fmt(offset), r?.netDilutionOffset, uid);
      if (g.qty > 0n) {
        total("摊薄成本", fmt(g.book - offset), r?.dilutedTotalCost, uid);
        total("摊薄单价", fmt(divDecimal(g.book - offset, g.qty)), r?.dilutedUnitCost, uid);
      }
    }
  }
  return { version: summary.version, cutoff: summary.cutoffDate, lines, issues, actions };
}
