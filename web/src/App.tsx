import { useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import type { LocalLedger, MergedPositionRow } from "../../shared/src/types";
import { DilutionWorkspace } from "./DilutionPanel";
import { ImportPreviewModal } from "./ImportPreviewModal";
import { RebalancePanel } from "./RebalancePanel";
import { formatMoney, formatPercent, formatQty, formatSignedMoney, pnlClassName } from "./format";
import { rebalanceStore } from "./rebalanceStore";
import { dashboardStore, type ActiveTab, type SimMode } from "./store";

type ColumnId =
  | "symbol" | "direction" | "dilutedUnit" | "bookUnit" | "mark" | "qty" | "navWeight"
  | "bookCost" | "marketValue" | "stockPnl" | "optionPnl" | "netDividend" | "dilutionOffset"
  | "unrealized" | "zeroCost" | "accounts";

interface ColumnDef {
  id: ColumnId;
  label: string;
  align?: "left" | "center" | "right";
  highlight?: boolean;
  cell: (row: MergedPositionRow, openSim: (conid: string, mode?: SimMode) => void) => { className?: string; node: ReactNode };
}

function ledgerCategoryBadge(category: string, description: string): string {
  const desc = description.trim().toUpperCase();
  if (desc.startsWith("BUY ") || desc === "BUY") return "badge badge-buy";
  if (desc.startsWith("SELL ") || desc === "SELL") return "badge badge-sell";
  if (category === "OPT") return "badge badge-opt";
  return "badge badge-neutral";
}

const netDividendOf = (row: MergedPositionRow) => String(Number(row.dividends) + Number(row.withholdingTax));

function formatCooldown(iso: string | null): string | null {
  return iso && Date.parse(iso) > Date.now()
    ? new Date(iso).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" })
    : null;
}

function renderZeroCostCell(row: MergedPositionRow, openSim: (conid: string, mode?: SimMode) => void) {
  const z = row.zeroCostTarget;
  const action =
    z.status === "sell" && z.targetShares !== null && z.deltaShares !== null
      ? (() => {
          const sellQty = z.deltaShares.startsWith("-") ? z.deltaShares.slice(1) : z.deltaShares;
          return {
            cls: "zc-sell",
            label: `减 ${formatQty(sellQty)}`,
            title: `按现价 ${formatMoney(z.priceUsed)} 减仓 ${formatQty(sellQty)} 股后，摊薄总成本 ${formatMoney(z.resultingCost)}`,
          };
        })()
      : z.status === "buy" && z.targetShares !== null && z.deltaShares !== null
        ? {
            cls: "zc-buy",
            label: `可加 ${formatQty(z.deltaShares)}`,
            title: `已负成本，按现价 ${formatMoney(z.priceUsed)} 可加仓 ${formatQty(z.deltaShares)} 股，调整后成本 ${formatMoney(z.resultingCost)}`,
          }
        : z.status === "already_zero" && z.targetShares !== null
          ? {
              cls: "zc-zero",
              label: "已零成本",
              title: `当前摊薄总成本 ${formatMoney(z.resultingCost)}，无需调整`,
            }
          : null;

  if (action && z.targetShares !== null) {
    return {
      node: (
        <div className="zc-cell" title={action.title}>
          <strong>{formatQty(z.targetShares)} 股</strong>
          <button
            type="button"
            className={`zc-delta ${action.cls}`}
            onClick={e => { e.stopPropagation(); openSim(row.underlyingConid, "zeroCost"); }}
          >
            {action.label}
          </button>
        </div>
      ),
    };
  }
  if (z.status === "unreachable") return { className: "muted", node: <span title="当前价低于真实摊薄单价，减仓无法归零">未回本</span> };
  if (z.status === "no_price") return { className: "muted", node: "无现价" };
  if (z.status === "short_unsupported") return { className: "muted", node: "空头不适用" };
  return { className: "muted", node: "--" };
}

const COLUMNS: readonly ColumnDef[] = [
  {
    id: "symbol",
    label: "标的",
    align: "left",
    cell: row => ({
      className: "symbol-cell left",
      node: (
        <>
          {row.underlyingSymbol}
          {row.openOptions.length > 0 && <span className="badge badge-opt">{row.openOptions.length} 期权腿</span>}
        </>
      ),
    }),
  },
  {
    id: "direction",
    label: "方向",
    align: "center",
    cell: row => ({
      className: "direction-cell center",
      node: (
        <span className={row.direction === "LONG" ? "badge badge-long" : row.direction === "SHORT" ? "badge badge-short" : "badge"}>
          {row.direction}
        </span>
      ),
    }),
  },
  {
    id: "dilutedUnit",
    label: "真实摊薄单价",
    highlight: true,
    cell: (row, openSim) => ({
      className: "col-highlight",
      node: (
        <>
          <strong>{formatMoney(row.dilutedUnitCost)}</strong>
          {row.direction === "LONG" && (
            <button
              type="button"
              className="sim-open"
              aria-label={`${row.underlyingSymbol} 仓位推演`}
              onClick={e => { e.stopPropagation(); openSim(row.underlyingConid); }}
            >
              推演
            </button>
          )}
        </>
      ),
    }),
  },
  { id: "bookUnit", label: "账面单价", cell: row => ({ node: formatMoney(row.bookUnitCost) }) },
  { id: "mark", label: "现价", cell: row => ({ node: formatMoney(row.markPrice) }) },
  { id: "qty", label: "合并股数", cell: row => ({ node: formatQty(row.openQty) }) },
  {
    id: "navWeight",
    label: "占净清算",
    cell: row => ({ className: row.navWeightPercent === null ? "muted" : "nav-weight-cell", node: formatPercent(row.navWeightPercent) }),
  },
  { id: "bookCost", label: "IBKR 账面成本", cell: row => ({ node: formatMoney(row.bookCostTotal) }) },
  { id: "marketValue", label: "市值", cell: row => ({ node: formatMoney(row.marketValue) }) },
  { id: "stockPnl", label: "正股已实现", cell: row => ({ className: pnlClassName(row.stockRealizedPnl), node: formatSignedMoney(row.stockRealizedPnl) }) },
  { id: "optionPnl", label: "期权已实现", cell: row => ({ className: pnlClassName(row.optionRealizedPnl), node: formatSignedMoney(row.optionRealizedPnl) }) },
  { id: "netDividend", label: "净股息(含扣税)", cell: row => ({ className: pnlClassName(netDividendOf(row)), node: formatSignedMoney(netDividendOf(row)) }) },
  { id: "dilutionOffset", label: "净摊薄总额", cell: row => ({ className: pnlClassName(row.netDilutionOffset), node: formatSignedMoney(row.netDilutionOffset) }) },
  { id: "unrealized", label: "未实现盈亏", cell: row => ({ className: pnlClassName(row.unrealizedPnl), node: formatSignedMoney(row.unrealizedPnl) }) },
  { id: "zeroCost", label: "零成本保留", align: "center", cell: renderZeroCostCell },
  { id: "accounts", label: "账号", align: "left", cell: row => ({ className: "muted left wrap-cell", node: row.accounts.join(" + ") }) },
];

const DEFAULT_ORDER: readonly ColumnId[] = COLUMNS.map(c => c.id);
const CORE_OPEN_COLUMNS: readonly ColumnId[] = [
  "symbol", "direction", "dilutedUnit", "bookUnit", "mark", "qty", "marketValue", "navWeight", "unrealized", "zeroCost",
];
const CLOSED_COLUMNS: readonly ColumnId[] = [
  "symbol", "stockPnl", "optionPnl", "netDividend", "dilutionOffset", "accounts",
];
const ORDER_KEY = "positionColumnOrder";
const VIEW_MODE_KEY = "positionViewMode";

type PositionViewMode = "core" | "full";

function loadViewMode(): PositionViewMode {
  try {
    return localStorage.getItem(VIEW_MODE_KEY) === "full" ? "full" : "core";
  } catch {
    return "core";
  }
}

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
        const prevIndex = i > 0 ? result.indexOf(DEFAULT_ORDER[i - 1]!) : -1;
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
  variant,
  emptyText,
  onSelect,
  onSimulate,
}: {
  rows: readonly MergedPositionRow[];
  variant: "open" | "closed";
  emptyText: string;
  onSelect: (conid: string, symbol: string) => void;
  onSimulate: (conid: string, mode?: SimMode) => void;
}) {
  const [order, setOrder] = useState<ColumnId[]>(loadOrder);
  const [viewMode, setViewMode] = useState<PositionViewMode>(loadViewMode);
  const [dragging, setDragging] = useState<ColumnId | null>(null);
  if (rows.length === 0) return <div className="empty-state">{emptyText}</div>;

  const commitOrder = (next: ColumnId[]) => {
    setOrder(next);
    try { localStorage.setItem(ORDER_KEY, JSON.stringify(next)); } catch { /* 无法持久化时仅本次生效 */ }
  };
  const commitView = (next: PositionViewMode) => {
    setViewMode(next);
    try { localStorage.setItem(VIEW_MODE_KEY, next); } catch { /* 无法持久化时仅本次生效 */ }
  };
  const shift = (id: ColumnId, delta: number) => {
    const visibleIds = columns.map(c => c.id);
    const target = visibleIds[visibleIds.indexOf(id) + delta];
    if (target) commitOrder(moveColumn(order, id, target));
  };

  const allowedIds =
    variant === "closed"
      ? CLOSED_COLUMNS
      : viewMode === "core"
        ? CORE_OPEN_COLUMNS
        : DEFAULT_ORDER;
  const visibleOrder = order.filter(id => allowedIds.includes(id));
  const columns = visibleOrder.map(id => COLUMNS.find(c => c.id === id)!);
  const customized = order.some((id, index) => id !== DEFAULT_ORDER[index]);

  return (
    <>
      <div className="table-tools">
        <div className="table-tools-left">
          {variant === "open" && (
            <div className="view-seg" role="tablist" aria-label="持仓列视图">
              <button
                type="button"
                role="tab"
                aria-selected={viewMode === "core"}
                className={viewMode === "core" ? "active" : ""}
                onClick={() => commitView("core")}
              >
                核心视图 ({CORE_OPEN_COLUMNS.length} 列)
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={viewMode === "full"}
                className={viewMode === "full" ? "active" : ""}
                onClick={() => commitView("full")}
              >
                完整拆解 ({DEFAULT_ORDER.length} 列)
              </button>
            </div>
          )}
          <span className="muted">点击行查看摊薄明细 · 拖动表头可调整列序</span>
        </div>
        <div className="table-tools-right">
          {customized && <button type="button" className="btn" onClick={() => commitOrder([...DEFAULT_ORDER])}>恢复默认列序</button>}
        </div>
      </div>
      <div className="table-wrap" tabIndex={0} role="region" aria-label="持仓数据表">
        <table className={variant === "open" && viewMode === "full" ? "position-table dense-table" : "position-table"}>
          <thead>
            <tr>
              {columns.map((column, idx) => {
                const isSticky = idx === 0 && column.id === "symbol";
                const alignCls = column.align === "left" ? " left" : column.align === "center" ? " center" : "";
                return (
                  <th
                    key={column.id}
                    scope="col"
                    className={`draggable-th${alignCls}${column.highlight ? " col-highlight" : ""}${isSticky ? " sticky-col" : ""}${dragging === column.id ? " dragging" : ""}`}
                    draggable
                    onDragStart={() => setDragging(column.id)}
                    onDragEnd={() => setDragging(null)}
                    onDragOver={e => e.preventDefault()}
                    onDrop={() => { if (dragging) commitOrder(moveColumn(order, dragging, column.id)); setDragging(null); }}
                  >
                    {idx > 0 && (
                      <button
                        type="button"
                        className="th-move th-move-left"
                        draggable={false}
                        aria-label={`${column.label} 左移`}
                        onMouseDown={e => e.stopPropagation()}
                        onClick={() => shift(column.id, -1)}
                      >
                        ‹
                      </button>
                    )}
                    <span className="th-inner"><span>{column.label}</span></span>
                    {idx < columns.length - 1 && (
                      <button
                        type="button"
                        className="th-move th-move-right"
                        draggable={false}
                        aria-label={`${column.label} 右移`}
                        onMouseDown={e => e.stopPropagation()}
                        onClick={() => shift(column.id, 1)}
                      >
                        ›
                      </button>
                    )}
                  </th>
                );
              })}
            </tr>
          </thead>
          <tbody>
            {rows.map(row => (
              <tr key={row.underlyingConid} className="clickable" onClick={() => onSelect(row.underlyingConid, row.underlyingSymbol)}>
                {columns.map((column, idx) => {
                  const { className, node } = column.cell(row, onSimulate);
                  const isSticky = idx === 0 && column.id === "symbol";
                  const alignCls = column.align === "center" ? "center" : column.align === "left" ? "left" : "";
                  const fullClass = [className, alignCls, isSticky ? "sticky-col" : ""].filter(Boolean).join(" ") || undefined;
                  return <td key={column.id} className={fullClass}>{node}</td>;
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  );
}

function NavIcon({ d }: { d: string }) {
  return (
    <svg className="nav-icon" viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={d} />
    </svg>
  );
}

export function App({
  ledgers,
  selected,
  selectLedger,
}: {
  ledgers: LocalLedger[];
  selected?: LocalLedger;
  selectLedger: (id: string) => void;
}) {
  const state = useSyncExternalStore(dashboardStore.subscribe, dashboardStore.getSnapshot);
  const rebalanceState = useSyncExternalStore(rebalanceStore.subscribe, rebalanceStore.getSnapshot);
  const activeRebalancePlan = rebalanceState.plans.find(p => p.id === rebalanceState.activePlanId) ?? rebalanceState.plans[0];
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [showSettings, setShowSettings] = useState(false);

  const isCloudMode = ((import.meta as { env?: { BASE_URL?: string } }).env?.BASE_URL || "/") !== "/";
  const portfolio = state.portfolio;
  const coolingUntil = formatCooldown(state.flexCooldownUntil);
  const navCoolingUntil = formatCooldown(state.navCooldownUntil);
  const longPositions = (portfolio?.openPositions ?? []).filter(row => row.direction === "LONG");
  const busy = !!state.savingPurpose || state.syncing || state.syncingEquity || state.importing || state.confirming || state.deleting || state.loading;

  const tabs: ReadonlyArray<{ id: ActiveTab; label: string; count: number; icon: string }> = [
    { id: "open", label: "当前合并持仓", count: portfolio?.openPositions.length ?? 0, icon: "M3 12l9-8 9 8M5 10v10h14V10" },
    { id: "rebalance", label: "调仓计划", count: activeRebalancePlan?.steps.length ?? 0, icon: "M7 16V4m0 0L3 8m4-4l4 4m6 0v12m0 0l4-4m-4 4l-4-4" },
    { id: "closed", label: "已清仓 / 纯期权", count: portfolio?.closedOrOptionOnly.length ?? 0, icon: "M4 4h16v16H4zM8 12l3 3 5-6" },
    { id: "calendar", label: "日历流水", count: state.calendar.length, icon: "M4 6h16v14H4zM4 10h16M8 3v4M16 3v4" },
  ];

  const credFields = [
    { name: "token", label: "Flex Token", ok: state.hasFlexToken, required: !state.hasFlexToken, numeric: false, placeholder: state.hasFlexToken ? "已配置，留空保持不变" : "输入 Flex Token" },
    { name: "analysisQueryId", label: "详细报表 Query ID", ok: state.hasFlexCredentials, required: false, numeric: true, placeholder: state.hasFlexCredentials ? "已配置，留空保持不变" : "持仓 / 交易 / 现金流水 Query ID" },
    { name: "navQueryId", label: "NAV Query ID", ok: state.hasNavCredentials, required: false, numeric: true, placeholder: state.hasNavCredentials ? "已配置，留空保持不变" : "净清算 Equity Summary Query ID" },
  ];

  const kpis = portfolio
    ? [
        { icon: "M3 18l6-7 4 4 8-10M14 5h7v7", label: "正股已实现盈亏", value: formatSignedMoney(portfolio.totalStockRealizedPnl), valCls: pnlClassName(portfolio.totalStockRealizedPnl), sub: "含已清仓标的" },
        { icon: "M6 4v16M3 8h6v7H3zM17 3v18M14 6h6v7h-6z", label: "期权已实现盈亏", value: formatSignedMoney(portfolio.totalOptionRealizedPnl), valCls: pnlClassName(portfolio.totalOptionRealizedPnl), sub: "权利金已归集至底层标的" },
        { icon: "M12 2a10 10 0 1 0 0 20 10 10 0 1 0 0-20M8 12h8M12 8v8", label: "股息 / 预扣税", value: formatSignedMoney(portfolio.totalDividends), valCls: "pos", sub: `扣税 ${formatSignedMoney(portfolio.totalWithholdingTax)}`, subCls: "neg" },
        { icon: "M12 2a10 10 0 1 0 0 20 10 10 0 1 0 0-20M8 16l8-8M8 8h.01M16 16h.01", label: "账户级利息 / 费用", value: formatSignedMoney(portfolio.accountLevelInterest), valCls: pnlClassName(portfolio.accountLevelInterest), sub: `费用 ${formatSignedMoney(portfolio.accountLevelFees)}（不摊入个股）` },
      ]
    : [];

  const showOverview = portfolio && (state.activeTab === "open" || state.activeTab === "closed");

  const pageTitles: Record<ActiveTab, string> = {
    open: "持仓与真实摊薄成本",
    rebalance: "组合调仓计划",
    closed: "已清仓 / 纯期权收益",
    calendar: "日历流水",
  };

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
          <select className="ledger-select" aria-label="当前账本" value={selected.ledgerId} disabled={busy} onChange={e => selectLedger(e.target.value)}>
            {ledgers.map(item => <option key={item.ledgerId} value={item.ledgerId}>{item.name}</option>)}
          </select>
        )}
        <nav className="side-nav" aria-label="主导航">
          {tabs.map(tab => (
            <button key={tab.id} className={state.activeTab === tab.id ? "nav-item active" : "nav-item"} onClick={() => dashboardStore.setTab(tab.id)}>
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
          {isCloudMode && (
            <a className="nav-item" href="/" style={{ textDecoration: "none" }}>
              <NavIcon d="M19 12H5m7-7l-7 7 7 7" />
              <span>返回基金看板</span>
            </a>
          )}
        </nav>
      </aside>

      <main className="app-main">
        <header className={showOverview ? "page-header overview" : "page-header"}>
          <div className="page-header-title">
            <h1>
              {showOverview && <NavIcon d="M3 3h18v18H3zM9 3v18M15 3v18M3 9h18M3 15h18" />}
              {pageTitles[state.activeTab]}
            </h1>
            <p className="subtitle">{selected ? selected.accountIds.join("、") : isCloudMode ? "云端分析账本" : "本地独立账本"} · USD 美股 · {isCloudMode ? "Cloudflare D1 存储" : "本地数据存储"}</p>
          </div>
          <div className="header-actions">
            <div className="header-meta">
              <span className="system-time">{portfolio?.asOfDate ? `快照 ${portfolio.asOfDate}` : "暂无快照"}</span>
              <label className="meta-field" htmlFor="cutoff-date">
                起始计算日
                <input id="cutoff-date" type="date" disabled={state.deleting} value={state.cutoffDate} onChange={e => void dashboardStore.updateCutoffDate(e.target.value)} />
              </label>
            </div>
            <input ref={fileInputRef} type="file" accept=".xml" multiple hidden onChange={e => { void dashboardStore.importXmlFiles(e.target.files); e.target.value = ""; }} />
            <button className="btn" disabled={state.importing || state.deleting} onClick={() => fileInputRef.current?.click()}>
              {state.importing ? "导入中..." : "导入历史 XML"}
            </button>
            <button
              className="btn"
              disabled={state.deleting || !!state.savingPurpose || state.syncingEquity || !state.hasNavCredentials || navCoolingUntil !== null}
              title={navCoolingUntil ? `IBKR 限流冷却中，${navCoolingUntil} 后可再试` : state.hasNavCredentials ? "从 IBKR NAV 查询拉取最新净清算" : "请先在「Flex 凭证与设置」填写 Flex Token 与 NAV Query ID"}
              onClick={() => void dashboardStore.syncEquity()}
            >
              {state.syncingEquity ? "同步 NAV 中..." : navCoolingUntil ? `NAV 冷却（${navCoolingUntil} 后）` : "同步 NAV"}
            </button>
            <button
              className="btn btn-primary"
              disabled={state.deleting || !!state.savingPurpose || state.syncing || !state.hasFlexCredentials || coolingUntil !== null}
              title={coolingUntil ? `IBKR 限流冷却中，${coolingUntil} 后可再试` : state.hasFlexCredentials ? "从 IBKR Flex 拉取最新报文并预览" : "请先填写 Flex 凭证"}
              onClick={() => void dashboardStore.syncFlex()}
            >
              {state.syncing ? "正在请求报表，可能需要几分钟…" : coolingUntil ? `冷却中（${coolingUntil} 后）` : "同步持仓分析"}
            </button>
          </div>
          {showOverview && (
            <section className="kpi-grid" aria-label="持仓概览">
              {kpis.map(k => (
                <div key={k.label} className="kpi-card">
                  <span className="kpi-icon"><NavIcon d={k.icon} /></span>
                  <div className="kpi-info">
                    <div className="kpi-label">{k.label}</div>
                    <div className={`kpi-value${k.valCls ? ` ${k.valCls}` : ""}`}>{k.value}</div>
                    <div className={`kpi-sub${k.subCls ? ` ${k.subCls}` : ""}`}>{k.sub}</div>
                  </div>
                </div>
              ))}
            </section>
          )}
        </header>

        <ImportPreviewModal queue={state.previewQueue} />

        {([
          [state.error, "banner-error"],
          [state.notice, "banner-info"],
        ] as const).map(([msg, cls]) =>
          msg ? (
            <div key={cls} className={`banner ${cls}`}>
              <span>{msg}</span>
              <button className="btn" onClick={() => dashboardStore.clearNotice()}>关闭</button>
            </div>
          ) : null,
        )}

        {showSettings && (
          <div className="modal-backdrop" onClick={() => setShowSettings(false)}>
            <div className="modal cred-modal" role="dialog" aria-modal="true" aria-labelledby="cred-modal-title" onClick={e => e.stopPropagation()}>
              <div className="cred-modal-head">
                <div>
                  <h2 id="cred-modal-title">Flex 凭证与设置</h2>
                  <p className="subtitle">
                    详细报表{state.hasFlexCredentials ? "已配" : "未配"} · NAV{state.hasNavCredentials ? "已配" : "未配"}
                  </p>
                </div>
                <button type="button" className="btn" onClick={() => setShowSettings(false)}>关闭</button>
              </div>
              <form
                aria-label="Flex 凭证配置"
                className="cred-form"
                autoComplete="off"
                onSubmit={async e => {
                  e.preventDefault();
                  const form = e.currentTarget;
                  const data = new FormData(form);
                  if (await dashboardStore.saveFlexConfig(String(data.get("token") ?? ""), String(data.get("analysisQueryId") ?? ""), String(data.get("navQueryId") ?? ""))) {
                    form.reset();
                    setShowSettings(false);
                  }
                }}
              >
                {credFields.map(f => (
                  <label key={f.name} className="cred-field">
                    <span className="cred-label">
                      {f.label}
                      {f.ok && <span className="cred-ok" title="已配置" aria-label="已配置">✓</span>}
                    </span>
                    <input
                      name={f.name}
                      type="password"
                      required={f.required}
                      inputMode={f.numeric ? "numeric" : undefined}
                      pattern={f.numeric ? "[0-9]*" : undefined}
                      placeholder={f.placeholder}
                      autoComplete="off"
                      aria-label={f.label}
                    />
                  </label>
                ))}
                <p className="subtitle">只填写需要新增或修改的项即可，已配置项留空会自动保留。</p>
                <div className="modal-actions">
                  <button type="button" className="btn" onClick={() => setShowSettings(false)}>取消</button>
                  <button className="btn btn-primary" type="submit" disabled={state.loading || !!state.savingPurpose || state.syncing || state.syncingEquity}>
                    {state.savingPurpose ? "保存中…" : "保存"}
                  </button>
                </div>
              </form>
            </div>
          </div>
        )}

        {state.activeTab === "rebalance" ? (
          state.loading && !portfolio ? (
            <section className="panel"><div className="empty-state">正在加载本地账本...</div></section>
          ) : (
            <RebalancePanel portfolio={portfolio} />
          )
        ) : (
          <section className="panel table-panel">
            {state.loading && !portfolio ? (
              <div className="empty-state">正在加载本地账本...</div>
            ) : state.activeTab === "open" || state.activeTab === "closed" ? (
              <PositionTable
                variant={state.activeTab}
                rows={(state.activeTab === "open" ? portfolio?.openPositions : portfolio?.closedOrOptionOnly) ?? []}
                emptyText={state.activeTab === "open" ? "暂无当前合并持仓，请先点击右上角「导入历史 XML」。" : "当前起始日之后没有已清仓或纯期权收益标的。"}
                onSelect={(conid, sym) => void dashboardStore.openLedger(conid, sym)}
                onSimulate={(conid, mode) => dashboardStore.openSimulation(conid, mode)}
              />
            ) : (
              state.calendar.length === 0 ? (
                <div className="empty-state">暂无日历流水记录，请先导入历史 XML 或同步持仓分析。</div>
              ) : (
                <div className="table-wrap" tabIndex={0} role="region" aria-label="日历流水表">
                  <table>
                    <thead>
                      <tr>
                        <th scope="col" className="left">日期</th><th scope="col">成交笔数</th><th scope="col">正股已实现</th>
                        <th scope="col">期权已实现</th><th scope="col">佣金(仅展示)</th><th scope="col">股息</th>
                        <th scope="col">预扣税</th><th scope="col">利息/其他费</th><th scope="col" className="left">涉及标的</th>
                      </tr>
                    </thead>
                    <tbody>
                      {state.calendar.map(entry => (
                        <tr key={entry.eventDate}>
                          <td className="left table-number">{entry.eventDate}</td>
                          <td>{entry.tradeCount}</td>
                          <td className={pnlClassName(entry.stockRealizedPnl)}>{formatSignedMoney(entry.stockRealizedPnl)}</td>
                          <td className={pnlClassName(entry.optionRealizedPnl)}>{formatSignedMoney(entry.optionRealizedPnl)}</td>
                          <td className="muted">{formatSignedMoney(entry.commissions)}</td>
                          <td className={pnlClassName(entry.dividends)}>{formatSignedMoney(entry.dividends)}</td>
                          <td className={pnlClassName(entry.withholdingTax)}>{formatSignedMoney(entry.withholdingTax)}</td>
                          <td className={pnlClassName(entry.interest)}>{formatSignedMoney(String(Number(entry.interest) + Number(entry.otherFees)))}</td>
                          <td className="muted left symbols-cell">{entry.symbols.join(", ")}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )
            )}
          </section>
        )}

        {state.activeTab === "open" && portfolio && (
          <section className="panel table-panel import-history" aria-labelledby="import-history-title">
            <h2 id="import-history-title">
              <NavIcon d="M12 3v12m0 0l-4-4m4 4l4-4M4 20h16" />
              导入记录
              <span className="muted">{state.imports.length} 条</span>
            </h2>
            {state.imports.length === 0 ? (
              <div className="empty-state">暂无导入记录，点击页头的「导入历史 XML」开始。</div>
            ) : (
              <div className="table-wrap" tabIndex={0} role="region" aria-label="导入记录表">
                <table>
                  <thead>
                    <tr>
                      <th scope="col" className="left">导入 ID</th><th scope="col" className="left">来源</th><th scope="col" className="left">查询名称</th>
                      <th scope="col" className="left">日期区间</th><th scope="col" className="left">导入时间</th><th scope="col" className="center">操作</th>
                    </tr>
                  </thead>
                  <tbody>
                    {state.imports.map(imp => (
                      <tr key={imp.importId}>
                        <td className="left table-number">#{imp.importId}</td>
                        <td className="left">{imp.sourceType}</td>
                        <td className="left">{imp.queryName || "--"}</td>
                        <td className="left table-number">{imp.statementFrom ?? "--"} ~ {imp.statementTo ?? "--"}</td>
                        <td className="muted left table-number">{imp.importedAt.slice(0, 19).replace("T", " ")}</td>
                        <td className="center">
                          {isCloudMode ? (
                            <span className="muted">--</span>
                          ) : (
                            <button
                              className="btn btn-danger-ghost"
                              disabled={state.deleting || state.loading || state.importing || state.syncing || state.syncingEquity || state.previewQueue.length > 0}
                              onClick={() => {
                                if (window.confirm(`删除导入 #${imp.importId}（${imp.statementFrom ?? "--"} 至 ${imp.statementTo ?? "--"}）？\n\n将删除数据库中该次导入的独有成交、现金流水及持仓快照，并按其他报表恢复重叠数据。原始 XML 会保留。此操作无法一键撤销。`)) {
                                  void dashboardStore.deleteImport(imp);
                                }
                              }}
                            >
                              删除
                            </button>
                          )}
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
            <aside className="drawer" onClick={e => e.stopPropagation()}>
              <div className="drawer-header">
                <div>
                  <strong>{state.selectedSymbol} 摊薄明细追溯</strong>
                  <div className="subtitle">
                    底层合约 {state.selectedConid}{state.cutoffDate ? ` · 自 ${state.cutoffDate} 起` : ""}
                  </div>
                </div>
                <button className="btn" onClick={() => dashboardStore.closeLedger()}>关闭</button>
              </div>
              <div className="drawer-body">
                {state.ledgerLoading ? (
                  <div className="empty-state">加载明细中...</div>
                ) : (
                  <div className="table-wrap">
                    <table>
                      <thead>
                        <tr>
                          <th className="left">日期</th><th className="left">类型</th><th className="left">合约/说明</th>
                          <th>数量</th><th>成交价</th><th>佣金</th><th>盈亏/现金</th>
                        </tr>
                      </thead>
                      <tbody>
                        {state.ledgerEvents.map(ev => (
                          <tr key={JSON.stringify([ev.accountId, ev.source, ev.eventId])}>
                            <td className="left table-number">{ev.eventDate}<div className="table-note">{ev.accountId}</div></td>
                            <td className="left"><span className={ledgerCategoryBadge(ev.category, ev.description)}>{ev.category}</span></td>
                            <td className="left desc-cell">
                              <span className="symbol-cell">{ev.symbol}</span> <span className="table-note">{ev.description}</span>
                              {ev.notes && <span className="badge">{ev.notes}</span>}
                            </td>
                            <td>{ev.quantity !== null ? formatQty(ev.quantity) : "--"}</td>
                            <td>{ev.price !== null ? formatMoney(ev.price) : "--"}</td>
                            <td className="muted">{formatSignedMoney(ev.commission)}</td>
                            <td className={pnlClassName(ev.realizedPnlOrCash)}>{formatSignedMoney(ev.realizedPnlOrCash)}</td>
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
