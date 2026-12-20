import { useRef, useState, type KeyboardEvent } from "react";
import type { MergedPositionRow } from "../../shared/src/types";
import { planBatches } from "../../server/src/engine/batches";
import { costCurve, priceMatrix, readInput, simulate, type Mode, type Scenario } from "../../server/src/engine/dilution";
import { computeTargetCost, targetCostPriceMatrix, type ZeroCostUnit } from "../../server/src/engine/zeroCost";
import { divDecimal, formatDecimal, parseDecimal } from "../../server/src/money";
import type { SimMode } from "./store";
import "./dilution.css";

const labels = { target: "目标摊薄价", budget: "投入预算", shares: "买入股数" };
const ONE = parseDecimal("1");

function money(value: bigint) {
  const abs = value < 0n ? -value : value;
  const cents = (abs + 500000n) / 1000000n;
  return (value < 0n && cents > 0n ? "−$" : "$") + (cents / 100n).toLocaleString("en-US") +
    "." + String(cents % 100n).padStart(2, "0");
}

function percent(value: bigint) {
  const rounded = ((value < 0n ? -value : value) + 500000n) / 1000000n;
  return (value < 0n && rounded ? "−" : "") + formatDecimal(rounded * 1000000n, 2) + "%";
}

function num2(value: bigint) {
  const abs = value < 0n ? -value : value;
  const rounded = (abs + 500000n) / 1000000n;
  const signed = (value < 0n && rounded > 0n ? -rounded : rounded) * 1000000n;
  return formatDecimal(signed, 2);
}

function fixed2(value: bigint) {
  const abs = value < 0n ? -value : value;
  const cents = (abs + 500000n) / 1000000n;
  return (value < 0n && cents > 0n ? "-" : "") + (cents / 100n).toString() +
    "." + String(cents % 100n).padStart(2, "0");
}

function parseOptional(raw: string | null | undefined): bigint | null {
  const trimmed = raw?.trim();
  return trimmed ? parseDecimal(trimmed) : null;
}

function readSignedInput(text: string): bigint | null {
  const raw = text.trim();
  if (!raw) return null;
  if (raw.startsWith("-")) {
    const rest = readInput(raw.slice(1));
    return rest === null ? null : -rest;
  }
  return readInput(raw);
}

function Curve({ scenario, added }: { scenario: Scenario; added: bigint }) {
  const points = costCurve(scenario, added);
  const last = points[points.length - 1]!;
  const low = points.reduce((min, p) => p.unit < min ? p.unit : min, last.unit);
  const high = points.reduce((max, p) => p.unit > max ? p.unit : max, last.unit);
  const coords = points.map(p => ({
    x: 10 + Number(p.spend * 58000n / (last.spend || ONE)) / 100,
    y: high === low ? 48 : 10 + Number((high - p.unit) * 7600n / (high - low)) / 100,
    ...p,
  }));
  const current = coords.find(p => p.added === added)!;
  const linePath = coords.map((p, i) => `${i === 0 ? "M" : "L"}${p.x} ${p.y}`).join(" ");
  const areaPath = `${linePath} L${coords[coords.length - 1]!.x} 86 L${coords[0]!.x} 86 Z`;
  return (
    <section className="bento-card">
      <div className="bento-card-head">
        <h3>摊薄效率曲线</h3>
        <small>固定买入价 · 横轴为含佣投入</small>
      </div>
      <div className="sim-chart">
        <div><span>{money(high)}</span><span>{money(low)}</span></div>
        <svg viewBox="0 0 600 94" role="img" aria-label="投入金额与真实摊薄单价的关系">
          <defs>
            <linearGradient id="sim-curve-grad" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor="var(--accent)" stopOpacity="0.18" />
              <stop offset="100%" stopColor="var(--accent)" stopOpacity="0" />
            </linearGradient>
          </defs>
          <path d="M10 10H590 M10 48H590 M10 86H590" stroke="#e2e8f0" strokeDasharray="3 3" />
          <path d={areaPath} fill="url(#sim-curve-grad)" />
          <path d={linePath} fill="none" stroke="var(--accent)" strokeWidth="2.4" strokeLinecap="round" />
          <path d={`M${current.x} ${current.y}V86`} stroke="var(--accent)" strokeDasharray="3 3" />
          {coords.map(p => (
            <circle key={String(p.added)} cx={p.x} cy={p.y} r={p === current ? 5 : 3}
              fill={p === current ? "var(--accent)" : "transparent"}>
              <title>{money(p.spend)} · {num2(p.added)} 股 · 单价 {money(p.unit)}</title>
            </circle>
          ))}
        </svg>
        <footer><span>$0</span><b>● 本次 {money(current.spend)}</b><span>{money(last.spend)}</span></footer>
      </div>
    </section>
  );
}

