import type {
  AccountCoverage, CashTransactionRecord, ImportIntegrity, ParsedWarning, SectionState, TradeRecord,
} from "../../../shared/src/types.ts";

export type Evidence = SectionState & { importId: number; warnings: ParsedWarning[] };
type Anchor = { date: string; importId: number };
const adjacent = (date: string, days: number) =>
  new Date(Date.parse(date) + days * 86400000).toISOString().slice(0, 10);

function localized(s: Evidence) {
  return s.section !== "OpenPositions" && s.status === "invalid" && s.warnings.length > 0 &&
    s.warnings.every(w => !!w.affectedConid);
}

function gaps(sections: Evidence[], start: string, end: string) {
  const missing: string[] = [];
  let cursor = start;
  for (const s of sections) {
    if (!s.from || !s.to || s.to < cursor || s.from > end ||
        (s.status !== "complete" && s.status !== "empty" && !localized(s))) continue;
    if (s.from > cursor) missing.push(cursor + " 至 " + adjacent(s.from, -1));
    if (s.to >= end) return missing;
    cursor = adjacent(s.to, 1);
  }
  if (cursor <= end) missing.push(cursor + " 至 " + end);
  return missing;
}

export function assessCoverage(
  evidence: Evidence[], anchors: Map<string, Anchor>, expected: readonly string[],
  trades: TradeRecord[], cash: CashTransactionRecord[], cutoff: string | undefined,
  version: string, legacy: boolean, historical = false,
): ImportIntegrity {
  const ids = [...new Set([...expected, ...evidence.map(s => s.accountId), ...anchors.keys()])].sort();
  const mergeIssues: string[] = [];
  const coverage = ids.map((accountId): AccountCoverage => {
    const anchor = anchors.get(accountId);
    const date = anchor?.date ?? null;
    const own = evidence.filter(s => s.accountId === accountId)
      .sort((a,b) => (a.from ?? "").localeCompare(b.from ?? ""));
    const missing: string[] = [];
    const review: string[] = [];
    const symbolIssues: { conid: string; reason: string }[] = [];
    if (legacy) review.push("旧库区段状态待核，请先用 rebuild-copy 重建副本");
    if (!date) missing.push("尚无有效持仓快照");
    const earliestDate = own.find(s => s.from && s.section !== "OpenPositions" &&
      (s.status === "complete" || s.status === "empty" || localized(s)))?.from ?? null;
    const start = cutoff ?? own.find(s => s.from && s.section !== "OpenPositions" && s.status !== "missing")?.from ?? date;
    if (date && start) {
      if (date < start) missing.push("起算日晚于快照 " + date);
      for (const kind of ["Trades", "CashTransactions"]) {
        for (const gap of gaps(own.filter(s => s.section === kind), start, date))
          missing.push(kind + " 缺少 " + gap);
      }
    }
    for (const s of own) {
      if (s.status !== "invalid") continue;
      if (s.section === "OpenPositions") {
        if (date && s.to && (date > s.to || (historical && date < s.to) ||
            (date === s.to && anchor!.importId > s.importId))) continue;
      }
      // A rejected date change can move a business ID across either boundary.
      // Check the retained record before discarding an out-of-period warning.
      const priorFor = (w: ParsedWarning) => s.section === "Trades"
        ? trades.find(t => t.accountId === accountId && t.tradeId === w.rawId && (!date || t.tradeDate <= date))
        : cash.find(c => c.accountId === accountId && c.transactionId === w.rawId && (!date || c.reportDate <= date));
      if (s.section !== "OpenPositions" &&
          ((cutoff && s.to && s.to < cutoff) || (historical && date && s.from && s.from > date))) {
        for (const w of s.warnings) {
          const prior = priorFor(w);
          if (!prior) continue;
          const reason = [s.to, s.section, "#" + s.importId, "跨期更正待核", w.reason].join(" · ");
          if (prior.underlyingConid) symbolIssues.push({ conid: prior.underlyingConid, reason });
          else review.push(reason);
        }
        continue;
      }
      if (localized(s)) {
        for (const w of s.warnings) {
          const reason = [s.to, s.section, "#" + s.importId, w.reason].join(" · ");
          symbolIssues.push({ conid: w.affectedConid!, reason });
          // A rejected correction can also invalidate the original contract.
          const prior = priorFor(w);
          if (prior && prior.underlyingConid !== w.affectedConid) {
            if (prior.underlyingConid) symbolIssues.push({ conid: prior.underlyingConid, reason });
            else review.push(reason);
          }
        }
      } else review.push([s.to, s.section, "#" + s.importId, ...s.warnings.map(w => w.reason)].join(" · "));
    }
    function check(day: string, conid: string | null, kind: string) {
      if (!date || (historical && day > date)) return;
      if (day > date || (start && day < start)) {
        const reason = kind + " " + day + (day > date ? " 晚于快照 " + date : " 早于覆盖范围");
        if (conid) symbolIssues.push({ conid, reason });
        else review.push(reason);
      }
    }
    for (const t of trades) if (t.accountId === accountId)
      check(t.tradeDate, t.assetCategory === "STK" ? t.conid : t.underlyingConid, "Trades");
    for (const c of cash) if (c.accountId === accountId && (!historical || !date || c.reportDate <= date)) {
      check(c.reportDate, c.underlyingConid, "CashTransactions");
      if (!["Dividends", "Payment In Lieu Of Dividends", "Withholding Tax", "Other Fees",
        "Broker Interest Received", "Broker Interest Paid", "Deposits/Withdrawals"].includes(c.txType)) {
        const reason = c.reportDate + " 未分类现金流水";
        if (c.underlyingConid) symbolIssues.push({ conid: c.underlyingConid, reason });
        else review.push(reason);
      }
    }
    return {
      accountId, asOfDate: date, snapshotImportId: anchor?.importId ?? null,
      earliestDate,
      sections: own.map(({ warnings, ...s }) => ({ ...s, reasons: [...new Set(warnings.map(w => w.reason))] })),
      issues: [...new Set([...missing, ...review])], symbolIssues,
      status: review.length || symbolIssues.length ? "review" : missing.length ? "incomplete" : "ready",
    };
  });
  const issues = coverage.flatMap(a => [...a.issues, ...a.symbolIssues.map(i => i.conid + " · " + i.reason)]
    .map(reason => a.accountId + " · " + reason));
  const commonDate = coverage.every(a => a.asOfDate === coverage[0]?.asOfDate) ? coverage[0]?.asOfDate ?? null : null;
  if (!commonDate && anchors.size) mergeIssues.push("分户快照日期不齐，暂停合并");
  if (!cutoff) {
    const first = coverage.map(a => a.earliestDate).filter((d): d is string => !!d).sort()[0];
    for (const a of coverage) if (first && a.earliestDate && first < a.earliestDate)
      mergeIssues.push(a.accountId + " · 合并缺少 " + first + " 至 " + adjacent(a.earliestDate, -1) + "，请补报或设置共同起点");
  }
  issues.push(...mergeIssues);
  return {
    legacy, version, coverage, mergeIssues, issues: [...new Set(issues)], commonDate,
    status: legacy || coverage.some(a => a.status === "review") ? "review" : issues.length || !commonDate ? "incomplete" : "ready",
    unavailable: legacy || coverage.some(a => !a.asOfDate),
    snapshotDates: Object.fromEntries([...anchors].map(([id,a]) => [id,a.date])),
  };
}
