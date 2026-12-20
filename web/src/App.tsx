import { IssueList } from "./IssueList";
import { ReconciliationPanel } from "./ReconciliationPanel";
import { canSimulate } from "../../shared/src/types";
import { formatDecimal, parseDecimal } from "../../server/src/money";
import { CalculationInfo, statusName } from "./CalculationInfo";
import type { LocalLedger } from "../../shared/src/types";
import { DilutionPanel } from "./DilutionPanel";
import { useState, useRef, useSyncExternalStore } from "react";
import type { MergedPositionRow } from "../../shared/src/types";
import { ImportPreviewModal } from "./ImportPreviewModal";
import { formatMoney, formatQty, formatSignedMoney, pnlClassName } from "./format";
import { dashboardStore, type ActiveTab } from "./store";

function PositionTable({
  rows,
  emptyText,
  onSelect,
  allowSimulation,
}: {
  allowSimulation: boolean;
  rows: readonly MergedPositionRow[];
  emptyText: string;
  onSelect: (conid: string, symbol: string) => void;
}) {
  const [selected, select] = useState<string | null>(null);
  const active = allowSimulation && rows.find(row => row.underlyingConid === selected && canSimulate(row));
  if (rows.length === 0) {
    return <div className="empty-state">{emptyText}</div>;
  }
  return (
    <div className="table-wrap">
      <table>
        <thead>
          <tr>
            <th className="left">标的 / 方向</th>
            <th className="left">账号</th>
            <th>股数</th>
            <th>IBKR 账面成本</th>
            <th>账面单价</th>
            <th>现价</th>
            <th>市值</th>
            <th>正股已实现</th>
            <th>期权已实现</th>
            <th>净股息(含扣税)</th>
            <th>净摊薄总额</th>
            <th>真实摊薄单价</th>
            <th>未实现盈亏</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => {
            const netDiv = formatDecimal(parseDecimal(row.dividends) + parseDecimal(row.withholdingTax));
            const dirClass =
              row.direction === "LONG"
                ? "badge badge-long"
                : row.direction === "SHORT"
                  ? "badge badge-short"
                  : "badge";
            return (
              <tr
                key={row.underlyingConid}
                className="clickable"
                onClick={() => onSelect(row.underlyingConid, row.underlyingSymbol)}
              >
                <td className="left symbol-cell">
                  {row.underlyingSymbol} · {row.underlyingConid}
                  <div className="muted">{statusName[row.status]} <IssueList issues={row.reasons} /></div>
                  <span className={dirClass}>{row.direction}</span>
                  {row.openOptions.length > 0 && (
                    <span className="badge badge-opt">{row.openOptions.length} 期权腿</span>
                  )}
                </td>
                <td className="left muted">{row.accounts.join(" + ")}</td>
                <td>净 {row.openQty}<br />毛 {row.grossQty}</td>
                <td>{formatMoney(row.bookCostTotal)}</td>
                <td>{formatMoney(row.bookUnitCost)}</td>
                <td>{formatMoney(row.markPrice)}</td>
                <td>{formatMoney(row.marketValue)}</td>
                <td className={pnlClassName(row.stockRealizedPnl)}>
                  {formatSignedMoney(row.stockRealizedPnl)}
                </td>
                <td className={pnlClassName(row.optionRealizedPnl)}>
                  {formatSignedMoney(row.optionRealizedPnl)}
                </td>
                <td className={pnlClassName(netDiv)}>{formatSignedMoney(netDiv)}</td>
                <td className={pnlClassName(row.netDilutionOffset)}>
                  {formatSignedMoney(row.netDilutionOffset)}
                </td>
                <td className={pnlClassName(row.dilutedUnitCost)}>
                  <strong>{formatMoney(row.dilutedUnitCost, 8)}</strong>
                  {allowSimulation && canSimulate(row) && (
                    <button className="sim-open" aria-label={row.underlyingSymbol + " 摊薄推演"}
                      onClick={event => {
                        event.stopPropagation();
                        void dashboardStore.validateSimulation(row.underlyingConid, "single")
                          .then(ok => { if (ok) select(row.underlyingConid); });
                      }}>推演</button>
                  )}
                </td>
                <td className={pnlClassName(row.unrealizedPnl)}>
                  {formatSignedMoney(row.unrealizedPnl)}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
      {active && <DilutionPanel key={active.underlyingConid} row={active} close={() => select(null)} />}
    </div>
  );
}

export function App({ ledgers, selected, selectLedger }: {
  ledgers: LocalLedger[];
  selected?: LocalLedger;
  selectLedger: (id: string) => void;
}) {
  const state = useSyncExternalStore(dashboardStore.subscribe, dashboardStore.getSnapshot);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const portfolio = state.portfolio;
  const recovered = !!portfolio?.recovery;
  const separate = !!portfolio?.accounts.length && !portfolio.asOfDate;
  const groups = separate ? portfolio.accounts : [];
  const count = (field: "openPositions" | "closedOrOptionOnly") => {
    if (!portfolio || (separate && !groups.some(a => a.asOfDate))) return "待核";
    return separate ? groups.reduce((n, a) => n + a[field].length, 0) : portfolio[field].length;
  };
  const coolingUntil =
    state.flexCooldownUntil && Date.parse(state.flexCooldownUntil) > Date.now()
      ? new Date(state.flexCooldownUntil).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" })
      : null;

  const tabs: ReadonlyArray<{ id: ActiveTab; label: string }> = [
    { id: "open", label: `${separate ? "分户持仓" : "当前合并持仓"} (${count("openPositions")})` },
    { id: "closed", label: `已清仓 / 纯期权 (${count("closedOrOptionOnly")})` },
    { id: "calendar", label: `日历流水 (${state.calendar.length})` },
    { id: "imports", label: `导入记录 (${state.imports.length})` },
  ];

  return (
    <div className="app-shell">
      <header className="topbar">
        <div>
          {selected && <label>当前账本 <select value={selected.ledgerId}
            disabled={!!state.savingPurpose || state.syncing || state.importing || state.confirming || state.deleting || state.loading}
            onChange={event => selectLedger(event.target.value)}>
            {ledgers.map(item => <option key={item.ledgerId} value={item.ledgerId}>{item.name}</option>)}
          </select></label>}
          <h1>IBKR 持仓与真实摊薄成本分析器</h1>
          <p className="subtitle">
            {selected ? selected.accountIds.join("、") : "本地独立账本"} · USD 美股 · 本地数据存储
            {portfolio?.asOfDate ? ` · 最新持仓快照：${portfolio.asOfDate}` : ""}
          </p>
        </div>

        <div className="toolbar">
          <div className="control-group">
            <label htmlFor="cutoff-date">起始计算日{recovered && "（仅本页）"}</label>
            <input
              id="cutoff-date"
              type="date" disabled={!portfolio || state.deleting || state.loading || state.confirming || !!state.previewQueue.length}
              value={state.cutoffDate}
              onChange={(e) => {
                void dashboardStore.updateCutoffDate(e.target.value);
              }}
            />
          </div>

          <input
            ref={fileInputRef}
            type="file"
            accept=".xml"
            multiple
            hidden
            onChange={(e) => {
              void dashboardStore.importXmlFiles(e.target.files);
              e.target.value = "";
            }}
          />
          <button
            className="btn"
            disabled={!portfolio || recovered || state.importing || state.deleting}
            onClick={() => fileInputRef.current?.click()}
          >
            {state.importing ? "导入中..." : "导入历史 XML"}
          </button>

          <button
            className="btn btn-primary"
            disabled={!portfolio || recovered || state.deleting || !!state.savingPurpose || state.syncing || !state.hasFlexCredentials || coolingUntil !== null}
            title={coolingUntil ? `IBKR 限流冷却中，${coolingUntil} 后可再试` : state.hasFlexCredentials ? "从 IBKR Flex 拉取最新报文并预览" : "请先填写 Flex 凭证"}
            onClick={() => {
              void dashboardStore.syncFlex();
            }}
          >
            {state.syncing ? "正在请求报表，可能需要几分钟…" : coolingUntil ? `冷却中（${coolingUntil} 后）` : "同步持仓分析"}
          </button>
        </div>
        <div className="flex-queries">
          {(["analysis", "nav"] as const).map(purpose => {
            const analysis = purpose === "analysis";
            const label = analysis ? "持仓分析" : "净值 NAV";
            const configured = analysis ? state.hasFlexCredentials : state.hasNavCredentials;
            return (
              <form key={purpose} aria-label={label} className="control-group" autoComplete="off"
                onSubmit={async event => {
                  event.preventDefault();
                  const form = event.currentTarget;
                  const data = new FormData(form);
                  if (await dashboardStore.saveFlexCredentials(
                    purpose, String(data.get("token") ?? ""), String(data.get("queryId") ?? ""),
                  )) form.reset();
                }}>
                <div className="query-caption">
                  <strong>{label}</strong>
                  <span className="muted">{configured ? "已配置" : "未配置"}</span>
                </div>
                <input name="token" type="password" required placeholder="Flex Token"
                  autoComplete="off" aria-label={label + " Flex Token"} />
                <input name="queryId" type="password" inputMode="numeric" pattern="[0-9]+" required
                  placeholder="Query ID" autoComplete="off" aria-label={label + " Query ID"} />
                <button className="btn" type="submit"
                  disabled={state.loading || !!state.savingPurpose || state.syncing}>
                  {state.savingPurpose === purpose ? "保存中…" : configured ? "更新" : "保存"}
                </button>
              </form>
            );
          })}
          <p className="subtitle">净值查询仅保存配置，净值同步由 Family Fund 执行。</p>
        </div>
      </header>

      <ImportPreviewModal queue={state.previewQueue} />

      {state.error && (
        <div className="banner banner-error">
          <span>{state.error}</span>
          <button className="btn" onClick={() => dashboardStore.clearNotice()}>
            关闭
          </button>
        </div>
      )}

      {state.notice && (
        <div className="banner banner-info">
          <span>{state.notice}</span>
          <button className="btn" onClick={() => dashboardStore.clearNotice()}>
            关闭
          </button>
        </div>
      )}

      {recovered && <div className="banner banner-info">
        <span>本地归档只读副本 · 原库未切换。持仓、日历和个股明细均来自本次重建，暂停导入、推演和确认。</span>
        <button className="btn" onClick={() => void dashboardStore.refreshData()}>重新读取</button>
      </div>}
      {portfolio && <CalculationInfo summary={portfolio} />}
      {portfolio && !recovered && <ReconciliationPanel key={portfolio.version} summary={portfolio} />}
      {separate && <div className="kpi-grid">
        {groups.map(a => <div className="kpi-card" key={a.accountId}>
          <div className="kpi-label">{a.accountId} · {a.asOfDate ?? "缺少快照"} · 股票账面成本</div>
          <div className="kpi-value">{formatMoney(a.totalBookCost)}</div>
          <div className="kpi-sub">市值 {formatMoney(a.totalMarketValue)} · 摊薄成本 {formatMoney(a.totalDilutedCost)}</div>
        </div>)}
      </div>}
      {portfolio && !separate && (
        <section className="kpi-grid">
          <div className="kpi-card">
            <div className="kpi-label">在手账面总成本</div>
            <div className="kpi-value">{formatMoney(portfolio.totalBookCost)}</div>
            <div className="kpi-sub">市值 {formatMoney(portfolio.totalMarketValue)}</div>
          </div>
          <div className="kpi-card">
            <div className="kpi-label">在手真实摊薄总成本</div>
            <div className="kpi-value">{formatMoney(portfolio.totalDilutedCost)}</div>
            <div className="kpi-sub">
              {portfolio.cutoffDate ? `自 ${portfolio.cutoffDate} 起摊薄` : "按已导入区间摊薄"}
            </div>
          </div>
          <div className="kpi-card">
            <div className="kpi-label">正股已实现盈亏</div>
            <div className={`kpi-value ${pnlClassName(portfolio.totalStockRealizedPnl)}`}>
              {formatSignedMoney(portfolio.totalStockRealizedPnl)}
            </div>
            <div className="kpi-sub">含已清仓标的</div>
          </div>
          <div className="kpi-card">
            <div className="kpi-label">期权已实现盈亏</div>
            <div className={`kpi-value ${pnlClassName(portfolio.totalOptionRealizedPnl)}`}>
              {formatSignedMoney(portfolio.totalOptionRealizedPnl)}
            </div>
            <div className="kpi-sub">权利金已归集至底层标的</div>
          </div>
          <div className="kpi-card">
            <div className="kpi-label">股息 / 预扣税</div>
            <div className="kpi-value pos">{formatSignedMoney(portfolio.totalDividends)}</div>
            <div className="kpi-sub neg">扣税 {formatSignedMoney(portfolio.totalWithholdingTax)}</div>
          </div>
          <div className="kpi-card">
            <div className="kpi-label">账户级利息 / 费用</div>
            <div className={`kpi-value ${pnlClassName(portfolio.accountLevelInterest)}`}>
              {formatSignedMoney(portfolio.accountLevelInterest)}
            </div>
            <div className="kpi-sub">费用 {formatSignedMoney(portfolio.accountLevelFees)}（不摊入个股）</div>
          </div>
        </section>
      )}

      <nav className="tabs">
        {tabs.map((tab) => (
          <button
            key={tab.id}
            className={state.activeTab === tab.id ? "tab-btn active" : "tab-btn"}
            onClick={() => dashboardStore.setTab(tab.id)}
          >
            {tab.label}
          </button>
        ))}
      </nav>

      <section className="panel">
        {state.loading && !portfolio ? (
          <div className="empty-state">正在加载本地账本...</div>
        ) : !portfolio ? (
          <div role="alert" className="empty-state">账本数据不可用，请检查后重试。
            <button className="btn" onClick={() => void dashboardStore.loadInitial()}>重新加载</button>
          </div>
        ) : state.activeTab === "open" || state.activeTab === "closed" ? (
          separate ? groups.map(a => <section key={a.accountId} className="account-positions">
            <h3>{a.accountId} · {a.asOfDate ? "截至 " + a.asOfDate : "持仓未知"}</h3>
            {!a.asOfDate ? <p>缺少有效快照，暂不判断清仓。</p> :
              <PositionTable allowSimulation={false}
                rows={state.activeTab === "open" ? a.openPositions : a.closedOrOptionOnly}
                emptyText={state.activeTab === "open" ? "本户无在手股票。" : "本户无已清仓或纯期权标的。"}
                onSelect={(conid, sym) => void dashboardStore.openLedger(conid, sym, a.accountId)}
              />}
          </section>) : <PositionTable key={portfolio.version + state.activeTab}
            allowSimulation={!recovered}
            rows={state.activeTab === "open" ? portfolio.openPositions : portfolio.closedOrOptionOnly}
            emptyText={state.activeTab === "open" ? "暂无当前合并持仓。" : "当前起始日之后没有已清仓或纯期权收益标的。"}
            onSelect={(conid, sym) => void dashboardStore.openLedger(conid, sym)}
          />
        ) : state.activeTab === "calendar" ? (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th className="left">日期</th>
                  <th>成交笔数</th>
                  <th>正股已实现</th>
                  <th>期权已实现</th>
                  <th>佣金(仅展示)</th>
                  <th>股息</th>
                  <th>预扣税</th>
                  <th>利息/其他费</th>
                  <th className="left">涉及标的</th>
                </tr>
              </thead>
              <tbody>
                {state.calendar.map((entry) => (
                  <tr key={entry.eventDate + String(entry.excluded)}>
                    <td className="left"><strong>{entry.eventDate}</strong>{entry.excluded && " · 缺少快照或晚于分户快照，未计入"}</td>
                    <td>{entry.tradeCount}</td>
                    <td className={pnlClassName(entry.stockRealizedPnl)}>
                      {formatSignedMoney(entry.stockRealizedPnl)}
                    </td>
                    <td className={pnlClassName(entry.optionRealizedPnl)}>
                      {formatSignedMoney(entry.optionRealizedPnl)}
                    </td>
                    <td className="muted">{formatSignedMoney(entry.commissions)}</td>
                    <td className={pnlClassName(entry.dividends)}>
                      {formatSignedMoney(entry.dividends)}
                    </td>
                    <td className={pnlClassName(entry.withholdingTax)}>
                      {formatSignedMoney(entry.withholdingTax)}
                    </td>
                    <td className={pnlClassName(entry.interest)}>
                      {formatSignedMoney(formatDecimal(parseDecimal(entry.interest) + parseDecimal(entry.otherFees)))}
                    </td>
                    <td className="left muted">{entry.symbols.join(", ")}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th className="left">导入 ID</th>
                  <th className="left">来源</th>
                  <th className="left">查询名称</th>
                  <th className="left">日期区间</th>
                  <th className="left">导入时间</th>
                  <th>操作</th>
                </tr>
              </thead>
              <tbody>
                {state.imports.map((imp) => (
                  <tr key={imp.importId}>
                    <td className="left">#{imp.importId}</td>
                    <td className="left">{imp.sourceType}</td>
                    <td className="left">{imp.queryName || "--"}</td>
                    <td className="left">
                      {imp.statementFrom ?? "--"} ~ {imp.statementTo ?? "--"}
                    </td>
                    <td className="left muted">{imp.importedAt.slice(0, 19).replace("T", " ")}</td>
                    <td>
                      <button className="btn neg" disabled={recovered || state.deleting || state.loading || state.importing ||
                        state.syncing || state.previewQueue.length > 0} onClick={() => {
                        if (window.confirm(`删除导入 #${imp.importId}（${imp.statementFrom ?? "--"} 至 ${imp.statementTo ?? "--"}）？\n\n将删除数据库中该次导入的独有成交、现金流水及持仓快照，并按其他报表恢复重叠数据。原始 XML 会保留。此操作无法一键撤销。`)) {
                          void dashboardStore.deleteImport(imp);
                        }
                      }}>删除</button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {state.selectedConid && (
        <div className="drawer-backdrop" onClick={() => dashboardStore.closeLedger()}>
          <aside className="drawer" onClick={(e) => e.stopPropagation()}>
            <div className="drawer-header">
              <div>
                <strong>{state.selectedSymbol} 摊薄明细追溯</strong>
                <div className="subtitle">
                  底层合约 {state.selectedConid}
                  {state.cutoffDate ? ` · 自 ${state.cutoffDate} 起` : ""}
                </div>
              </div>
              <button className="btn" onClick={() => dashboardStore.closeLedger()}>
                关闭
              </button>
            </div>
            <div className="drawer-body">
              {state.ledgerLoading ? (
                <div className="empty-state">加载明细中...</div>
              ) : !state.ledgerEvents.length ? (
                <div className="empty-state">{state.error ?? "当前区间没有该标的的成交或现金流水。"}</div>
              ) : (
                <div className="table-wrap">
                  <table>
                    <thead>
                      <tr>
                        <th className="left">日期</th>
                        <th className="left">类型</th>
                        <th className="left">合约/说明</th>
                        <th>数量</th>
                        <th>成交价</th>
                        <th>佣金</th>
                        <th>盈亏/现金</th>
                      </tr>
                    </thead>
                    <tbody>
                      {state.ledgerEvents.map((ev) => (
                        <tr key={JSON.stringify([ev.accountId, ev.source, ev.eventId])}>
                          <td className="left">{ev.eventDate}{ev.excluded && " · 未计入"}<div className="muted">{ev.accountId}</div></td>
                          <td className="left">{ev.category}</td>
                          <td className="left">
                            {ev.symbol} <span className="muted">{ev.description}</span>
                            {ev.notes && <span className="badge">{ev.notes}</span>}
                          </td>
                          <td>{ev.quantity !== null ? formatQty(ev.quantity) : "--"}</td>
                          <td>{ev.price !== null ? formatMoney(ev.price) : "--"}</td>
                          <td className="muted">{formatSignedMoney(ev.commission)}</td>
                          <td className={pnlClassName(ev.realizedPnlOrCash)}>
                            {formatSignedMoney(ev.realizedPnlOrCash)}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          </aside>
        </div>
      )}
    </div>
  );
}
