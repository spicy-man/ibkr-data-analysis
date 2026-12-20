import type { LocalLedger } from "../../shared/src/types";
import { DilutionWorkspace } from "./DilutionPanel";
import { useState, useRef, useSyncExternalStore, type ReactNode } from "react";
import type { MergedPositionRow } from "../../shared/src/types";
import { ImportPreviewModal } from "./ImportPreviewModal";
import { RebalancePanel } from "./RebalancePanel";
import { rebalanceStore } from "./rebalanceStore";
import { formatMoney, formatPercent, formatQty, formatSignedMoney, pnlClassName } from "./format";
import { dashboardStore, type ActiveTab, type SimMode } from "./store";

type ColumnId =
  | "symbol" | "direction" | "dilutedUnit" | "bookUnit" | "mark" | "qty" | "navWeight"
  | "bookCost" | "marketValue" | "stockPnl" | "optionPnl" | "netDividend" | "dilutionOffset"
  | "unrealized" | "zeroCost" | "accounts";

interface ColumnDef {
  id: ColumnId;
  label: string;
  cell: (row: MergedPositionRow, openSim: (conid: string, mode?: SimMode) => void) => { className?: string; node: ReactNode };
}

const netDividendOf = (row: MergedPositionRow) => String(Number(row.dividends) + Number(row.withholdingTax));

const COLUMNS: readonly ColumnDef[] = [
  {
    id: "symbol", label: "标的",
    cell: row => ({
      className: "symbol-cell",
      node: (
        <>
          {row.underlyingSymbol}
          {row.openOptions.length > 0 && <span className="badge badge-opt">{row.openOptions.length} 期权腿</span>}
        </>
      ),
    }),
  },
  {
    id: "direction", label: "方向",
    cell: row => ({
      className: "direction-cell",
      node: (
        <span className={row.direction === "LONG" ? "badge badge-long" : row.direction === "SHORT" ? "badge badge-short" : "badge"}>
          {row.direction}
        </span>
      ),
    }),
  },
  {
    id: "dilutedUnit", label: "真实摊薄单价",
    cell: (row, openSim) => ({
      className: pnlClassName(row.dilutedUnitCost),
      node: (
        <>
          <strong>{formatMoney(row.dilutedUnitCost)}</strong>
          {row.direction === "LONG" && (
            <button type="button" className="sim-open" aria-label={row.underlyingSymbol + " 仓位推演"}
              onClick={event => {
                event.stopPropagation();
                openSim(row.underlyingConid);
              }}>推演</button>
          )}
        </>
      ),
    }),
  },
  { id: "bookUnit", label: "账面单价", cell: row => ({ node: formatMoney(row.bookUnitCost) }) },
  { id: "mark", label: "现价", cell: row => ({ node: formatMoney(row.markPrice) }) },
  { id: "qty", label: "合并股数", cell: row => ({ node: formatQty(row.openQty) }) },
  {
    id: "navWeight", label: "占净清算",
    cell: row => ({
      className: row.navWeightPercent === null ? "muted" : undefined,
      node: formatPercent(row.navWeightPercent),
    }),
  },
  { id: "bookCost", label: "IBKR 账面成本", cell: row => ({ node: formatMoney(row.bookCostTotal) }) },
  { id: "marketValue", label: "市值", cell: row => ({ node: formatMoney(row.marketValue) }) },
  { id: "stockPnl", label: "正股已实现", cell: row => ({ className: pnlClassName(row.stockRealizedPnl), node: formatSignedMoney(row.stockRealizedPnl) }) },
  { id: "optionPnl", label: "期权已实现", cell: row => ({ className: pnlClassName(row.optionRealizedPnl), node: formatSignedMoney(row.optionRealizedPnl) }) },
  { id: "netDividend", label: "净股息(含扣税)", cell: row => ({ className: pnlClassName(netDividendOf(row)), node: formatSignedMoney(netDividendOf(row)) }) },
  { id: "dilutionOffset", label: "净摊薄总额", cell: row => ({ className: pnlClassName(row.netDilutionOffset), node: formatSignedMoney(row.netDilutionOffset) }) },
  { id: "unrealized", label: "未实现盈亏", cell: row => ({ className: pnlClassName(row.unrealizedPnl), node: formatSignedMoney(row.unrealizedPnl) }) },
  {
    id: "zeroCost", label: "零成本保留",
    cell: (row, openSim) => {
      const z = row.zeroCostTarget;
      if (z.status === "sell" && z.targetShares !== null && z.deltaShares !== null) {
        const sellQty = z.deltaShares.startsWith("-") ? z.deltaShares.slice(1) : z.deltaShares;
        return {
          node: (
            <div className="zc-cell" title={`按现价 ${formatMoney(z.priceUsed)} 减仓 ${formatQty(sellQty)} 股后，摊薄总成本 ${formatMoney(z.resultingCost)}`}>
              <strong>{formatQty(z.targetShares)} 股</strong>
              <button type="button" className="zc-delta zc-sell" onClick={e => {
                e.stopPropagation();
                openSim(row.underlyingConid, "zeroCost");
              }}>减 {formatQty(sellQty)}</button>
            </div>
          ),
        };
      }
      if (z.status === "buy" && z.targetShares !== null && z.deltaShares !== null) {
        return {
          node: (
            <div className="zc-cell" title={`已负成本，按现价 ${formatMoney(z.priceUsed)} 可加仓 ${formatQty(z.deltaShares)} 股，调整后成本 ${formatMoney(z.resultingCost)}`}>
              <strong>{formatQty(z.targetShares)} 股</strong>
              <button type="button" className="zc-delta zc-buy" onClick={e => {
                e.stopPropagation();
                openSim(row.underlyingConid, "zeroCost");
              }}>可加 {formatQty(z.deltaShares)}</button>
            </div>
          ),
        };
      }
      if (z.status === "already_zero" && z.targetShares !== null) {
        return {
          node: (
            <div className="zc-cell" title={`当前摊薄总成本 ${formatMoney(z.resultingCost)}，无需调整`}>
              <strong>{formatQty(z.targetShares)} 股</strong>
              <button type="button" className="zc-delta zc-zero" onClick={e => {
                e.stopPropagation();
                openSim(row.underlyingConid, "zeroCost");
              }}>已零成本</button>
            </div>
          ),
        };
      }
      if (z.status === "unreachable") {
        return { className: "muted", node: <span title="当前价低于真实摊薄单价，减仓无法归零">未回本</span> };
      }
      if (z.status === "no_price") {
        return { className: "muted", node: "无现价" };
      }
      if (z.status === "short_unsupported") {
        return { className: "muted", node: "空头不适用" };
      }
      return { className: "muted", node: "--" };
    },
  },
  { id: "accounts", label: "账号", cell: row => ({ className: "muted wrap-cell", node: row.accounts.join(" + ") }) },
];

