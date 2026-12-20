import { useState, useSyncExternalStore } from "react";
import type { MergedPositionRow, PortfolioSummary } from "../../shared/src/types";
import { readInput } from "../../server/src/engine/dilution";
import {
  simulateRebalancePlan,
  type RebalanceAction,
  type RebalanceHoldingInput,
  type RebalanceStepInput,
  type RebalanceStepMode,
} from "../../server/src/engine/rebalance";
import { formatDecimal, parseDecimal, ZERO, type ScaledDecimal } from "../../server/src/money";
import {
  fixed2,
  floor2Input,
  lev2,
  money2,
  parseOptional,
  pct2,
  qty2,
  readSignedInput,
  signedLev2,
  signedMoney2,
} from "./format";
import { RebalanceDiagram } from "./RebalanceDiagram";
import { rebalanceStore, type DraftRebalanceStep } from "./rebalanceStore";
import "./rebalance.css";

const ONE = parseDecimal("1");

function defaultPriceText(row: MergedPositionRow | undefined): string {
  if (!row) return "";
  const p = parseOptional(row.markPrice) ?? parseOptional(row.dilutedUnitCost) ?? parseOptional(row.bookUnitCost);
  return p && p > ZERO ? fixed2(p) : "";
}

function valueLabel(action: RebalanceAction, mode: RebalanceStepMode): string {
  if (mode === "shares") return action === "sell" ? "卖出股数" : "买入股数";
  if (mode === "amount") return action === "sell" ? "计划卖出金额 ($)" : "投入预算含佣 ($)";
  return "目标摊薄单价 ($)";
}

function valuePlaceholder(action: RebalanceAction, mode: RebalanceStepMode): string {
  if (mode === "shares") return "如 50";
  if (mode === "amount") return "如 10000";
  return action === "sell" ? "0 = 零成本" : "如 120.00";
}

function recoveryLabel(value: ScaledDecimal | null, emptyText: string): string {
  if (value === null) return emptyText;
  return value === ZERO ? "已回本" : `+${pct2(value)}`;
}

