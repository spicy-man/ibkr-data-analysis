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
import { RebalanceDiagram } from "./RebalanceDiagram";
import { rebalanceStore, type DraftRebalanceStep } from "./rebalanceStore";
import "./rebalance.css";

function parseOptional(raw: string | null | undefined): ScaledDecimal | null {
  const trimmed = raw?.trim();
  return trimmed ? parseDecimal(trimmed) : null;
}

function readSignedInput(text: string): ScaledDecimal | null {
  const raw = text.trim();
  if (!raw) return null;
  if (raw.startsWith("-")) {
    const rest = readInput(raw.slice(1));
    return rest === null ? null : -rest;
  }
  return readInput(raw);
}

function money2(value: ScaledDecimal | null): string {
  if (value === null) return "--";
  const abs = value < ZERO ? -value : value;
  const cents = (abs + 500000n) / 1000000n;
  return (
    (value < ZERO && cents > ZERO ? "-$" : "$") +
    (cents / 100n).toLocaleString("en-US") +
    "." +
    String(cents % 100n).padStart(2, "0")
  );
}

function signedMoney2(value: ScaledDecimal | null): string {
  if (value === null) return "--";
  if (value > ZERO) return `+${money2(value)}`;
  return money2(value);
}

function qty2(value: ScaledDecimal | null): string {
  if (value === null) return "--";
  const abs = value < ZERO ? -value : value;
  const rounded = (abs + 500000n) / 1000000n;
  const signed = (value < ZERO && rounded > ZERO ? -rounded : rounded) * 1000000n;
  return formatDecimal(signed, 2);
}

function fixed2Input(value: ScaledDecimal | null): string {
  if (value === null) return "";
  const abs = value < ZERO ? -value : value;
  const cents = (abs + 500000n) / 1000000n;
  return (
    (value < ZERO && cents > ZERO ? "-" : "") +
    (cents / 100n).toString() +
    "." +
    String(cents % 100n).padStart(2, "0")
  );
}

/** Floor positive value to 2 decimal places so "用尽资金池" never rounds up into a -$0.01 deficit. */
function floor2Input(value: ScaledDecimal): string {
  if (value <= ZERO) return "0";
  const cents = value / 1000000n;
  return `${(cents / 100n).toString()}.${String(cents % 100n).padStart(2, "0")}`;
}

function pct2(value: ScaledDecimal | null): string {
  if (value === null) return "--";
  const abs = value < ZERO ? -value : value;
  const rounded = (abs + 500000n) / 1000000n;
  return (value < ZERO && rounded > ZERO ? "-" : "") + formatDecimal(rounded * 1000000n, 2) + "%";
}

function lev2(value: ScaledDecimal | null): string {
  if (value === null) return "--";
  return `${fixed2Input(value)}x`;
}

function signedLev2(value: ScaledDecimal | null): string {
  if (value === null) return "--";
  return `${value > ZERO ? "+" : ""}${fixed2Input(value)}x`;
}