const DEFAULT_ORDER: readonly ColumnId[] = COLUMNS.map(column => column.id);
const ORDER_KEY = "positionColumnOrder";

function loadOrder(): ColumnId[] {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(ORDER_KEY) ?? "null");
    if (Array.isArray(saved)) {
      const result: ColumnId[] = [];
      for (const id of saved) {
        if (typeof id === "string" && DEFAULT_ORDER.includes(id as ColumnId) && !result.includes(id as ColumnId)) {
          result.push(id as ColumnId);
        }
      }
      for (let i = 0; i < DEFAULT_ORDER.length; i++) {
        const id = DEFAULT_ORDER[i]!;
        if (result.includes(id)) continue;
        const prev = i > 0 ? DEFAULT_ORDER[i - 1]! : null;
        const prevIndex = prev ? result.indexOf(prev) : -1;
        if (prevIndex >= 0) result.splice(prevIndex + 1, 0, id);
        else if (i === 0) result.unshift(id);
        else result.push(id);
      }
      return result;
    }
  } catch { /* 偏好损坏时回退默认顺序 */ }
  return [...DEFAULT_ORDER];
}

function moveColumn(order: readonly ColumnId[], from: ColumnId, to: ColumnId): ColumnId[] {
  if (from === to) return [...order];
  const next = order.filter(id => id !== from);
  next.splice(next.indexOf(to) + (order.indexOf(from) < order.indexOf(to) ? 1 : 0), 0, from);
  return next;
}

