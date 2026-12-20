import type { ParsedFlexReport, TradeRecord, CashTransactionRecord, PositionSnapshot, Reconciliation } from "../../../shared/src/types.ts";

export interface Archive {
  importId: number;
  report: ParsedFlexReport;
  overwrite: boolean;
  replaceSnapshot: boolean;
}

type Leg = ParsedFlexReport["legs"][number];
export type Trade = TradeRecord & { importId: number; leg?: Leg };
export type Snapshot = { importId: number; positions: Map<string, PositionSnapshot> };
export type Control = (date: string, importId: number | null, conid: string, event: string,
  field: string, source?: string | null, system?: string | null) => void;

// Replay confirmation decisions independently of the tables being audited.
export function collectEvidence(archives: Archive[], accountId: string, issues: string[]) {
  const snapshots = new Map<string, Snapshot>();
  const trades = new Map<string, Trade>();
  const cash = new Map<string, CashTransactionRecord & { importId: number }>();
  const actions = new Map<string, Reconciliation["actions"][number]>();
  let duplicates = 0;
  for (const { report, importId, overwrite, replaceSnapshot } of archives) {
    for (const s of report.sections) {
      if (s.accountId !== accountId || !s.snapshotDate) continue;
      if (!replaceSnapshot && snapshots.has(s.snapshotDate)) continue;
      const positions = report.positions.filter(p => p.accountId === accountId && p.snapshotDate === s.snapshotDate);
      snapshots.set(s.snapshotDate, { importId, positions: new Map(positions.map(p => [p.conid, p])) });
    }
    const legs = new Map<string, Leg>();
    for (const leg of report.legs) {
      if (leg.accountId !== accountId) continue;
      const prior = legs.get(leg.tradeId);
      if (prior && JSON.stringify(prior) !== JSON.stringify(leg)) issues.push(accountId + " 期权证据冲突 " + leg.tradeId);
      legs.set(leg.tradeId, leg);
    }
    for (const t of report.trades) {
      if (t.accountId !== accountId) continue;
      const previous = trades.get(t.tradeId);
      const leg = legs.get(t.tradeId);
      if (previous) {
        duplicates++;
        const { importId: priorId, leg: priorLeg, ...row } = previous;
        if (JSON.stringify(row) === JSON.stringify(t)) {
          if (JSON.stringify(leg) !== JSON.stringify(priorLeg)) issues.push(accountId + " 期权证据版本冲突 " + t.tradeId);
          continue;
        }
        if (!overwrite) continue;
      }
      trades.set(t.tradeId, { ...t, leg, importId });
    }
    for (const c of report.cashTransactions) {
      if (c.accountId !== accountId) continue;
      const previous = cash.get(c.transactionId);
      if (previous) {
        duplicates++;
        const { importId: priorId, ...row } = previous;
        if (!overwrite || JSON.stringify(row) === JSON.stringify(c)) continue;
      }
      cash.set(c.transactionId, { ...c, importId });
    }
    for (const a of report.actions) {
      if (a.accountId !== accountId) continue;
      const prior = actions.get(a.id);
      if (prior) {
        const { importId: priorId, ...row } = prior;
        if (JSON.stringify(row) !== JSON.stringify(a)) issues.push(accountId + " 公司行动版本冲突 " + a.id);
        continue;
      }
      actions.set(a.id, { ...a, importId });
    }
  }
  return { snapshots, trades, cash, actions, duplicates };
}