function defaultPriceText(row: MergedPositionRow | undefined): string {
  if (!row) return "";
  const p =
    parseOptional(row.markPrice) ?? parseOptional(row.dilutedUnitCost) ?? parseOptional(row.bookUnitCost);
  return p && p > ZERO ? fixed2Input(p) : "";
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

export function RebalancePanel({ portfolio }: { portfolio: PortfolioSummary | null }) {
  const storeState = useSyncExternalStore(rebalanceStore.subscribe, rebalanceStore.getSnapshot);
  const [showAllPositions, setShowAllPositions] = useState(false);

  const activePlan =
    storeState.plans.find((p) => p.id === storeState.activePlanId) ?? storeState.plans[0]!;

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
    const parsedPrice = readInput(s.priceText);
    const parsedFee = s.feeText.trim() === "" ? ZERO : readInput(s.feeText);
    const parsedValue =
      s.mode === "targetCost" ? readSignedInput(s.valueText) : readInput(s.valueText);
    const trimmedSym = s.symbol.trim().toUpperCase();
    const conid = s.isNewPosition ? `new:${trimmedSym || s.id}` : s.conid;
    return {
      id: s.id,
      action: s.action,
      isNewPosition: s.isNewPosition,
      conid,
      symbol: trimmedSym,
      mode: s.mode,
      value: parsedValue,
      price: parsedPrice,
      fee: parsedFee,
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
    const defaultBudget =
      planResult.cash.endingCash > ZERO ? floor2Input(planResult.cash.endingCash) : "5000";
    if (isNewPosition) {
      rebalanceStore.addStep({
        action: "buy",
        isNewPosition: true,
        conid: "",
        symbol: "",
        mode: "amount",
        valueText: defaultBudget,
        priceText: "",
        feeText: "0",
        fractional: false,
        note: "",
      });
      return;
    }
    const candidate = longRows[1] ?? longRows[0];
    rebalanceStore.addStep({
      action: "buy",
      isNewPosition: false,
      conid: candidate?.underlyingConid ?? "",
      symbol: candidate?.underlyingSymbol ?? "",
      mode: "amount",
      valueText: defaultBudget,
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

  const visiblePositions = showAllPositions
    ? planResult.positions
    : planResult.positions.filter((p) => p.touched);

  const endingCashNeg = planResult.cash.endingCash < ZERO;

  return (
    <div className="rebal-workspace">
      {/* Plan Bar */}
      <section className="panel rebal-plan-bar">
        <div className="rebal-plan-left">
          <label className="rebal-inline-field">
            <span>当前方案</span>
            <select
              aria-label="选择调仓方案"
              value={activePlan.id}
              onChange={(e) => rebalanceStore.selectPlan(e.target.value)}
            >
              {storeState.plans.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}（{p.steps.length} 步）
                </option>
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
            {initialCashInvalid && (
              <small className="rebal-field-hint neg">请输入非负数字（不含逗号）</small>
            )}
          </label>
        </div>
        <div className="rebal-plan-actions">
          <button type="button" className="btn" onClick={() => rebalanceStore.createPlan()}>
            新建方案
          </button>
          <button type="button" className="btn" onClick={() => rebalanceStore.duplicateActivePlan()}>
            复制方案
          </button>
          <button
            type="button"
            className="btn"
            disabled={activePlan.steps.length === 0}
            onClick={() => rebalanceStore.clearSteps()}
          >
            清空步骤
          </button>
          <button
            type="button"
            className="btn btn-danger-ghost"
            onClick={() => rebalanceStore.deleteActivePlan()}
          >
            删除方案
          </button>
        </div>
      </section>

      {/* Cash Pool KPI Strip */}
      <section className="rebal-kpi-grid">
        <div className="kpi-card">
          <div className="kpi-label">总仓位（前 → 后）</div>
          <div className="kpi-value">{money2(planResult.totalAfterMarketValue)}</div>
          <div className="kpi-sub">
            原 {money2(planResult.totalBeforeMarketValue)}（
            {signedMoney2(planResult.marketValueDelta)}）
          </div>
        </div>
        <div className="kpi-card">
          <div className="kpi-label">总杠杆率（前 → 后）</div>
          <div
            className={`kpi-value ${
              planResult.leverageDelta !== null && planResult.leverageDelta > ZERO
                ? "neg"
                : planResult.leverageDelta !== null && planResult.leverageDelta < ZERO
                  ? "pos"
                  : ""
            }`}
          >
            {planResult.beforeLeverage !== null
              ? `${lev2(planResult.beforeLeverage)} → ${lev2(planResult.afterLeverage)}`
              : "--"}
          </div>
          <div className="kpi-sub">
            {planResult.beforeNavWeightPercent !== null
              ? `占净清算 ${pct2(planResult.beforeNavWeightPercent)} → ${pct2(planResult.afterNavWeightPercent)}（${signedLev2(planResult.leverageDelta)}）`
              : "请先同步 NAV 以计算杠杆率"}
          </div>
        </div>
        <div className="kpi-card">
          <div className="kpi-label">卖出净释放 / 买入投入</div>
          <div className="kpi-value pos">{money2(planResult.cash.totalReleased)}</div>
          <div className="kpi-sub">
            买入 {money2(planResult.cash.totalDeployed)} · 佣金 {money2(planResult.cash.totalFees)}
          </div>
        </div>
        <div className="kpi-card">
          <div className="kpi-label">{endingCashNeg ? "资金池净缺口" : "调仓后现金结余"}</div>
          <div className={`kpi-value ${endingCashNeg ? "neg" : "pos"}`}>
            {signedMoney2(planResult.cash.endingCash)}
          </div>
          <div className="kpi-sub">
            {endingCashNeg
              ? "需补充资金或增加卖出释放"
              : planResult.cash.utilizationPercent !== null
                ? `可用资金利用率 ${pct2(planResult.cash.utilizationPercent)}`
                : "尚未配置资金"}
          </div>
        </div>
        <div className="kpi-card">
          <div className="kpi-label">过程峰值资金缺口</div>
          <div className={`kpi-value ${planResult.cash.peakDeficit > ZERO ? "neg" : ""}`}>
            {planResult.cash.peakDeficit > ZERO ? `-${money2(planResult.cash.peakDeficit)}` : "$0.00"}
          </div>
          <div className="kpi-sub">
            {planResult.cash.peakDeficit > ZERO ? "先买后卖存在临时垫资需求" : "全程现金流为正，无需垫资"}
          </div>
        </div>
        <div className="kpi-card">
          <div className="kpi-label">组合摊薄总成本变化</div>
          <div className="kpi-value">{money2(planResult.totalAfterDilutedCost)}</div>
          <div className="kpi-sub">
            调仓前 {money2(planResult.totalBeforeDilutedCost)}（
            {signedMoney2(planResult.totalAfterDilutedCost - planResult.totalBeforeDilutedCost)}）
          </div>
        </div>
      </section>

      {/* Step Builder */}
      <section className="panel rebal-steps-panel">
        <div className="rebal-section-head">
          <div>
            <h2>调仓步骤编排</h2>
            <p className="subtitle">
              按执行顺序添加卖出或买入步骤，每步均支持按「目标摊薄单价 / 金额 / 股数」推演，资金池实时联动
            </p>
          </div>
          <div className="rebal-add-actions">
            <button
              type="button"
              className="btn rebal-btn-sell"
              disabled={longRows.length === 0}
              onClick={addSellStep}
            >
              + 卖出释放资金
            </button>
            <button
              type="button"
              className="btn rebal-btn-buy"
              disabled={longRows.length === 0}
              onClick={() => addBuyStep(false)}
            >
              + 买入摊薄持仓
            </button>
            <button type="button" className="btn" onClick={() => addBuyStep(true)}>
              + 新建仓买入
            </button>
          </div>
        </div>

        {activePlan.steps.length === 0 ? (
          <div className="rebal-empty-steps">
            <p>还没有调仓步骤。你可以先「卖出释放资金」（例如把某只盈利股卖到零成本），再把释放出的现金用于「买入摊薄持仓」或「新建仓买入」。</p>
            <div className="rebal-empty-btns">
              {longRows.length > 0 && (
                <>
                  <button type="button" className="btn rebal-btn-sell" onClick={addSellStep}>
                    + 从卖出释放开始
                  </button>
                  <button type="button" className="btn rebal-btn-buy" onClick={() => addBuyStep(false)}>
                    + 从买入摊薄开始
                  </button>
                </>
              )}
              <button type="button" className="btn" onClick={() => addBuyStep(true)}>
                + 添加新建仓买入
              </button>
            </div>
          </div>
        ) : (
          <ol className="rebal-step-list">
            {activePlan.steps.map((step, idx) => {
              const res = planResult.steps[idx]!;
              const prevCashPool =
                idx === 0 ? parsedInitialCash : planResult.steps[idx - 1]!.cashPoolAfter;
              const isSell = step.action === "sell";
              const isStaleConid =
                !step.isNewPosition && Boolean(step.conid) && !rowByConid.has(step.conid);
              const existingSymbolMatch = step.isNewPosition
                ? rowBySymbol.get(step.symbol.trim().toUpperCase())
                : undefined;

              return (
                <li
                  key={step.id}
                  className={`rebal-step-card ${isSell ? "is-sell" : "is-buy"} ${res.error ? "has-error" : ""}`}
                >
                  <div className="rebal-step-head">
                    <div className="rebal-step-title-group">
                      <span className="rebal-step-num">#{idx + 1}</span>
                      <div className="rebal-action-toggle" role="group" aria-label="买卖方向">
                        <button
                          type="button"
                          className={isSell ? "active sell" : ""}
                          disabled={longRows.length === 0}
                          onClick={() => handleActionSwitch(step, "sell")}
                        >
                          卖出
                        </button>
                        <button
                          type="button"
                          className={!isSell ? "active buy" : ""}
                          onClick={() => handleActionSwitch(step, "buy")}
                        >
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
                              const nextNew = e.target.checked;
                              if (nextNew) {
                                rebalanceStore.updateStep(step.id, {
                                  isNewPosition: true,
                                  conid: "",
                                  symbol: "",
                                  mode: step.mode === "targetCost" ? "amount" : step.mode,
                                });
                              } else {
                                const first = longRows[0];
                                if (!first) return;
                                rebalanceStore.updateStep(step.id, {
                                  isNewPosition: false,
                                  conid: first.underlyingConid,
                                  symbol: first.underlyingSymbol,
                                  priceText: defaultPriceText(first),
                                });
                              }
                            }}
                          />
                          <span>新建仓</span>
                        </label>
                      )}
                      {existingSymbolMatch && (
                        <span className="rebal-dup-warn">
                          当前已持有 {existingSymbolMatch.underlyingSymbol}，建议合并摊薄：
                          <button
                            type="button"
                            onClick={() => handleSymbolSelect(step, existingSymbolMatch.underlyingConid)}
                          >
                            切换为已有持仓
                          </button>
                        </span>
                      )}
                    </div>
                    <div className="rebal-step-controls">
                      <button
                        type="button"
                        className="rebal-icon-btn"
                        disabled={idx === 0}
                        title="上移一步"
                        onClick={() => rebalanceStore.moveStep(step.id, "up")}
                      >
                        ↑
                      </button>
                      <button
                        type="button"
                        className="rebal-icon-btn"
                        disabled={idx === activePlan.steps.length - 1}
                        title="下移一步"
                        onClick={() => rebalanceStore.moveStep(step.id, "down")}
                      >
                        ↓
                      </button>
                      <button
                        type="button"
                        className="rebal-icon-btn danger"
                        title="删除步骤"
                        onClick={() => rebalanceStore.removeStep(step.id)}
                      >
                        ×
                      </button>
                    </div>
                  </div>

                  <div className="rebal-step-fields">
                    <label className="rebal-field">
                      <span>{step.isNewPosition ? "新标的代码" : "选择持仓标的"}</span>
                      {step.isNewPosition ? (
                        <input
                          type="text"
                          value={step.symbol}
                          placeholder="如 QQQ / MSFT"
                          onChange={(e) =>
                            rebalanceStore.updateStep(step.id, {
                              symbol: e.target.value.toUpperCase(),
                            })
                          }
                        />
                      ) : (
                        <select
                          value={step.conid}
                          onChange={(e) => handleSymbolSelect(step, e.target.value)}
                        >
                          {isStaleConid && (
                            <option value={step.conid}>
                              {step.symbol || step.conid}（已不在当前多头持仓）
                            </option>
                          )}
                          {longRows.map((row) => (
                            <option key={row.underlyingConid} value={row.underlyingConid}>
                              {row.underlyingSymbol}（持 {qty2(parseDecimal(row.openQty))} 股 · 摊薄{" "}
                              {money2(parseOptional(row.dilutedUnitCost))}）
                            </option>
                          ))}
                        </select>
                      )}
                    </label>

                    <label className="rebal-field">
                      <span>计算方式</span>
                      <select
                        value={step.mode}
                        onChange={(e) =>
                          rebalanceStore.updateStep(step.id, {
                            mode: e.target.value as RebalanceStepMode,
                          })
                        }
                      >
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
                            <button
                              type="button"
                              onClick={() =>
                                rebalanceStore.updateStep(step.id, {
                                  mode: "targetCost",
                                  valueText: "0",
                                })
                              }
                            >
                              零成本
                            </button>
                            {res.beforeQty > ZERO && (
                              <button
                                type="button"
                                onClick={() =>
                                  rebalanceStore.updateStep(step.id, {
                                    mode: "shares",
                                    valueText: formatDecimal(res.beforeQty),
                                    fractional:
                                      res.beforeQty % parseDecimal("1") !== ZERO || step.fractional,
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
                              <button
                                type="button"
                                onClick={() =>
                                  rebalanceStore.updateStep(step.id, {
                                    mode: "amount",
                                    valueText: floor2Input(prevCashPool),
                                  })
                                }
                              >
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
                        onChange={(e) =>
                          rebalanceStore.updateStep(step.id, { valueText: e.target.value })
                        }
                      />
                    </label>

                    <label className="rebal-field">
                      <span>计划成交价 ($)</span>
                      <input
                        type="text"
                        inputMode="decimal"
                        value={step.priceText}
                        placeholder="如 185.00"
                        onChange={(e) =>
                          rebalanceStore.updateStep(step.id, { priceText: e.target.value })
                        }
                      />
                    </label>

                    <label className="rebal-field rebal-field-sm">
                      <span>预估佣金 ($)</span>
                      <input
                        type="text"
                        inputMode="decimal"
                        value={step.feeText}
                        placeholder="0"
                        onChange={(e) =>
                          rebalanceStore.updateStep(step.id, { feeText: e.target.value })
                        }
                      />
                    </label>

                    <label className="rebal-field rebal-field-note">
                      <span>备注（可选）</span>
                      <input
                        type="text"
                        value={step.note}
                        placeholder="如：逢高减仓锁利"
                        onChange={(e) => rebalanceStore.updateStep(step.id, { note: e.target.value })}
                      />
                    </label>

                    <label className="rebal-check rebal-frac-check">
                      <input
                        type="checkbox"
                        checked={step.fractional}
                        onChange={(e) =>
                          rebalanceStore.updateStep(step.id, { fractional: e.target.checked })
                        }
                      />
                      <span>碎股 (0.01)</span>
                    </label>
                  </div>

                  {/* Step Output Bar */}
                  {res.error ? (
                    <div className="rebal-step-error" role="alert">
                      {res.error}
                    </div>
                  ) : (
                    <div className="rebal-step-output">
                      <span>
                        股数：<strong>{qty2(res.beforeQty)}</strong> →{" "}
                        <strong>{qty2(res.afterQty)}</strong>（
                        <em className={isSell ? "neg" : "pos"}>
                          {isSell ? "" : "+"}
                          {qty2(res.deltaShares)}
                        </em>
                        ）
                      </span>
                      <span>
                        真实摊薄单价：<strong>{money2(res.beforeUnitCost)}</strong> →{" "}
                        <strong>
                          {res.afterUnitCost !== null ? money2(res.afterUnitCost) : "已清仓"}
                        </strong>
                      </span>
                      <span>
                        现金流：
                        <strong className={res.cashFlow >= ZERO ? "pos" : "neg"}>
                          {signedMoney2(res.cashFlow)}
                        </strong>
                      </span>
                      <span>
                        步后资金池：
                        <strong className={res.cashPoolAfter >= ZERO ? "pos" : "neg"}>
                          {money2(res.cashPoolAfter)}
                        </strong>
                      </span>
                    </div>
                  )}
                </li>
              );
            })}
          </ol>
        )}
      </section>

      {/* Rebalance Plan Visual Diagram */}
      <RebalanceDiagram planName={activePlan.name} result={planResult} />

      {/* Before vs After Position Comparison Table */}
      <section className="panel rebal-compare-panel">
        <div className="rebal-section-head">
          <div>
            <h2>调仓前后持仓对比</h2>
            <p className="subtitle">
              基于最新现价与计划成交价估算调仓后的股数、真实摊薄单价、总成本与占净清算比例
            </p>
          </div>
          <label className="rebal-check">
            <input
              type="checkbox"
              checked={showAllPositions}
              onChange={(e) => setShowAllPositions(e.target.checked)}
            />
            <span>显示未变动持仓（共 {planResult.positions.length} 个标的）</span>
          </label>
        </div>

        {visiblePositions.length === 0 ? (
          <div className="empty-state">暂无涉及调仓的标的，添加调仓步骤后这里将展示前后对比。</div>
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>标的</th>
                  <th>股数（前 → 后）</th>
                  <th>股数变动</th>
                  <th>真实摊薄单价（前 → 后）</th>
                  <th>单价变化</th>
                  <th>回本需涨幅（前 → 后）</th>
                  <th>摊薄总成本（前 → 后）</th>
                  <th>估算市值（前 → 后）</th>
                  <th>占净清算（前 → 后）</th>
                </tr>
              </thead>
              <tbody>
                {visiblePositions.map((row) => (
                  <tr key={row.conid} className={row.touched ? "rebal-row-touched" : ""}>
                    <td className="symbol-cell">
                      {row.symbol}
                      {row.isNewPosition && <span className="badge badge-long">新建仓</span>}
                      {row.touched && !row.isNewPosition && row.afterQty === ZERO && (
                        <span className="badge badge-short">清仓</span>
                      )}
                    </td>
                    <td>
                      {qty2(row.beforeQty)} → <strong>{qty2(row.afterQty)}</strong>
                    </td>
                    <td className={row.deltaQty > ZERO ? "pos" : row.deltaQty < ZERO ? "neg" : "muted"}>
                      {row.deltaQty === ZERO
                        ? "--"
                        : `${row.deltaQty > ZERO ? "+" : ""}${qty2(row.deltaQty)}`}
                    </td>
                    <td>
                      {money2(row.beforeUnitCost)} →{" "}
                      <strong>
                        {row.afterUnitCost !== null ? money2(row.afterUnitCost) : "已清仓"}
                      </strong>
                    </td>
                    <td
                      className={
                        row.unitCostDelta === null || row.unitCostDelta === ZERO
                          ? "muted"
                          : row.unitCostDelta < ZERO
                            ? "pos"
                            : "neg"
                      }
                    >
                      {row.unitCostDelta !== null ? signedMoney2(row.unitCostDelta) : "--"}
                    </td>
                    <td
                      className={
                        row.afterRecoveryPercent === null
                          ? "muted"
                          : row.afterRecoveryPercent === ZERO
                            ? "pos"
                            : "neg"
                      }
                    >
                      {row.beforeRecoveryPercent === null && row.afterRecoveryPercent === null
                        ? "--"
                        : `${
                            row.beforeRecoveryPercent === null
                              ? "新仓"
                              : row.beforeRecoveryPercent === ZERO
                                ? "已回本"
                                : `+${pct2(row.beforeRecoveryPercent)}`
                          } → ${
                            row.afterRecoveryPercent === null
                              ? "已清仓"
                              : row.afterRecoveryPercent === ZERO
                                ? "已回本"
                                : `+${pct2(row.afterRecoveryPercent)}`
                          }`}
                    </td>
                    <td>
                      {money2(row.beforeCost)} → <strong>{money2(row.afterCost)}</strong>
                    </td>
                    <td>
                      {money2(row.beforeMarketValue)} →{" "}
                      <strong>{money2(row.afterMarketValue)}</strong>
                    </td>
                    <td className={row.beforeNavWeightPercent === null ? "muted" : ""}>
                      {row.beforeNavWeightPercent !== null
                        ? `${pct2(row.beforeNavWeightPercent)} → ${pct2(row.afterNavWeightPercent)}`
                        : "--"}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
