import { IssueList } from "./IssueList";
import type { PortfolioSummary } from "../../shared/src/types";
import { formatMoney } from "./format";

export const statusName = {
  ready: "可核算", verified: "已核对", incomplete: "不完整", review: "待核",
};

export function CalculationInfo({ summary, preview = false }: { summary: PortfolioSummary; preview?: boolean }) {
  return <section className="panel calculation">
    <strong>{statusName[summary.status]}</strong>
    {" · "}{summary.cutoffDate ? "自 " + summary.cutoffDate : "按已导入区间"}
    {" · "}{summary.asOfDate ? "截至 " + summary.asOfDate : "无统一截至日"}
    {summary.version && <small title={summary.version}> · 版本 {summary.version.slice(0, 10)}</small>}
    {preview && summary.asOfDate && <div>合并股票账面 {formatMoney(summary.totalBookCost)} · 市值 {formatMoney(summary.totalMarketValue)}</div>}
    <IssueList issues={summary.integrity?.issues} />
    {summary.accounts.map(a => {
      const coverage = a.integrity?.coverage[0];
      return <details key={a.accountId}>
        <summary>{a.accountId} · {statusName[a.status]} · 最早区段 {coverage?.earliestDate ?? "未知"}
          {" · 快照 "}{a.asOfDate ?? "缺失"}{coverage?.snapshotImportId && " #" + coverage.snapshotImportId}
          {a.asOfDate && !a.openPositions.length && !a.closedOrOptionOnly.some(r => r.openOptions.length) && " · 空仓"}
          {" · 股票账面 "}{formatMoney(a.totalBookCost)} · 市值 {formatMoney(a.totalMarketValue)} · 摊薄 {formatMoney(a.totalDilutedCost)}</summary>
        <IssueList issues={a.integrity?.issues} />
        {[...a.openPositions, ...a.closedOrOptionOnly].map(r => <div key={r.underlyingConid}>
          {r.underlyingSymbol} ({r.underlyingConid}) · {r.direction} {r.openQty} 股 · 账面 {r.bookCostTotal} · 市值 {formatMoney(r.marketValue)}
          {" · 股票已实现 "}{r.stockRealizedPnl} · 期权已实现 {r.optionRealizedPnl} · 股息 {r.dividends}
          {" · 税 "}{r.withholdingTax} · 个股费用 {r.stockOtherFees} · 摊薄单价 {r.dilutedUnitCost ?? "—"}
          {r.openOptions.map(o => <div key={o.conid}>{o.symbol} ({o.conid}) · {o.quantity} 张 · 账面 {o.costBasisMoney} · 市值 {formatMoney(o.marketValue)}</div>)}
        </div>)}
        <details><summary>区段来源</summary>
          {coverage?.sections.map((s,i) => <div key={i}>#{s.importId} · {s.section} · {s.from ?? "?"} 至 {s.to ?? "?"}
            {" · "}{s.status} · 收录 {s.accepted} · 隔离 {s.isolated} {s.reasons.join("，")}</div>)}
        </details>
      </details>;
    })}
    {preview && summary.openPositions.map(r => <div key={r.underlyingConid}>
      {r.underlyingSymbol} ({r.underlyingConid}) · {r.direction} · 毛仓 {r.grossQty} · 净仓 {r.openQty}
      {" · 账面 "}{r.bookCostTotal} · 市值 {formatMoney(r.marketValue)} · 摊薄单价 {r.dilutedUnitCost ?? "—"} <IssueList issues={r.reasons} />
    </div>)}
    {summary.common && <details><summary>共同日重算 · {summary.common.asOfDate}（历史参考）</summary>
      <CalculationInfo summary={summary.common} preview />
    </details>}
  </section>;
}