function StepChart({ units }: { units: bigint[] }) {
  const high = units.reduce((a, b) => a > b ? a : b);
  const low = units.reduce((a, b) => a < b ? a : b);
  const points = units.map((u, i) => ({
    x: 12 + i * 576 / Math.max(1, units.length - 1),
    y: high === low ? 48 : 10 + Number((high - u) * 7600n / (high - low)) / 100,
  }));
  return (
    <div className="sim-chart">
      <div><span>{money(high)}</span><span>{money(low)}</span></div>
      <svg viewBox="0 0 600 94" role="img" aria-label="各批成交后真实摊薄单价">
        <path d="M12 10H588 M12 48H588 M12 86H588" stroke="#e2e8f0" strokeDasharray="3 3" />
        <path d={points.map((p, i) => i ? `H${p.x}V${p.y}` : `M${p.x} ${p.y}`).join(" ")}
          fill="none" stroke="var(--accent)" strokeWidth="2.4" />
        {points.map((p, i) => (
          <circle key={i} cx={p.x} cy={p.y} r="4.5" fill="var(--accent)">
            <title>{i ? `第 ${i} 批` : "当前"} · {money(units[i]!)}</title>
          </circle>
        ))}
      </svg>
      <footer>{units.map((_, i) => <span key={i}>{i || "当前"}</span>)}</footer>
    </div>
  );
}