function PositionTable({
  rows,
  emptyText,
  onSelect,
  onSimulate,
}: {
  rows: readonly MergedPositionRow[];
  emptyText: string;
  onSelect: (conid: string, symbol: string) => void;
  onSimulate: (conid: string, mode?: SimMode) => void;
}) {
  const [order, setOrder] = useState<ColumnId[]>(loadOrder);
  const [dragging, setDragging] = useState<ColumnId | null>(null);
  if (rows.length === 0) {
    return <div className="empty-state">{emptyText}</div>;
  }
  const commit = (next: ColumnId[]) => {
    setOrder(next);
    try { localStorage.setItem(ORDER_KEY, JSON.stringify(next)); } catch { /* 无法持久化时仅本次生效 */ }
  };
  const shift = (id: ColumnId, delta: number) => {
    const index = order.indexOf(id);
    const target = order[index + delta];
    if (target) commit(moveColumn(order, id, target));
  };
  const columns = order.map(id => COLUMNS.find(column => column.id === id)!);
  const customized = order.some((id, index) => id !== DEFAULT_ORDER[index]);
  return (
    <div className="table-wrap" tabIndex={0} role="region" aria-label="持仓数据表">
      <div className="table-tools">
        <span className="muted">拖动表头或点 ‹ › 调整列顺序</span>
        {customized && <button className="btn" onClick={() => commit([...DEFAULT_ORDER])}>恢复默认列序</button>}
      </div>
      <table className="position-table">
        <thead>
          <tr>
            {columns.map(column => (
              <th
                key={column.id}
                scope="col"
                className={`draggable-th${dragging === column.id ? " dragging" : ""}`}
                draggable
                onDragStart={() => setDragging(column.id)}
                onDragEnd={() => setDragging(null)}
                onDragOver={event => event.preventDefault()}
                onDrop={() => {
                  if (dragging) commit(moveColumn(order, dragging, column.id));
                  setDragging(null);
                }}
              >
                <span className="th-inner">
                  <button className="th-move" aria-label={column.label + " 左移"} onClick={() => shift(column.id, -1)}>‹</button>
                  <span>{column.label}</span>
                  <button className="th-move" aria-label={column.label + " 右移"} onClick={() => shift(column.id, 1)}>›</button>
                </span>
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map(row => (
            <tr key={row.underlyingConid} className="clickable"
              onClick={() => onSelect(row.underlyingConid, row.underlyingSymbol)}>
              {columns.map(column => {
                const { className, node } = column.cell(row, onSimulate);
                return <td key={column.id} className={className}>{node}</td>;
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function NavIcon({ d }: { d: string }) {
  return (
    <svg className="nav-icon" viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor"
      strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={d} /></svg>
  );
}

export function App({ ledgers, selected, selectLedger }: {
  ledgers: LocalLedger[];
  selected?: LocalLedger;
  selectLedger: (id: string) => void;
}) {
  const state = useSyncExternalStore(dashboardStore.subscribe, dashboardStore.getSnapshot);
  const rebalanceState = useSyncExternalStore(rebalanceStore.subscribe, rebalanceStore.getSnapshot);
  const activeRebalancePlan =
    rebalanceState.plans.find((p) => p.id === rebalanceState.activePlanId) ?? rebalanceState.plans[0];
  const fileInputRef = useRef<HTMLInputElement>(null);
  const portfolio = state.portfolio;
  const coolingUntil =
    state.flexCooldownUntil && Date.parse(state.flexCooldownUntil) > Date.now()
      ? new Date(state.flexCooldownUntil).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" })
      : null;
  const navCoolingUntil =
    state.navCooldownUntil && Date.parse(state.navCooldownUntil) > Date.now()
      ? new Date(state.navCooldownUntil).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" })
      : null;

  const [showSettings, setShowSettings] = useState(false);
  const longPositions = (portfolio?.openPositions ?? []).filter(row => row.direction === "LONG");
  const tabs: ReadonlyArray<{ id: ActiveTab; label: string; count: number; icon: string }> = [
    { id: "open", label: "当前合并持仓", count: portfolio?.openPositions.length ?? 0, icon: "M3 12l9-8 9 8M5 10v10h14V10" },
    { id: "rebalance", label: "调仓计划", count: activeRebalancePlan?.steps.length ?? 0, icon: "M7 16V4m0 0L3 8m4-4l4 4m6 0v12m0 0l4-4m-4 4l-4-4" },
    { id: "closed", label: "已清仓 / 纯期权", count: portfolio?.closedOrOptionOnly.length ?? 0, icon: "M4 4h16v16H4zM8 12l3 3 5-6" },
    { id: "calendar", label: "日历流水", count: state.calendar.length, icon: "M4 6h16v14H4zM4 10h16M8 3v4M16 3v4" },
    { id: "imports", label: "导入记录", count: state.imports.length, icon: "M12 3v12m0 0l-4-4m4 4l4-4M4 20h16" },
  ];

  return (
    <div className="app-shell">
      <aside className="app-sidebar">
        <div className="brand">
          <span className="brand-mark" aria-hidden="true">IB</span>
          <div>
            <strong>IBKR 持仓分析</strong>
            <span className="brand-sub">COST BASIS ANALYZER</span>
          </div>
        </div>
        {selected && (
          <select className="ledger-select" aria-label="当前账本" value={selected.ledgerId}
            disabled={!!state.savingPurpose || state.syncing || state.syncingEquity || state.importing || state.confirming || state.deleting || state.loading}
            onChange={event => selectLedger(event.target.value)}>
            {ledgers.map(item => <option key={item.ledgerId} value={item.ledgerId}>{item.name}</option>)}
          </select>
        )}
        <nav className="side-nav" aria-label="主导航">
          {tabs.map(tab => (
            <button key={tab.id}
              className={state.activeTab === tab.id ? "nav-item active" : "nav-item"}
              onClick={() => dashboardStore.setTab(tab.id)}>
              <NavIcon d={tab.icon} />
              <span>{tab.label}</span>
              <em>{tab.count}</em>
            </button>
          ))}
        </nav>
        <nav className="side-nav side-nav-bottom" aria-label="设置">
          <button className={showSettings ? "nav-item active" : "nav-item"} onClick={() => setShowSettings(true)}>
            <NavIcon d="M12 15a3 3 0 100-6 3 3 0 000 6zM19 12l2-1-2-4-2 .6a7 7 0 00-1.6-.9L15 4h-4l-.4 2.7a7 7 0 00-1.6.9L7 7l-2 4 2 1a7 7 0 000 2l-2 1 2 4 2-.6c.5.4 1 .7 1.6.9L11 22h4l.4-2.7c.6-.2 1.1-.5 1.6-.9l2 .6 2-4-2-1c.1-.7.1-1.3 0-2z" />
            <span>Flex 凭证与设置</span>
          </button>
        </nav>
      </aside>
      <main className="app-main">
        <header className="page-header">
          <div>
            <h1>持仓与真实摊薄成本</h1>
            <p className="subtitle">
              {selected ? selected.accountIds.join("、") : "本地独立账本"} · USD 美股 · 本地数据存储
            </p>
          </div>
          <div className="header-actions">
            <div className="header-meta">
              <span className="system-time">
                {portfolio?.asOfDate ? `快照 ${portfolio.asOfDate}` : "暂无快照"}
              </span>
              <label className="meta-field" htmlFor="cutoff-date">
                起始计算日
                <input
                  id="cutoff-date"
                  type="date" disabled={state.deleting}
                  value={state.cutoffDate}
                  onChange={(e) => {
                    void dashboardStore.updateCutoffDate(e.target.value);
                  }}
                />
              </label>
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
              disabled={state.importing || state.deleting}
              onClick={() => fileInputRef.current?.click()}
            >
              {state.importing ? "导入中..." : "导入历史 XML"}
            </button>
            <button
              className="btn"
              disabled={state.deleting || !!state.savingPurpose || state.syncingEquity || !state.hasNavCredentials || navCoolingUntil !== null}
              title={navCoolingUntil ? `IBKR 限流冷却中，${navCoolingUntil} 后可再试` : state.hasNavCredentials ? "从 IBKR NAV 查询拉取最新净清算" : "请先在「Flex 凭证与设置」填写 Flex Token 与 NAV Query ID"}
              onClick={() => {
                void dashboardStore.syncEquity();
              }}
            >
              {state.syncingEquity ? "同步 NAV 中..." : navCoolingUntil ? `NAV 冷却（${navCoolingUntil} 后）` : "同步 NAV"}
            </button>
            <button
              className="btn btn-primary"
              disabled={state.deleting || !!state.savingPurpose || state.syncing || !state.hasFlexCredentials || coolingUntil !== null}
              title={coolingUntil ? `IBKR 限流冷却中，${coolingUntil} 后可再试` : state.hasFlexCredentials ? "从 IBKR Flex 拉取最新报文并预览" : "请先填写 Flex 凭证"}
              onClick={() => {
                void dashboardStore.syncFlex();
              }}
            >
              {state.syncing ? "正在请求报表，可能需要几分钟…" : coolingUntil ? `冷却中（${coolingUntil} 后）` : "同步持仓分析"}
            </button>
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


        {showSettings && (
          <div className="modal-backdrop" onClick={() => setShowSettings(false)}>
            <div className="modal cred-modal" role="dialog" aria-modal="true" aria-labelledby="cred-modal-title"
              onClick={event => event.stopPropagation()}>
              <div className="cred-modal-head">
                <div>
                  <h2 id="cred-modal-title">Flex 凭证与设置</h2>
                  <p className="subtitle">
                    详细报表{state.hasFlexCredentials ? "已配" : "未配"} · NAV{state.hasNavCredentials ? "已配" : "未配"}
                  </p>
                </div>
                <button type="button" className="btn" onClick={() => setShowSettings(false)}>关闭</button>
              </div>
              <form aria-label="Flex 凭证配置" className="cred-form" autoComplete="off"
                onSubmit={async event => {
                  event.preventDefault();
                  const form = event.currentTarget;
                  const data = new FormData(form);
                  if (await dashboardStore.saveFlexConfig(
                    String(data.get("token") ?? ""),
                    String(data.get("analysisQueryId") ?? ""),
                    String(data.get("navQueryId") ?? ""),
                  )) {
                    form.reset();
                    setShowSettings(false);
                  }
                }}>
                <label className="cred-field">
                  <span className="cred-label">
                    Flex Token
                    {state.hasFlexToken && <span className="cred-ok" title="已配置" aria-label="已配置">✓</span>}
                  </span>
                  <input name="token" type="password" required={!state.hasFlexToken}
                    placeholder={state.hasFlexToken ? "已配置，留空保持不变" : "输入 Flex Token"}
                    autoComplete="off" aria-label="Flex Token" />
                </label>
                <label className="cred-field">
                  <span className="cred-label">
                    详细报表 Query ID
                    {state.hasFlexCredentials && <span className="cred-ok" title="已配置" aria-label="已配置">✓</span>}
                  </span>
                  <input name="analysisQueryId" type="password" inputMode="numeric" pattern="[0-9]*"
                    placeholder={state.hasFlexCredentials ? "已配置，留空保持不变" : "持仓 / 交易 / 现金流水 Query ID"}
                    autoComplete="off" aria-label="详细报表 Query ID" />
                </label>
                <label className="cred-field">
                  <span className="cred-label">
                    NAV Query ID
                    {state.hasNavCredentials && <span className="cred-ok" title="已配置" aria-label="已配置">✓</span>}
                  </span>
                  <input name="navQueryId" type="password" inputMode="numeric" pattern="[0-9]*"
                    placeholder={state.hasNavCredentials ? "已配置，留空保持不变" : "净清算 Equity Summary Query ID"}
                    autoComplete="off" aria-label="NAV Query ID" />
                </label>
                <p className="subtitle">只填写需要新增或修改的项即可，已配置项留空会自动保留。</p>
                <div className="modal-actions">
                  <button type="button" className="btn" onClick={() => setShowSettings(false)}>取消</button>
                  <button className="btn btn-primary" type="submit"
                    disabled={state.loading || !!state.savingPurpose || state.syncing || state.syncingEquity}>
                    {state.savingPurpose ? "保存中…" : "保存"}
                  </button>
                </div>
              </form>
            </div>
          </div>
        )}

      {portfolio && state.activeTab !== "rebalance" && (
        <section className="kpi-grid">
          <div className="kpi-card">
            <div className="kpi-label">在手账面总成本</div>
            <div className="kpi-value">{formatMoney(portfolio.totalBookCost)}</div>
            <div className="kpi-sub">市值 {formatMoney(portfolio.totalMarketValue)}</div>
          </div>
          <div className="kpi-card">
            <div className="kpi-label">在手仓位占净清算</div>
            <div className="kpi-value">{formatPercent(portfolio.totalNavWeightPercent)}</div>
            <div className="kpi-sub">
              {portfolio.totalNav !== null ? `合并净清算 ${formatMoney(portfolio.totalNav)}` : "请先配置并点击「同步 NAV」"}
            </div>
          </div>
          <div className="kpi-card">
            <div className="kpi-label">在手真实摊薄总成本</div>
            <div className="kpi-value">{formatMoney(portfolio.totalDilutedCost)}</div>
            <div className="kpi-sub">
              {portfolio.cutoffDate ? `自 ${portfolio.cutoffDate} 起摊薄` : "全历史流水摊薄"}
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


      {state.activeTab === "rebalance" ? (
        state.loading && !portfolio ? (
          <section className="panel">
            <div className="empty-state">正在加载本地账本...</div>
          </section>
        ) : (
          <RebalancePanel portfolio={portfolio} />
        )
      ) : (
      <section className="panel">
        {state.loading && !portfolio ? (
          <div className="empty-state">正在加载本地账本...</div>
        ) : state.activeTab === "open" ? (
          <PositionTable
            rows={portfolio?.openPositions ?? []}
            emptyText="暂无当前合并持仓，请先点击右上角「导入历史 XML」。"
            onSelect={(conid, sym) => void dashboardStore.openLedger(conid, sym)}
            onSimulate={(conid, mode) => dashboardStore.openSimulation(conid, mode)}
          />
        ) : state.activeTab === "closed" ? (
          <PositionTable
            rows={portfolio?.closedOrOptionOnly ?? []}
            emptyText="当前起始日之后没有已清仓或纯期权收益标的。"
            onSelect={(conid, sym) => void dashboardStore.openLedger(conid, sym)}
            onSimulate={(conid, mode) => dashboardStore.openSimulation(conid, mode)}
          />
        ) : state.activeTab === "calendar" ? (
          <div className="table-wrap" tabIndex={0} role="region" aria-label="日历流水表">
            <table>
              <thead>
                <tr>
                  <th scope="col">日期</th>
                  <th scope="col">成交笔数</th>
                  <th scope="col">正股已实现</th>
                  <th scope="col">期权已实现</th>
                  <th scope="col">佣金(仅展示)</th>
                  <th scope="col">股息</th>
                  <th scope="col">预扣税</th>
                  <th scope="col">利息/其他费</th>
                  <th scope="col">涉及标的</th>
                </tr>
              </thead>
              <tbody>
                {state.calendar.map((entry) => (
                  <tr key={entry.eventDate}>
                    <td><strong>{entry.eventDate}</strong></td>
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
                      {formatSignedMoney(String(Number(entry.interest) + Number(entry.otherFees)))}
                    </td>
                    <td className="muted">{entry.symbols.join(", ")}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <div className="table-wrap" tabIndex={0} role="region" aria-label="导入记录表">
            <table>
              <thead>
                <tr>
                  <th scope="col">导入 ID</th>
                  <th scope="col">来源</th>
                  <th scope="col">查询名称</th>
                  <th scope="col">日期区间</th>
                  <th scope="col">导入时间</th>
                  <th scope="col">操作</th>
                </tr>
              </thead>
              <tbody>
                {state.imports.map((imp) => (
                  <tr key={imp.importId}>
                    <td>#{imp.importId}</td>
                    <td>{imp.sourceType}</td>
                    <td>{imp.queryName || "--"}</td>
                    <td>
                      {imp.statementFrom ?? "--"} ~ {imp.statementTo ?? "--"}
                    </td>
                    <td className="muted">{imp.importedAt.slice(0, 19).replace("T", " ")}</td>
                    <td>
                      <button className="btn neg" disabled={state.deleting || state.loading || state.importing ||
                        state.syncing || state.syncingEquity || state.previewQueue.length > 0} onClick={() => {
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
      )}

      {state.simConid && longPositions.length > 0 && (
        <DilutionWorkspace
          rows={longPositions}
          selectedConid={state.simConid}
          mode={state.simMode}
          onSelectConid={conid => dashboardStore.setSimConid(conid)}
          onChangeMode={mode => dashboardStore.setSimMode(mode)}
          onClose={() => dashboardStore.closeSimulation()}
        />
      )}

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
                          <td className="left">{ev.eventDate}<div className="muted">{ev.accountId}</div></td>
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
      </main>
    </div>
  );
}