export function RebalancePanel({ portfolio }: { portfolio: PortfolioSummary | null }) {
  const storeState = useSyncExternalStore(rebalanceStore.subscribe, rebalanceStore.getSnapshot);
  const [showAllPositions, setShowAllPositions] = useState(false);

  const activePlan = storeState.plans.find((p) => p.id === storeState.activePlanId) ?? storeState.plans[0]!;
  const longRows = (portfolio?.openPositions ?? []).filter((r) => r.direction === "LONG");
  const rowByConid = new Map(longRows.map((r) => [r.underlyingConid, r]));
  const rowBySymbol = new Map(longRows.map((r) => [r.underlyingSymbol.toUpperCase(), r]));

  const holdings: RebalanceHoldingInput[] = longRows.map((row) => ({
    conid: row.underlyingConid,
    symbol: row.underlyingSymbol,
    quantity: parseDecimal(row.openQty),
    dilutedTotalCost: parseDecimal(row.dilutedTotalCost),
    markPrice: parseOptional(row.markPrice),
  }));

  const initialCashRaw = activePlan.initialCashText.trim();
  const initialCashParsed = initialCashRaw === "" ? ZERO : readInput(initialCashRaw);
  const initialCashInvalid = initialCashRaw !== "" && initialCashParsed === null;
  const parsedInitialCash = initialCashParsed ?? ZERO;
  const totalNav = parseOptional(portfolio?.totalNav);
  const nonLongMarketValue = (portfolio?.openPositions ?? [])
    .filter((r) => r.direction !== "LONG")
    .reduce((acc, r) => acc + parseDecimal(r.marketValue), ZERO);

  const stepInputs: RebalanceStepInput[] = activePlan.steps.map((s) => {
    const trimmedSym = s.symbol.trim().toUpperCase();
    return {
      id: s.id,
      action: s.action,
      isNewPosition: s.isNewPosition,
      conid: s.isNewPosition ? `new:${trimmedSym || s.id}` : s.conid,
      symbol: trimmedSym,
      mode: s.mode,
      value: s.mode === "targetCost" ? readSignedInput(s.valueText) : readInput(s.valueText),
      price: readInput(s.priceText),
      fee: s.feeText.trim() === "" ? ZERO : readInput(s.feeText),
      fractional: s.fractional,
      note: s.note,
    };
  });

  const planResult = simulateRebalancePlan({
    initialCash: parsedInitialCash,
    totalNav,
    otherMarketValue: nonLongMarketValue,
    holdings,
    steps: stepInputs,
  });

  function addSellStep() {
    const first = longRows[0];
    rebalanceStore.addStep({
      action: "sell",
      isNewPosition: false,
      conid: first?.underlyingConid ?? "",
      symbol: first?.underlyingSymbol ?? "",
      mode: "targetCost",
      valueText: "0",
      priceText: defaultPriceText(first),
      feeText: "0",
      fractional: false,
      note: "",
    });
  }

  function addBuyStep(isNewPosition: boolean) {
    const candidate = isNewPosition ? undefined : longRows[1] ?? longRows[0];
    rebalanceStore.addStep({
      action: "buy",
      isNewPosition,
      conid: candidate?.underlyingConid ?? "",
      symbol: candidate?.underlyingSymbol ?? "",
      mode: "amount",
      valueText: planResult.cash.endingCash > ZERO ? floor2Input(planResult.cash.endingCash) : "5000",
      priceText: defaultPriceText(candidate),
      feeText: "0",
      fractional: false,
      note: "",
    });
  }

  function handleSymbolSelect(step: DraftRebalanceStep, conid: string) {
    const row = rowByConid.get(conid);
    if (!row) return;
    rebalanceStore.updateStep(step.id, {
      isNewPosition: false,
      conid: row.underlyingConid,
      symbol: row.underlyingSymbol,
      priceText: defaultPriceText(row),
    });
  }

  function handleActionSwitch(step: DraftRebalanceStep, action: RebalanceAction) {
    if (action === "sell" && step.isNewPosition) {
      const first = longRows[0];
      rebalanceStore.updateStep(step.id, {
        action: "sell",
        isNewPosition: false,
        conid: first?.underlyingConid ?? "",
        symbol: first?.underlyingSymbol ?? "",
        priceText: defaultPriceText(first),
      });
      return;
    }
    rebalanceStore.updateStep(step.id, { action });
  }

  const visiblePositions = showAllPositions ? planResult.positions : planResult.positions.filter((p) => p.touched);
  const endingCashNeg = planResult.cash.endingCash < ZERO;
  const levClass =
    planResult.leverageDelta !== null && planResult.leverageDelta > ZERO
      ? "neg"
      : planResult.leverageDelta !== null && planResult.leverageDelta < ZERO
        ? "pos"
        : "";

  const kpis = [
    {
      label: "总仓位（前 → 后）",
      value: money2(planResult.totalAfterMarketValue),
      sub: `原 ${money2(planResult.totalBeforeMarketValue)}（${signedMoney2(planResult.marketValueDelta)}）`,
    },
    {
      label: "总杠杆率（前 → 后）",
      valueClass: levClass,
      value: planResult.beforeLeverage !== null ? `${lev2(planResult.beforeLeverage)} → ${lev2(planResult.afterLeverage)}` : "--",
      sub:
        planResult.beforeNavWeightPercent !== null
          ? `占净清算 ${pct2(planResult.beforeNavWeightPercent)} → ${pct2(planResult.afterNavWeightPercent)}（${signedLev2(planResult.leverageDelta)}）`
          : "请先同步 NAV 以计算杠杆率",
    },
    {
      label: "卖出净释放 / 买入投入",
      valueClass: "pos",
      value: money2(planResult.cash.totalReleased),
      sub: `买入 ${money2(planResult.cash.totalDeployed)} · 佣金 ${money2(planResult.cash.totalFees)}`,
    },
    {
      label: endingCashNeg ? "资金池净缺口" : "调仓后现金结余",
      valueClass: endingCashNeg ? "neg" : "pos",
      cardClass: endingCashNeg ? "kpi-card-warn" : "",
      value: signedMoney2(planResult.cash.endingCash),
      sub: endingCashNeg
        ? "需补充资金或增加卖出释放"
        : planResult.cash.utilizationPercent !== null
          ? `可用资金利用率 ${pct2(planResult.cash.utilizationPercent)}`
          : "尚未配置资金",
    },
    {
      label: "过程峰值资金缺口",
      valueClass: planResult.cash.peakDeficit > ZERO ? "neg" : "",
      cardClass: planResult.cash.peakDeficit > ZERO ? "kpi-card-warn" : "",
      value: planResult.cash.peakDeficit > ZERO ? `-${money2(planResult.cash.peakDeficit)}` : "$0.00",
      sub: planResult.cash.peakDeficit > ZERO ? "先买后卖存在临时垫资需求" : "全程现金流为正，无需垫资",
    },
    {
      label: "组合摊薄总成本变化",
      value: money2(planResult.totalAfterDilutedCost),
      sub: `调仓前 ${money2(planResult.totalBeforeDilutedCost)}（${signedMoney2(planResult.totalAfterDilutedCost - planResult.totalBeforeDilutedCost)}）`,
    },
  ];

  return (
    <div className="rebal-workspace">
      <section className="panel rebal-plan-bar">
        <div className="rebal-plan-left">
          <label className="rebal-inline-field">
            <span>当前方案</span>
            <select aria-label="选择调仓方案" value={activePlan.id} onChange={(e) => rebalanceStore.selectPlan(e.target.value)}>
              {storeState.plans.map((p) => (
                <option key={p.id} value={p.id}>{p.name}（{p.steps.length} 步）</option>
              ))}
            </select>
          </label>
          <label className="rebal-inline-field">
            <span>方案名称</span>
            <input
              type="text"
              value={activePlan.name}
              placeholder="输入调仓方案名称"
              onChange={(e) => rebalanceStore.renameActivePlan(e.target.value)}
            />
          </label>
          <label className={`rebal-inline-field ${initialCashInvalid ? "is-invalid" : ""}`}>
            <span>初始可用现金 / 追加资金 ($)</span>
            <input
              type="text"
              inputMode="decimal"
              aria-invalid={initialCashInvalid}
              value={activePlan.initialCashText}
              placeholder="0"
              onChange={(e) => rebalanceStore.setInitialCash(e.target.value)}
            />
            {initialCashInvalid && <small className="rebal-field-hint neg">请输入非负数字（不含逗号）</small>}
          </label>
        </div>
        <div className="rebal-plan-actions">
          <button type="button" className="btn" onClick={() => rebalanceStore.createPlan()}>新建方案</button>
          <button type="button" className="btn" onClick={() => rebalanceStore.duplicateActivePlan()}>复制方案</button>
          <button type="button" className="btn" disabled={activePlan.steps.length === 0} onClick={() => rebalanceStore.clearSteps()}>清空步骤</button>
          <button type="button" className="btn btn-danger-ghost" onClick={() => rebalanceStore.deleteActivePlan()}>删除方案</button>
        </div>
      </section>

      <section className="rebal-kpi-grid">
        {kpis.map((k) => (
          <div key={k.label} className={`kpi-card ${k.cardClass ?? ""}`}>
            <div className="kpi-label">{k.label}</div>
            <div className={`kpi-value ${k.valueClass ?? ""}`}>{k.value}</div>
            <div className="kpi-sub">{k.sub}</div>
          </div>
        ))}
      </section>

      <section className="panel rebal-steps-panel">
        <div className="rebal-section-head">
          <div>
            <h2>调仓步骤编排</h2>
            <p className="subtitle">
              按执行顺序添加卖出或买入步骤，每步均支持按「目标摊薄单价 / 金额 / 股数」推演，资金池实时联动
            </p>
          </div>
          <div className="rebal-add-actions">
            <button type="button" className="btn rebal-btn-sell" disabled={longRows.length === 0} onClick={addSellStep}>
              + 卖出释放资金
            </button>
            <button type="button" className="btn rebal-btn-buy" disabled={longRows.length === 0} onClick={() => addBuyStep(false)}>
              + 买入摊薄持仓
            </button>
            <button type="button" className="btn" onClick={() => addBuyStep(true)}>+ 新建仓买入</button>
          </div>
        </div>

        {activePlan.steps.length === 0 ? (
          <div className="rebal-empty-steps">
            <p>还没有调仓步骤。你可以先「卖出释放资金」（例如把某只盈利股卖到零成本），再把释放出的现金用于「买入摊薄持仓」或「新建仓买入」。</p>
            <div className="rebal-empty-btns">
              {longRows.length > 0 && (
                <>
                  <button type="button" className="btn rebal-btn-sell" onClick={addSellStep}>+ 从卖出释放开始</button>
                  <button type="button" className="btn rebal-btn-buy" onClick={() => addBuyStep(false)}>+ 从买入摊薄开始</button>
                </>
              )}
              <button type="button" className="btn" onClick={() => addBuyStep(true)}>+ 添加新建仓买入</button>
            </div>
          </div>
        ) : (
          <ol className="rebal-step-list">
            {activePlan.steps.map((step, idx) => {
              const res = planResult.steps[idx]!;
              const prevCashPool = idx === 0 ? parsedInitialCash : planResult.steps[idx - 1]!.cashPoolAfter;
              const isSell = step.action === "sell";
              const isStaleConid = !step.isNewPosition && Boolean(step.conid) && !rowByConid.has(step.conid);
              const existingSymbolMatch = step.isNewPosition ? rowBySymbol.get(step.symbol.trim().toUpperCase()) : undefined;
              const update = (patch: Partial<Omit<DraftRebalanceStep, "id">>) => rebalanceStore.updateStep(step.id, patch);

              return (
                <li key={step.id} className={`rebal-step-card ${isSell ? "is-sell" : "is-buy"} ${res.error ? "has-error" : ""}`}>
                  <div className="rebal-step-head">
                    <div className="rebal-step-title-group">
                      <span className="rebal-step-num">#{idx + 1}</span>
                      <div className="rebal-action-toggle" role="group" aria-label="买卖方向">
                        <button type="button" className={isSell ? "active sell" : ""} disabled={longRows.length === 0} onClick={() => handleActionSwitch(step, "sell")}>
                          卖出
                        </button>
                        <button type="button" className={!isSell ? "active buy" : ""} onClick={() => handleActionSwitch(step, "buy")}>
                          买入
                        </button>
                      </div>
                      {!isSell && (
                        <label className="rebal-check">
                          <input
                            type="checkbox"
                            checked={step.isNewPosition}
                            disabled={longRows.length === 0 && step.isNewPosition}
                            onChange={(e) => {
                              if (e.target.checked) {
                                update({ isNewPosition: true, conid: "", symbol: "", mode: step.mode === "targetCost" ? "amount" : step.mode });
                              } else if (longRows[0]) {
                                handleSymbolSelect(step, longRows[0].underlyingConid);
                              }
                            }}
                          />
                          <span>新建仓</span>
                        </label>
                      )}
                      {existingSymbolMatch && (
                        <span className="rebal-dup-warn">
                          当前已持有 {existingSymbolMatch.underlyingSymbol}，建议合并摊薄：
                          <button type="button" onClick={() => handleSymbolSelect(step, existingSymbolMatch.underlyingConid)}>
                            切换为已有持仓
                          </button>
                        </span>
                      )}
                    </div>
                    <div className="rebal-step-controls">
                      <button type="button" className="rebal-icon-btn" disabled={idx === 0} title="上移一步" onClick={() => rebalanceStore.moveStep(step.id, "up")}>↑</button>
                      <button type="button" className="rebal-icon-btn" disabled={idx === activePlan.steps.length - 1} title="下移一步" onClick={() => rebalanceStore.moveStep(step.id, "down")}>↓</button>
                      <button type="button" className="rebal-icon-btn danger" title="删除步骤" onClick={() => rebalanceStore.removeStep(step.id)}>×</button>
                    </div>
                  </div>

                  <div className="rebal-step-primary">
                    <label className="rebal-field">
                      <span>{step.isNewPosition ? "新标的代码" : "选择持仓标的"}</span>
                      {step.isNewPosition ? (
                        <input type="text" value={step.symbol} placeholder="如 QQQ / MSFT" onChange={(e) => update({ symbol: e.target.value.toUpperCase() })} />
                      ) : (
                        <select value={step.conid} onChange={(e) => handleSymbolSelect(step, e.target.value)}>
                          {isStaleConid && <option value={step.conid}>{step.symbol || step.conid}（已不在当前多头持仓）</option>}
                          {longRows.map((row) => (
                            <option key={row.underlyingConid} value={row.underlyingConid}>
                              {row.underlyingSymbol}（持 {qty2(parseDecimal(row.openQty))} 股 · 摊薄 {money2(parseOptional(row.dilutedUnitCost))}）
                            </option>
                          ))}
                        </select>
                      )}
                    </label>

                    <label className="rebal-field">
                      <span>计算方式</span>
                      <select value={step.mode} onChange={(e) => update({ mode: e.target.value as RebalanceStepMode })}>
                        {!step.isNewPosition && <option value="targetCost">按目标摊薄单价</option>}
                        <option value="amount">{isSell ? "按卖出金额" : "按投入预算"}</option>
                        <option value="shares">{isSell ? "按卖出股数" : "按买入股数"}</option>
                      </select>
                    </label>

                    <label className="rebal-field">
                      <span className="rebal-field-head">
                        <span>{valueLabel(step.action, step.mode)}</span>
                        {isSell ? (
                          <span className="rebal-quick-links">
                            <button type="button" onClick={() => update({ mode: "targetCost", valueText: "0" })}>零成本</button>
                            {res.beforeQty > ZERO && (
                              <button
                                type="button"
                                onClick={() =>
                                  update({
                                    mode: "shares",
                                    valueText: formatDecimal(res.beforeQty),
                                    fractional: res.beforeQty % ONE !== ZERO || step.fractional,
                                  })
                                }
                              >
                                清仓
                              </button>
                            )}
                          </span>
                        ) : (
                          prevCashPool > ZERO && (
                            <span className="rebal-quick-links">
                              <button type="button" onClick={() => update({ mode: "amount", valueText: floor2Input(prevCashPool) })}>
                                用尽资金池 ({money2(prevCashPool)})
                              </button>
                            </span>
                          )
                        )}
                      </span>
                      <input
                        type="text"
                        inputMode="decimal"
                        value={step.valueText}
                        placeholder={valuePlaceholder(step.action, step.mode)}
                        onChange={(e) => update({ valueText: e.target.value })}
                      />
                    </label>

                    <label className="rebal-field">
                      <span>计划成交价 ($)</span>
                      <input type="text" inputMode="decimal" value={step.priceText} placeholder="如 185.00" onChange={(e) => update({ priceText: e.target.value })} />
                    </label>
                  </div>

                  <div className="rebal-step-secondary">
                    <label className="rebal-inline-mini">
                      <span>预估佣金 ($)</span>
                      <input type="text" inputMode="decimal" value={step.feeText} placeholder="0" onChange={(e) => update({ feeText: e.target.value })} />
                    </label>
                    <label className="rebal-check">
                      <input type="checkbox" checked={step.fractional} onChange={(e) => update({ fractional: e.target.checked })} />
                      <span>允许碎股 (0.01)</span>
                    </label>
                    <label className="rebal-inline-mini rebal-inline-note">
                      <span>备注</span>
                      <input type="text" value={step.note} placeholder="可选，如：逢高减仓锁利" onChange={(e) => update({ note: e.target.value })} />
                    </label>
                  </div>

                  {res.error ? (
                    <div className="rebal-step-error" role="alert">{res.error}</div>
                  ) : (
                    <div className="rebal-step-metrics">
                      <div className="rebal-metric">
                        <span className="rebal-metric-label">股数变化</span>
                        <span className="rebal-metric-val">
                          {qty2(res.beforeQty)} → <strong>{qty2(res.afterQty)}</strong>
                          <em className={isSell ? "neg" : "pos"}>({isSell ? "" : "+"}{qty2(res.deltaShares)})</em>
                        </span>
                      </div>
                      <div className="rebal-metric">
                        <span className="rebal-metric-label">真实摊薄单价</span>
                        <span className="rebal-metric-val">
                          {money2(res.beforeUnitCost)} → <strong>{res.afterUnitCost !== null ? money2(res.afterUnitCost) : "已清仓"}</strong>
                        </span>
                      </div>
                      <div className="rebal-metric rebal-metric-right">
                        <span className="rebal-metric-label">本步现金流</span>
                        <span className={`rebal-metric-val ${res.cashFlow >= ZERO ? "pos" : "neg"}`}>
                          <strong>{signedMoney2(res.cashFlow)}</strong>
                        </span>
                      </div>
                      <div className="rebal-metric rebal-metric-right">
                        <span className="rebal-metric-label">步后资金池</span>
                        <span className={`rebal-metric-val ${res.cashPoolAfter >= ZERO ? "pos" : "neg"}`}>
                          <strong>{money2(res.cashPoolAfter)}</strong>
                        </span>
                      </div>
                    </div>
                  )}
                </li>
              );
            })}
          </ol>
        )}
      </section>

      <RebalanceDiagram planName={activePlan.name} result={planResult} />

      <section className="panel rebal-compare-panel">
        <div className="rebal-section-head">
          <div>
            <h2>调仓前后持仓对比</h2>
            <p className="subtitle">基于最新现价与计划成交价估算调仓后的股数、真实摊薄单价、总成本与占净清算比例</p>
          </div>
          <label className="rebal-check">
            <input type="checkbox" checked={showAllPositions} onChange={(e) => setShowAllPositions(e.target.checked)} />
            <span>显示未变动持仓（共 {planResult.positions.length} 个标的）</span>
          </label>
        </div>

        {visiblePositions.length === 0 ? (
          <div className="empty-state">暂无涉及调仓的标的，添加调仓步骤后这里将展示前后对比。</div>
        ) : (
          <div className="table-wrap" tabIndex={0} role="region" aria-label="调仓前后持仓对比表">
            <table className="rebal-compare-table">
              <thead>
                <tr>
                  <th scope="col" className="left sticky-col">标的</th>
                  <th scope="col">股数（调仓后 / 原）</th>
                  <th scope="col">真实摊薄单价</th>
                  <th scope="col">回本需涨幅</th>
                  <th scope="col">摊薄总成本</th>
                  <th scope="col">估算市值</th>
                  <th scope="col">占净清算</th>
                </tr>
              </thead>
              <tbody>
                {visiblePositions.map((row) => {
                  const qtyDeltaCls = row.deltaQty > ZERO ? "pos" : row.deltaQty < ZERO ? "neg" : "muted";
                  const unitDeltaCls =
                    row.unitCostDelta === null || row.unitCostDelta === ZERO ? "muted" : row.unitCostDelta < ZERO ? "pos" : "neg";
                  const recMainCls =
                    row.afterRecoveryPercent === null ? "muted" : row.afterRecoveryPercent === ZERO ? "pos" : "neg";
                  return (
                    <tr key={row.conid} className={row.touched ? "rebal-row-touched" : ""}>
                      <td className="symbol-cell left sticky-col">
                        {row.symbol}
                        {row.isNewPosition && <span className="badge badge-long">新建仓</span>}
                        {row.touched && !row.isNewPosition && row.afterQty === ZERO && <span className="badge badge-short">清仓</span>}
                      </td>
                      <td>
                        <div className="rebal-cell-stack">
                          <span className="rebal-cell-main">{qty2(row.afterQty)} 股</span>
                          <span className="rebal-cell-sub">
                            原 {qty2(row.beforeQty)}
                            {row.deltaQty !== ZERO && (
                              <span className={`rebal-cell-delta ${qtyDeltaCls}`}>
                                ({row.deltaQty > ZERO ? "+" : ""}{qty2(row.deltaQty)})
                              </span>
                            )}
                          </span>
                        </div>
                      </td>
                      <td>
                        <div className="rebal-cell-stack">
                          <span className="rebal-cell-main">{row.afterUnitCost !== null ? money2(row.afterUnitCost) : "已清仓"}</span>
                          <span className="rebal-cell-sub">
                            {row.isNewPosition ? "新建仓" : `原 ${money2(row.beforeUnitCost)}`}
                            {row.unitCostDelta !== null && row.unitCostDelta !== ZERO && (
                              <span className={`rebal-cell-delta ${unitDeltaCls}`}>({signedMoney2(row.unitCostDelta)})</span>
                            )}
                          </span>
                        </div>
                      </td>
                      <td>
                        {row.beforeRecoveryPercent === null && row.afterRecoveryPercent === null ? (
                          <span className="muted">--</span>
                        ) : (
                          <div className="rebal-cell-stack">
                            <span className={`rebal-cell-main ${recMainCls}`}>{recoveryLabel(row.afterRecoveryPercent, "已清仓")}</span>
                            <span className="rebal-cell-sub">原 {recoveryLabel(row.beforeRecoveryPercent, "新仓")}</span>
                          </div>
                        )}
                      </td>
                      <td>
                        <div className="rebal-cell-stack">
                          <span className="rebal-cell-main">{money2(row.afterCost)}</span>
                          <span className="rebal-cell-sub">原 {money2(row.beforeCost)}</span>
                        </div>
                      </td>
                      <td>
                        <div className="rebal-cell-stack">
                          <span className="rebal-cell-main">{money2(row.afterMarketValue)}</span>
                          <span className="rebal-cell-sub">原 {money2(row.beforeMarketValue)}</span>
                        </div>
                      </td>
                      <td>
                        {row.beforeNavWeightPercent === null ? (
                          <span className="muted">--</span>
                        ) : (
                          <div className="rebal-cell-stack">
                            <span className="rebal-cell-main">{pct2(row.afterNavWeightPercent)}</span>
                            <span className="rebal-cell-sub">原 {pct2(row.beforeNavWeightPercent)}</span>
                          </div>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