function TargetCostPanel({ row }: { row: MergedPositionRow }) {
  const mark = parseOptional(row.markPrice) ?? 0n;
  const quantity = parseDecimal(row.openQty);
  const dilutedCost = parseDecimal(row.dilutedTotalCost);
  const unitCost = parseOptional(row.dilutedUnitCost) ?? (quantity > 0n ? divDecimal(dilutedCost, quantity) : 0n);
  const [targetCostText, setTargetCostText] = useState("0");
  const [price, setPrice] = useState(mark > 0n ? fixed2(mark) : "");
  const [unit, setUnit] = useState<ZeroCostUnit>("centi");
  const p = readInput(price);
  const t = readSignedInput(targetCostText);
  const validPrice = p !== null && p > 0n ? p : null;
  const result = validPrice !== null && t !== null
    ? computeTargetCost({ quantity, dilutedTotalCost: dilutedCost, price: validPrice, targetUnitCost: t, unit })
    : null;
  const matrix = validPrice !== null && t !== null
    ? targetCostPriceMatrix({ quantity, dilutedTotalCost: dilutedCost, price: validPrice, targetUnitCost: t, unit })
    : [];

  const actionSummary = (res: NonNullable<typeof result>) => {
    if (res.status === "sell" && res.deltaShares !== null) return `减仓 ${num2(-res.deltaShares)} 股`;
    if (res.status === "buy" && res.deltaShares !== null) return `加仓 ${num2(res.deltaShares)} 股`;
    return "无需调整";
  };

  return (
    <div className="sim-split">
      <div className="sim-controls">
        <div className="bento-card">
          <div className="bento-card-head">
            <h3>目标成本参数</h3>
            <span className="bento-tag">{unit === "centi" ? "0.01 股" : "整股"}</span>
          </div>
          <div className="sim-fields">
            <label>目标摊薄单价
              <input inputMode="decimal" value={targetCostText} placeholder="如 0 或 100"
                onChange={e => setTargetCostText(e.target.value)} />
            </label>
            <label>最新市场价 P
              <input inputMode="decimal" value={price} placeholder="请输入价格"
                onChange={e => setPrice(e.target.value)} />
            </label>
            <label>交易单位
              <select value={unit} onChange={e => setUnit(e.target.value as ZeroCostUnit)}>
                <option value="centi">碎股 · 2 位（0.01）</option>
                <option value="whole">整股（1 股）</option>
              </select>
            </label>
            <button type="button" className="btn sim-fill" onClick={() => setTargetCostText("0")}>
              设为零成本 ($0)
            </button>
          </div>
          <div className="sim-quick-row">
            {mark > 0n ? (
              <>
                <span>最近报表价 {money(mark)}</span>
                <button type="button" onClick={() => setPrice(fixed2(mark))}>一键代入</button>
              </>
            ) : <span>无收盘价，请手动填写</span>}
          </div>
          <p className="sim-hint">
            按最新市场价 P 自动计算需要减仓或加仓的股数，使调整后摊薄单价 ≤ 目标单价（默认 $0 即零成本）。不含佣金与滑点。
          </p>
        </div>
      </div>

      <div className="sim-output">
        {validPrice === null || t === null ? (
          <p className="sim-alert">请填写有效目标单价与大于 0 的市场价。</p>
        ) : result && (
          <>
            <div aria-live="polite">
              {result.status === "unreachable" ? (
                <p className="sim-alert">
                  {t === validPrice
                    ? `目标单价不能等于市场价 ${money(validPrice)}，请调整目标单价或市场价。`
                    : dilutedCost * ONE >= quantity * validPrice
                      ? `当前市场价 ${money(validPrice)} 不高于真实摊薄单价 ${money(unitCost)}，无法通过减仓将单价降至 ${money(t)}。`
                      : `按当前交易单位减仓至 ${money(t)} 需要卖光全部持仓，可调高目标单价或切换为碎股（0.01）。`}
                </p>
              ) : result.targetShares !== null && result.deltaShares !== null && result.resultingCost !== null && result.cashFlow !== null && (
                <div className="bento-kpi-row">
                  <div className="bento-hero">
                    <span>目标保留股数</span>
                    <strong>{num2(result.targetShares)} 股</strong>
                    <em>{t === 0n ? "零成本长期持有" : `目标单价 ≤ ${money(t)}`}</em>
                  </div>
                  <div className="bento-kpi">
                    <span>相对当前调整</span>
                    <strong>{actionSummary(result)}</strong>
                    <em className="bento-pill-accent">
                      {result.cashFlow > 0n
                        ? `释放 ${money(result.cashFlow)}`
                        : result.cashFlow < 0n
                          ? `投入 ${money(-result.cashFlow)}`
                          : "无需资金变动"}
                    </em>
                  </div>
                  <div className="bento-kpi">
                    <span>调整后摊薄单价</span>
                    <strong className="pos">
                      {result.targetShares > 0n ? money(divDecimal(result.resultingCost, result.targetShares)) : "已清仓"}
                    </strong>
                    <em className="bento-pill-pos">
                      总成本 D′ {money(result.resultingCost)}
                    </em>
                  </div>
                </div>
              )}
            </div>

            <div className="sim-duo-grid">
              {result.targetShares !== null && result.resultingCost !== null && result.cashFlow !== null && (
                <section className="bento-card">
                  <div className="bento-card-head">
                    <h3>调整前后对比</h3>
                    <small>按 {money(validPrice)}</small>
                  </div>
                  <div className="table-wrap">
                    <table className="tight-table">
                      <thead><tr><th>指标</th><th>调整前</th><th>调整后</th></tr></thead>
                      <tbody>
                        <tr>
                          <td className="muted">持股数量</td>
                          <td>{num2(quantity)} 股</td>
                          <td><strong>{num2(result.targetShares)} 股</strong></td>
                        </tr>
                        <tr>
                          <td className="muted">持仓市值</td>
                          <td>{money(divDecimal(quantity * validPrice, ONE * ONE))}</td>
                          <td><strong>{money(divDecimal(result.targetShares * validPrice, ONE * ONE))}</strong></td>
                        </tr>
                        <tr>
                          <td className="muted">摊薄总成本 D</td>
                          <td>{money(dilutedCost)}</td>
                          <td className="pos"><strong>{money(result.resultingCost)}</strong></td>
                        </tr>
                        <tr>
                          <td className="muted">真实摊薄单价</td>
                          <td>{money(unitCost)}</td>
                          <td><strong>{result.targetShares > 0n ? money(divDecimal(result.resultingCost, result.targetShares)) : "已清仓"}</strong></td>
                        </tr>
                        <tr>
                          <td className="muted">资金变动</td>
                          <td>$0.00</td>
                          <td><strong>{result.cashFlow > 0n ? `释放 ${money(result.cashFlow)}` : result.cashFlow < 0n ? `投入 ${money(-result.cashFlow)}` : "无需变动"}</strong></td>
                        </tr>
                      </tbody>
                    </table>
                  </div>
                </section>
              )}

              {matrix.length > 0 && (
                <section className="bento-card">
                  <div className="bento-card-head">
                    <h3>价格敏感度矩阵</h3>
                    <small>点击价格代入</small>
                  </div>
                  <div className="table-wrap">
                    <table className="tight-table">
                      <thead>
                        <tr>
                          <th>价格</th>
                          <th>相对</th>
                          <th>保留</th>
                          <th>增减</th>
                          <th>调整后单价</th>
                        </tr>
                      </thead>
                      <tbody>
                        {matrix.map(({ delta, price: rowPrice, result: r }) => (
                          <tr key={String(delta)} className={delta === 0n ? "sim-current" : ""}>
                            <td>
                              <button type="button" onClick={() => setPrice(fixed2(rowPrice))}>
                                {fixed2(rowPrice)}
                              </button>
                            </td>
                            <td>{delta === 0n ? <span className="bento-cur-pill">本次</span> : (delta > 0n ? "+" : "") + delta + "%"}</td>
                            {r.targetShares !== null && r.deltaShares !== null && r.resultingCost !== null && r.cashFlow !== null ? (
                              <>
                                <td><strong>{num2(r.targetShares)}</strong></td>
                                <td>
                                  {r.deltaShares < 0n
                                    ? `−${num2(-r.deltaShares)}`
                                    : r.deltaShares > 0n
                                      ? `+${num2(r.deltaShares)}`
                                      : "0"}
                                </td>
                                <td title={`总成本 D′ ${money(r.resultingCost)} · 资金变动 ${r.cashFlow > 0n ? `+${money(r.cashFlow)}` : money(r.cashFlow)}`}>
                                  {r.targetShares > 0n ? money(divDecimal(r.resultingCost, r.targetShares)) : "已清仓"}
                                </td>
                              </>
                            ) : (
                              <td colSpan={3} className="muted">不可达</td>
                            )}
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </section>
              )}
            </div>
          </>
        )}
      </div>
    </div>
  );
}

function SingleBuyPanel({ row, price, setPrice, target, setTarget }: {
  row: MergedPositionRow;
  price: string;
  setPrice: (v: string) => void;
  target: string;
  setTarget: (v: string) => void;
}) {
  const mark = parseOptional(row.markPrice) ?? 0n;
  const quantity = parseDecimal(row.openQty);
  const unit = parseOptional(row.dilutedUnitCost) ?? (quantity > 0n ? divDecimal(parseDecimal(row.dilutedTotalCost), quantity) : 0n);
  const [mode, setMode] = useState<Mode>("target");
  const [fractional, setFractional] = useState(false);
  const [fee, setFee] = useState("0");
  const [shares, setShares] = useState("1");
  const [budget, setBudget] = useState("");
  const currentValue = mode === "target" ? target : mode === "shares" ? shares : budget;
  const setCurrentValue = (v: string) => {
    if (mode === "target") setTarget(v);
    else if (mode === "shares") setShares(v);
    else setBudget(v);
  };
  const p = readInput(price), f = readInput(fee), v = readInput(currentValue);
  const scenario: Scenario | null = p !== null && f !== null && v !== null ? {
    quantity,
    cost: parseDecimal(row.dilutedTotalCost),
    mode, value: v, fee: f, price: p, fractional,
  } : null;
  const sim = scenario ? simulate(scenario) : null;

  return (
    <div className="sim-split">
      <div className="sim-controls">
        <div className="bento-card">
          <div className="bento-card-head">
            <h3>单次加仓参数</h3>
            <span className="bento-tag">{fractional ? "碎股" : "整股"}</span>
          </div>
          <div className="sim-modes">
            {(Object.keys(labels) as Mode[]).map(key => (
              <button type="button" key={key} aria-pressed={mode === key} onClick={() => setMode(key)}>
                {labels[key]}
              </button>
            ))}
          </div>
          <div className="sim-fields">
            <label>预计买入价<input inputMode="decimal" value={price} onChange={e => setPrice(e.target.value)} /></label>
            <label>{labels[mode]}<input inputMode="decimal" value={currentValue} placeholder="请输入"
              onChange={e => setCurrentValue(e.target.value)} /></label>
            <label>单笔总佣金<input inputMode="decimal" value={fee} onChange={e => setFee(e.target.value)} /></label>
            <label>交易单位<select value={fractional ? "fraction" : "whole"}
              onChange={e => setFractional(e.target.value === "fraction")}>
              <option value="whole">整股</option><option value="fraction">碎股</option>
            </select></label>
          </div>
          <div className="sim-quick-row">
            {mark > 0n ? (
              <>
                <span>最近报表价 {money(mark)}</span>
                <button type="button" onClick={() => setPrice(fixed2(mark))}>一键代入</button>
              </>
            ) : <span>无报表价，请填写买入价</span>}
          </div>
          {mode === "target" && mark > 0n && mark < unit && (
            <p className="sim-hint">初始目标取报表价与摊薄价的中点，仅作示例。</p>
          )}
        </div>
      </div>

      <div className="sim-output">
        {!scenario || !sim ? (
          <p className="sim-alert">请填完整，使用非负数字。</p>
        ) : (
          <>
            <div aria-live="polite">
              {sim.error && <p className="sim-alert">{sim.error}</p>}
              {sim.after && (
                <div className="bento-kpi-row">
                  <div className="bento-hero">
                    <span>买入股数</span>
                    <strong>{num2(sim.after.added)} 股</strong>
                    <em>{fractional ? "按碎股精度" : "按整股取整"}</em>
                  </div>
                  <div className="bento-kpi">
                    <span>含佣投入</span>
                    <strong>{money(sim.after.spend)}</strong>
                    <em className="bento-pill-neutral">
                      {scenario.mode === "budget"
                        ? `剩余预算 ${money(scenario.value - sim.after.spend)}`
                        : `按 ${money(scenario.price)} 成交`}
                    </em>
                  </div>
                  <div className="bento-kpi">
                    <span>摊薄后单价</span>
                    <strong>{money(sim.after.unit)}</strong>
                    <em className={sim.after.unit > sim.before.unit ? "bento-pill-warn" : "bento-pill-pos"}>
                      {sim.after.unit > sim.before.unit
                        ? "成本上升"
                        : sim.change === null
                          ? "成本变化不适用"
                          : `成本 ${percent(sim.change)}`}
                    </em>
                  </div>
                </div>
              )}
            </div>

            <div className="sim-duo-grid">
              {sim.after && (
                <section className="bento-card">
                  <div className="bento-card-head">
                    <h3>持仓与风险</h3>
                    <small>按 {money(scenario.price)} 重估</small>
                  </div>
                  <div className="table-wrap">
                    <table className="tight-table">
                      <thead><tr><th>指标</th><th>买入前</th><th>买入后</th></tr></thead>
                      <tbody>{[
                        ["持股数量", num2(sim.before.quantity), num2(sim.after.quantity)],
                        ["持仓市值", money(sim.before.market), money(sim.after.market)],
                        ["真实摊薄单价", money(sim.before.unit), money(sim.after.unit)],
                        ["摊薄口径盈亏", money(sim.before.pnl), money(sim.after.pnl)],
                        ["再跌 10% 损益", money(sim.before.downside), money(sim.after.downside)],
                        ["回本所需涨幅", percent(sim.before.recovery), percent(sim.after.recovery)],
                      ].map(([name, a, b]) => (
                        <tr key={name}><td className="muted">{name}</td><td>{a}</td><td><strong>{b}</strong></td></tr>
                      ))}</tbody>
                    </table>
                  </div>
                  <p className="sim-hint">同价成交时，已有盈亏仅因佣金变化；加仓后下跌损失也会放大。</p>
                </section>
              )}

              {scenario.price > 0n && scenario.value > 0n && (
                <section className="bento-card">
                  <div className="bento-card-head">
                    <h3>补仓价格矩阵</h3>
                    <small>点击价格代入</small>
                  </div>
                  <div className="table-wrap">
                    <table className="tight-table">
                      <thead><tr><th>买入价</th><th>相对</th><th>股数</th><th>投入</th><th>单价</th></tr></thead>
                      <tbody>{priceMatrix(scenario).map(({ delta, price: mp, result }) => (
                        <tr key={String(delta)} className={delta === 0n ? "sim-current" : ""}>
                          <td><button type="button" onClick={() => setPrice(fixed2(mp))}>{fixed2(mp)}</button></td>
                          <td>{delta === 0n ? <span className="bento-cur-pill">本次</span> : (delta > 0n ? "+" : "") + delta + "%"}</td>
                          {result.after ? <>
                            <td>{num2(result.after.added)}</td>
                            <td>{money(result.after.spend)}</td>
                            <td><strong>{money(result.after.unit)}</strong></td>
                          </> : <td colSpan={3} className="muted">{result.error}</td>}
                        </tr>
                      ))}</tbody>
                    </table>
                  </div>
                </section>
              )}
            </div>

            {sim.after && <Curve scenario={scenario} added={sim.after.added} />}
          </>
        )}
      </div>
    </div>
  );
}

function ladder(first: bigint, drop: bigint) {
  let price = first;
  return Array.from({ length: 10 }, () => {
    const text = price > 0n ? fixed2(price) : "";
    price = (price * (100n * ONE - drop) + 50n * ONE) / (100n * ONE);
    return text;
  });
}

function BatchPanel({ row, initial, target }: { row: MergedPositionRow; initial: string; target: string }) {
  const quantity = parseDecimal(row.openQty);
  const [mode, setMode] = useState<Mode>("budget");
  const [budget, setBudget] = useState("");
  const [goal, setGoal] = useState(target);
  const [count, setCount] = useState(4);
  const [strategy, setStrategy] = useState("equal");
  const [fractional, setFractional] = useState(false);
  const [fee, setFee] = useState("0");
  const [drop, setDrop] = useState("5");
  const [prices, setPrices] = useState(() => ladder(readInput(initial) ?? 0n, 5n * ONE));
  const [custom, setCustom] = useState(Array<string>(10).fill("1"));
  const [shares, setShares] = useState(Array<string>(10).fill("1"));
  const gap = readInput(drop);
  const first = readInput(prices[0]!);
  const value = mode === "budget" ? budget : goal;
  const orders = prices.slice(0, count).map((price, i) => ({
    price: readInput(price) ?? 0n,
    weight: strategy === "custom" ? readInput(custom[i]!) ?? 0n :
      BigInt(strategy === "down" ? i + 1 : strategy === "up" ? count - i : 1) * ONE,
    shares: readInput(shares[i]!) ?? 0n,
  }));
  const total = orders.reduce((sum, o) => sum + o.weight, 0n);
  const result = planBatches({
    quantity, cost: parseDecimal(row.dilutedTotalCost),
    mode, orders, value: readInput(value) ?? 0n, fee: readInput(fee) ?? -1n, fractional,
  });
  const { rows, last } = result;
  const fields = (items: string[], update: (items: string[]) => void, i: number, label: string) =>
    <input aria-label={`第 ${i + 1} 批${label}`} inputMode="decimal" value={items[i]}
      onChange={e => update(items.map((v, j) => i === j ? e.target.value : v))} />;

  return (
    <div className="sim-split sim-split-batch">
      <div className="sim-controls">
        <div className="bento-card">
          <div className="bento-card-head">
            <h3>分批加仓参数</h3>
            <span className="bento-tag">{count} 批</span>
          </div>
          <div className="sim-fields">
            <label>规划方式<select value={mode} onChange={e => setMode(e.target.value as Mode)}>
              <option value="budget">按总预算</option><option value="target">按目标价</option>
              <option value="shares">自填股数</option>
            </select></label>
            {mode !== "shares" && <label>{mode === "budget" ? "总预算（含佣）" : "目标摊薄价"}
              <input inputMode="decimal" placeholder="请输入" value={value}
                onChange={e => (mode === "budget" ? setBudget : setGoal)(e.target.value)} /></label>}
            <label>批次数<select value={count} onChange={e => setCount(Number(e.target.value))}>
              {Array.from({ length: 9 }, (_, i) => <option key={i} value={i + 2}>{i + 2} 批</option>)}
            </select></label>
            {mode !== "shares" && <label>资金分配<select value={strategy} onChange={e => setStrategy(e.target.value)}>
              <option value="equal">等额买入</option><option value="down">越跌越买</option>
              <option value="up">前重后轻</option><option value="custom">自定义权重</option>
            </select></label>}
            <label>每批佣金<input inputMode="decimal" value={fee} onChange={e => setFee(e.target.value)} /></label>
            <label>交易单位<select value={fractional ? "fraction" : "whole"}
              onChange={e => setFractional(e.target.value === "fraction")}>
              <option value="whole">整股</option><option value="fraction">碎股</option>
            </select></label>
            <label>每档跌幅 %<input inputMode="decimal" value={drop} onChange={e => setDrop(e.target.value)} /></label>
            <button type="button" className="btn sim-fill" disabled={!first || gap === null || gap >= 100n * ONE}
              onClick={() => setPrices(ladder(first!, gap!))}>按首档重排</button>
          </div>
          <p className="sim-hint">首档初值沿用单次买入价，可逐行修改。
            {mode !== "shares" && "扣除佣金后按权重分本金。"}
            {mode === "target" && "差额在最低价档补足。"}</p>
          <div className="table-wrap"><table className="tight-table batch-table">
            <thead><tr><th>批</th><th>买入价</th>{mode !== "shares" && <th>权重</th>}
              <th>股数</th><th>投入</th></tr></thead>
            <tbody>{orders.map((o, i) => <tr key={i}>
              <td><strong>#{i + 1}</strong></td><td>{fields(prices, setPrices, i, "买入价")}</td>
              {mode !== "shares" && <td>{strategy === "custom" && fields(custom, setCustom, i, "权重")}
                {total > 0n && <span>{percent(o.weight * 100n * ONE / total)}</span>}</td>}
              <td>{mode === "shares" ? fields(shares, setShares, i, "股数") : rows ? num2(rows[i]!.shares) : "—"}</td>
              <td>{rows ? money(rows[i]!.outlay) : "—"}</td>
            </tr>)}</tbody>
          </table></div>
        </div>
      </div>

      <div className="sim-output">
        {!rows ? (
          <p className="sim-alert" role="status">{mode !== "shares" && !value ? "填写推演值后查看逐批结果" : result.error}</p>
        ) : (
          <>
            <div className="bento-kpi-row" aria-live="polite">
              <div className="bento-hero">
                <span>全部买入</span>
                <strong>{num2(result.added)} 股</strong>
                <em>成交均价 {money(result.average)}</em>
              </div>
              <div className="bento-kpi">
                <span>含佣总投入</span>
                <strong>{money(last.spent)}</strong>
                <em className="bento-pill-neutral">
                  {mode === "budget" ? `结余 ${money(result.budget - last.spent)}` : `共 ${rows.length} 批`}
                </em>
              </div>
              <div className="bento-kpi">
                <span>最终摊薄单价</span>
                <strong>{money(last.unit)}</strong>
                <em className={last.unit > result.before ? "bento-pill-warn" : "bento-pill-pos"}>
                  {last.unit > result.before ? "全部成交后上升" : `原单价 ${money(result.before)}`}
                </em>
              </div>
            </div>

            <div className="sim-duo-grid">
              <section className="bento-card">
                <div className="bento-card-head">
                  <h3>逐批成交情景</h3>
                  <small>按顺序成交</small>
                </div>
                <div className="table-wrap">
                  <table className="tight-table">
                    <thead><tr><th>进度</th><th>累计投入</th><th>剩余</th><th>累计股数</th><th>单价</th></tr></thead>
                    <tbody>
                      <tr><td className="muted">未成交</td><td>$0.00</td><td>{money(result.budget)}</td><td>{num2(quantity)}</td><td>{money(result.before)}</td></tr>
                      {rows.map((r, i) => (
                        <tr key={i} className={r === last ? "sim-current" : ""}>
                          <td>{r === last ? <span className="bento-cur-pill">全部</span> : `前 ${i + 1} 批`}</td>
                          <td>{money(r.spent)}</td>
                          <td>{money(result.budget - r.spent)}</td>
                          <td>{num2(r.quantity)}</td>
                          <td><strong>{money(r.unit)}</strong></td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </section>

              <section className="bento-card bento-chart-stack">
                <div className="bento-card-head">
                  <h3>成本阶梯图</h3>
                  <small>横轴为已成交批次</small>
                </div>
                <StepChart units={[result.before, ...rows.map(r => r.unit)]} />
                <p className="sim-alert sim-risk-note">
                  全部成交后若从末档再跌 20%，市值减少 {money(result.totalLoss)}（其中新增部分 <b>{money(result.extraLoss)}</b>）。
                </p>
              </section>
            </div>
          </>
        )}
      </div>
    </div>
  );
}

const SIM_MODES: readonly { readonly id: SimMode; readonly tabId: string; readonly label: string }[] = [
  { id: "single", tabId: "sim-tab-single", label: "单次加仓" },
  { id: "batch", tabId: "sim-tab-batch", label: "分批加仓" },
  { id: "zeroCost", tabId: "sim-tab-zero", label: "目标成本保留" },
];

function SimulationBody({ row, mode, onChangeMode }: {
  row: MergedPositionRow;
  mode: SimMode;
  onChangeMode: (mode: SimMode) => void;
}) {
  const mark = parseOptional(row.markPrice) ?? 0n;
  const quantity = parseDecimal(row.openQty);
  const dilutedCost = parseDecimal(row.dilutedTotalCost);
  const unit = parseOptional(row.dilutedUnitCost) ?? (quantity > 0n ? divDecimal(dilutedCost, quantity) : 0n);
  const [price, setPrice] = useState(mark > 0n ? fixed2(mark) : "");
  const [target, setTarget] = useState(() => {
    if (mark <= 0n || mark >= unit) return "";
    const mid = (mark + unit) / 2n;
    const rounded = ((mid + 500000n) / 1000000n) * 1000000n;
    return rounded > mark && rounded < unit ? fixed2(rounded) : "";
  });
  const [batchMounted, setBatchMounted] = useState(mode === "batch");

  const selectMode = (next: SimMode) => {
    if (next === "batch" && !batchMounted) setBatchMounted(true);
    onChangeMode(next);
  };

  const handleTabKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const idx = SIM_MODES.findIndex(item => item.id === mode);
    if (idx === -1) return;
    let nextIdx = -1;
    if (event.key === "ArrowRight") nextIdx = (idx + 1) % SIM_MODES.length;
    else if (event.key === "ArrowLeft") nextIdx = (idx - 1 + SIM_MODES.length) % SIM_MODES.length;
    else if (event.key === "Home") nextIdx = 0;
    else if (event.key === "End") nextIdx = SIM_MODES.length - 1;
    if (nextIdx < 0) return;
    event.preventDefault();
    const next = SIM_MODES[nextIdx]!;
    selectMode(next.id);
    event.currentTarget.querySelector<HTMLButtonElement>(`#${next.tabId}`)?.focus();
  };

  return (
    <>
      <div className="bento-mode-row">
        <div className="bento-chips">
          <span>持仓 <b>{num2(quantity)} 股</b></span>
          <span>现价 <b>{mark > 0n ? money(mark) : "--"}</b></span>
          <span>摊薄成本 D <b>{money(dilutedCost)}</b></span>
          <span>摊薄单价 <b className="bento-accent">{money(unit)}</b></span>
        </div>

        <div className="sim-toggle" role="tablist" aria-label="推演模式" onKeyDown={handleTabKeyDown}>
          {SIM_MODES.map((item, index) => (
            <button
              key={item.id}
              type="button"
              role="tab"
              id={item.tabId}
              aria-selected={mode === item.id}
              tabIndex={mode === item.id ? 0 : -1}
              onClick={() => selectMode(item.id)}
            >
              {index + 1}. {item.label}
            </button>
          ))}
        </div>
      </div>

      <div role="tabpanel" aria-labelledby="sim-tab-single" hidden={mode !== "single"}>
        <SingleBuyPanel row={row} price={price} setPrice={setPrice} target={target} setTarget={setTarget} />
      </div>
      {(batchMounted || mode === "batch") && (
        <div role="tabpanel" aria-labelledby="sim-tab-batch" hidden={mode !== "batch"}>
          <BatchPanel row={row} initial={price} target={target} />
        </div>
      )}
      <div role="tabpanel" aria-labelledby="sim-tab-zero" hidden={mode !== "zeroCost"}>
        <TargetCostPanel row={row} />
      </div>
    </>
  );
}

export function DilutionWorkspace({
  rows,
  selectedConid,
  mode,
  onSelectConid,
  onChangeMode,
  onClose,
}: {
  rows: readonly MergedPositionRow[];
  selectedConid: string | null;
  mode: SimMode;
  onSelectConid: (conid: string) => void;
  onChangeMode: (mode: SimMode) => void;
  onClose: () => void;
}) {
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const closingRef = useRef(false);
  const active = rows.find(r => r.underlyingConid === selectedConid) ?? rows[0];
  if (!active) return null;

  const requestClose = async () => {
    if (closingRef.current) return;
    closingRef.current = true;
    const dialog = dialogRef.current;
    if (dialog && dialog.open) {
      dialog.setAttribute("data-closing", "");
      const animations = dialog.getAnimations();
      if (animations.length > 0) {
        await Promise.race([
          Promise.allSettled(animations.map(a => a.finished)),
          new Promise(r => setTimeout(r, 320)),
        ]);
      }
      dialog.removeAttribute("data-closing");
      if (dialog.open) dialog.close();
    }
    onClose();
  };

  return (
    <dialog
      className="sim-modal"
      ref={el => {
        dialogRef.current = el;
        if (el && !el.open && !closingRef.current) el.showModal();
      }}
      onCancel={e => {
        e.preventDefault();
        void requestClose();
      }}
      onClick={e => {
        if (e.target === e.currentTarget) void requestClose();
      }}
      aria-labelledby="sim-modal-title"
    >
      <div className="sim-workspace">
        <div className="sim-toolbar">
          <div className="sim-picker">
            <h2 id="sim-modal-title">仓位推演</h2>
            <select
              id="sim-symbol-select"
              aria-label="推演标的"
              value={active.underlyingConid}
              onChange={e => onSelectConid(e.target.value)}
            >
              {rows.map(r => (
                <option key={r.underlyingConid} value={r.underlyingConid}>
                  {r.underlyingSymbol}
                </option>
              ))}
            </select>
            <span className="sim-meta">USD 正股多头 · 本地试算</span>
          </div>
          <button type="button" className="btn sim-close" onClick={() => void requestClose()}>关闭</button>
        </div>

        <SimulationBody
          key={active.underlyingConid}
          row={active}
          mode={mode}
          onChangeMode={onChangeMode}
        />
      </div>
    </dialog>
  );
}
