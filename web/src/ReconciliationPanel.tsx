import { CalculationInfo } from "./CalculationInfo";
import { IssueList } from "./IssueList";
import { useState } from "react";
import type { ActionEvidence, PortfolioSummary, Reconciliation } from "../../shared/src/types";
import { formatMoney } from "./format";
import { dashboardStore } from "./store";

const labels = new Map(Object.entries({
  FS: "拆股", RS: "合股", SO: "分拆", TC: "并购 / 换股", TO: "自愿转换", IC: "证券变更",
  SD: "股票股息", DW: "无价值退市", CA: "现金结算",
}));

export function ActionDetail({ action: a }: { action: ActionEvidence }) {
  return <div>
    {a.accountId} · {a.date ?? "日期缺失"} · {labels.get(a.kind) ?? "待分类"} {a.kind} · {a.id || "缺交易 ID"}
    {" · 合约 "}{a.conid || "?"}{a.newConid && " → " + a.newConid} · 变动 {a.quantity ?? "?"} · 比例 {a.ratio || "?"}
    {" · 成本 "}{a.oldCost ?? "?"} → {a.newCost ?? "?"} · 金额 {a.amount ?? "?"} · 对价 {a.proceeds ?? "?"} · 已实现 {a.realized ?? "?"}
    {" "}{a.description} {a.issue}
  </div>;
}

const pageSize = 100;
export function ReconciliationPanel({ summary }: { summary: PortfolioSummary }) {
  const [preview, setPreview] = useState<PortfolioSummary>();
  const [report, setReport] = useState<Reconciliation>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [onlyIssues, setOnlyIssues] = useState(false);
  const [query, setQuery] = useState("");
  const [page, setPage] = useState(0);
  async function run(confirm?: string) {
    setBusy(true);
    setError("");
    try {
      if (summary.integrity?.legacy) {
        setPreview(undefined);
        const copy = await dashboardStore.previewRecovery();
        if (copy.version !== summary.version) throw new Error("账本版本已变化，请刷新页面");
        setPreview(copy);
        return;
      }
      const result = await dashboardStore.reconcile(confirm);
      if (result.version !== summary.version) throw new Error("账本版本已变化，请刷新页面");
      setReport(result);
      setPage(0);
      setQuery("");
      setOnlyIssues(result.lines.some(l => l.difference !== "0"));
    } catch (e) {
      setReport(undefined);
      setError(e instanceof Error ? e.message : "核对失败");
    } finally {
      setBusy(false);
    }
  }
  if (summary.integrity?.legacy) return <section className="panel recovery">
    <strong>旧库缺少区段或快照索引，持仓未知</strong>
    <p>请用本地归档重建临时副本，展开分户核对日期和持仓。无需重新下载，原库保持不变，暂停推演和确认。</p>
    <button className="btn btn-primary" disabled={busy} onClick={() => void run()}>
      {busy ? "重建中…" : "从本地归档预览副本"}
    </button>
    {error && <p role="alert">{error}</p>}
    {preview && <>
      <h3>副本预览 · 未切换工作库</h3>
      <CalculationInfo summary={preview} preview />
    </>}
  </section>;
  const differences = report?.lines.filter(l => l.difference !== "0").length ?? 0;
  const rows = report?.lines.filter(l => (!onlyIssues || l.difference !== "0") &&
    (!query || [l.accountId,l.date,l.conid,l.event,l.field,"#"+l.importId].some(s => s.includes(query)))) ?? [];
  const blocked = !report?.lines.length || differences > 0 || !!report.issues.length;
  return <section className="panel reconciliation">
    <div className="toolbar">
      <strong>逐户对账</strong>
      <button className="btn" disabled={busy} onClick={() => void run()}>{busy ? "核对中…" : report ? "重新核对" : "读取归档核对"}</button>
      {!report && <span className="muted">按当前起点至各户最新快照核对，需起点前一日的完整持仓。</span>}
      {report && <>
        <span role="status">{report.verified ? "已核对" : blocked ? "待核" : "待确认"} · 共 {report.lines.length} 项 · 差异或缺失 {differences} 项</span>
        {!report.verified && <button className="btn btn-primary" disabled={busy || blocked}
          onClick={() => void run(report.fingerprint)}>{report.actions.length ? "已复核公司行动并确认核对" : "确认已核对"}</button>}
      </>}
    </div>
    {error && <p role="alert">{error}</p>}
    {report && <>
      {summary.accounts.map(a => <div key={a.accountId}>{a.accountId} · {report.cutoff ?? a.integrity?.coverage[0]?.earliestDate ?? "?"}
        {" 至 "}{a.asOfDate ?? "?"} · 版本 {report.version.slice(0,10)}</div>)}
      <IssueList issues={report.issues} />
      <details key={report.fingerprint}>
      <summary>核对明细 · {report.lines.length} 项 · 公司行动 {report.actions.length} 项</summary>
      {report.actions.map((a,i) => <div key={i}>公司行动 #{a.importId}<ActionDetail action={a} /></div>)}
      <div className="toolbar">
        <input type="search" aria-label="查找核对项" placeholder="账户、合约、流水或字段" value={query}
          onChange={e => { setQuery(e.target.value); setPage(0); }} />
        <label><input type="checkbox" checked={onlyIssues}
          onChange={e => { setOnlyIssues(e.target.checked); setPage(0); }} />只看差异与缺失</label>
        <button className="btn" disabled={!page} onClick={() => setPage(page-1)}>上一页</button>
        {page+1} / {Math.max(1, Math.ceil(rows.length/pageSize))}
        <button className="btn" disabled={(page+1)*pageSize >= rows.length} onClick={() => setPage(page+1)}>下一页</button>
      </div>
      <div className="table-wrap"><table>
        <thead><tr>{["分户","日期","导入","合约","流水 / 事件","核对项","来源值","系统值","绝对差"].map(h => <th key={h}>{h}</th>)}</tr></thead>
        <tbody>{rows.slice(page*pageSize,(page+1)*pageSize).map((l,i) =>
          <tr key={i} className={l.difference === "0" ? "" : "neg"}>
            <td>{l.accountId}</td><td>{l.date || "—"}</td><td>{l.importId ? "#"+l.importId : "—"}</td>
            <td>{l.conid || "—"}</td><td>{l.event}</td><td>{l.field}</td>
            <td>{l.source ?? "缺失"}</td><td>{l.system ?? "缺失"}</td><td>{l.difference ?? "待核"}
              {l.difference && l.difference !== "0" && l.source && l.system &&
                formatMoney(l.source) === formatMoney(l.system) && <small>（两位小数差 0.00）</small>}
            </td>
          </tr>)}</tbody>
      </table></div>
      </details>
    </>}
  </section>;
}
