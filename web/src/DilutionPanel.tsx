import { planBatches } from "../../server/src/engine/batches";
import { dashboardStore } from "./store";
import { useRef, useState } from "react";
import type { MergedPositionRow } from "../../shared/src/types";
import { formatDecimal, parseDecimal } from "../../server/src/money";
import { costCurve, priceMatrix, readInput, simulate, type Mode, type Scenario } from "../../server/src/engine/dilution";
import "./dilution.css";

const labels = { target: "目标摊薄价", budget: "投入预算", shares: "买入股数" };
const ONE = parseDecimal("1");

function money(value: bigint) {
  const abs = value < 0n ? -value : value;
  const cents = (abs + 500000n) / 1000000n;
  if (abs && cents === 0n) return formatDecimal(value) + " USD";
  return (value < 0n ? "−$" : "$") + (cents / 100n).toLocaleString("en-US") +
    "." + String(cents % 100n).padStart(2, "0");
}

function percent(value: bigint) {
  const rounded = ((value < 0n ? -value : value) + 500000n) / 1000000n;
  return (value < 0n && rounded ? "−" : "") + formatDecimal(rounded * 1000000n) + "%";
}

function Curve({ scenario, added }: { scenario: Scenario; added: bigint }) {
  const points = costCurve(scenario, added);
  const last = points[points.length - 1]!;
  const low = points.reduce((min, p) => p.unit < min ? p.unit : min, last.unit);
  const high = points.reduce((max, p) => p.unit > max ? p.unit : max, last.unit);
  const coords = points.map(p => ({
    x: 8 + Number(p.spend * 48400n / (last.spend || ONE)) / 100,
    y: high === low ? 56 : 8 + Number((high - p.unit) * 9600n / (high - low)) / 100,
    ...p,
  }));
  const current = coords.find(p => p.added === added)!;
  return <section>
    <h3>摊薄效率曲线 <small>固定买入价 · 横轴为含佣投入</small></h3>
    <div className="sim-chart">
      <div><span>{money(high)}</span><span>{money(low)}</span></div>
      <svg viewBox="0 0 500 112" role="img" aria-label="投入金额与真实摊薄单价的关系">
        <path d="M8 8H492 M8 56H492 M8 104H492" stroke="#d8e3e1" strokeDasharray="4 4" />
        <polyline points={coords.map(p => p.x + "," + p.y).join(" ")}
          fill="none" stroke="var(--accent)" strokeWidth="2.5" />
        <path d={`M${current.x} ${current.y}V104`} stroke="var(--accent)" strokeDasharray="3 3" />
        {coords.map(p => <circle key={String(p.added)} cx={p.x} cy={p.y} r={p === current ? 6 : 3}
          fill={p === current ? "var(--accent)" : "transparent"}>
          <title>{money(p.spend)} · {formatDecimal(p.added)} 股 · 单价 {money(p.unit)}</title>
        </circle>)}
      </svg>
      <footer><span>$0</span><b>● 本次 {money(current.spend)}</b><span>{money(last.spend)}</span></footer>
    </div>
  </section>;
}

function Projection({ scenario: s, setPrice }: { scenario: Scenario; setPrice: (v: string) => void }) {
  const { before, after, change, error } = simulate(s);
  return <>
    <div aria-live="polite">
      {error && <p className="sim-alert">{error}</p>}
      {after && <div className="sim-results">
        <div>买入股数<strong>{formatDecimal(after.added)} 股</strong></div>
        <div>含佣投入<strong title={formatDecimal(after.spend)}>{money(after.spend)}</strong></div>
        <div>摊薄后单价<strong title={formatDecimal(after.unit)}>{money(after.unit)}</strong></div>
        <small>成本变化 {change === null ? "不适用" : percent(change)}
          {s.mode === "budget" && "　剩余预算 " + money(s.value - after.spend)}
          {after.unit > before.unit && "　该方案会提高摊薄单价"}</small>
      </div>}
    </div>
    {after && <section>
      <h3>持仓与风险 <small>均按假设买入价重估</small></h3>
      <div className="table-wrap"><table>
        <thead><tr><th>指标</th><th>买入前</th><th>买入后</th></tr></thead>
        <tbody>{[
          ["持股数量", formatDecimal(before.quantity), formatDecimal(after.quantity)],
          ["持仓市值", money(before.market), money(after.market)],
          ["真实摊薄单价", money(before.unit), money(after.unit)],
          ["摊薄口径盈亏", money(before.pnl), money(after.pnl)],
          ["再跌 10% 新增损益", money(before.downside), money(after.downside)],
          ["回本所需涨幅", percent(before.recovery), percent(after.recovery)],
        ].map(([name, a, b]) => <tr key={name}><td>{name}</td><td>{a}</td><td>{b}</td></tr>)}</tbody>
      </table></div>
      <p>同价成交时，已有盈亏仅因佣金变化。加仓后，价格下跌带来的损失也会增加。</p>
    </section>}
    {s.price > 0n && s.value > 0n && <section>
      <h3>补仓价格矩阵 <small>固定{labels[s.mode]} · 点击价格代入</small></h3>
      <div className="table-wrap"><table>
        <thead><tr><th>买入价</th><th>相对输入</th><th>买入股数</th><th>含佣投入</th><th>摊薄单价</th></tr></thead>
        <tbody>{priceMatrix(s).map(({ delta, price, result }) => (
          <tr key={String(delta)} className={delta === 0n ? "sim-current" : ""}>
            <td><button onClick={() => setPrice(formatDecimal(price))}>{formatDecimal(price)}</button></td>
            <td>{delta === 0n ? "本次" : (delta > 0n ? "+" : "") + delta + "%"}</td>
            {result.after ? <>
              <td>{formatDecimal(result.after.added)}</td><td>{money(result.after.spend)}</td>
              <td>{money(result.after.unit)}</td>
            </> : <td colSpan={3}>{result.error}</td>}
          </tr>
        ))}</tbody>
      </table></div>
    </section>}
    {after && <Curve scenario={s} added={after.added} />}
  </>;
}

function showPanel(dialog: HTMLDialogElement | null) {
  if (dialog && !dialog.open) dialog.showModal();
}

export function DilutionPanel({ row, close }: { row: MergedPositionRow; close: () => void }) {
  const [checked, setChecked] = useState(true);
  const sequence = useRef(0);
  function validate(batches: boolean) {
    const id = ++sequence.current;
    setChecked(false);
    void dashboardStore.validateSimulation(row.underlyingConid, batches ? "batches" : "single")
      .then(ok => { if (id === sequence.current) setChecked(ok); });
  }
  const [batch, setBatch] = useState<boolean | null>(null);
  const mark = parseDecimal(row.markPrice ?? "0");
  const unit = parseDecimal(row.dilutedUnitCost!);
  const [mode, setMode] = useState<Mode>("target");
  const [fractional, setFractional] = useState(false);
  const [price, setPrice] = useState(mark > 0n ? formatDecimal(mark) : "");
  const [fee, setFee] = useState("0");
  const [values, setValues] = useState({
    target: mark > 0n && mark < unit ? formatDecimal((mark + unit) / 2n) : "",
    shares: "1", budget: "",
  });
  const p = readInput(price), f = readInput(fee), v = readInput(values[mode]);
  return <dialog className="sim" ref={showPanel} onClose={close} aria-labelledby="sim-title">
    <header>
      <div><h2 id="sim-title">{row.underlyingSymbol} · 摊薄成本推演</h2>
        <small>USD · 本地模拟，不下单，不写入持仓</small></div>
      <button className="btn" onClick={close}>关闭</button>
    </header>
    <div className="sim-body" onChangeCapture={() => validate(!!batch)}
      onClickCapture={event => {
        if ((event.target as HTMLElement).closest("button[data-batch]")) validate(true);
        else if ((event.target as HTMLElement).closest("button[data-single]")) validate(false);
        else if ((event.target as HTMLElement).closest("button")) validate(!!batch);
      }}>
      <div className="sim-snapshot">
        <div>合并股数<b>{row.openQty}</b></div>
        <div>账面单价<b>{money(parseDecimal(row.bookUnitCost!))}</b></div>
        <div>真实摊薄单价<b>{money(unit)}</b></div>
        <div>摊薄总成本<b>{money(parseDecimal(row.dilutedTotalCost!))}</b></div>
      </div>
      <div className="sim-toggle">
        <button data-single aria-pressed={!batch} onClick={() => batch && setBatch(false)}>单次买入</button>
        <button data-batch aria-pressed={!!batch} onClick={() => setBatch(true)}>分批买入</button>
      </div>
      <div hidden={!!batch}>
      <div className="sim-modes">
        {(Object.keys(labels) as Mode[]).map(key =>
          <button key={key} aria-pressed={mode === key} onClick={() => setMode(key)}>{labels[key]}</button>)}
      </div>
      <div className="sim-fields">
        <label>预计买入价<input inputMode="decimal" value={price} onChange={e => setPrice(e.target.value)} /></label>
        <label>{labels[mode]}<input inputMode="decimal" value={values[mode]} placeholder="请输入"
          onChange={e => setValues({ ...values, [mode]: e.target.value })} /></label>
        <label>单笔总佣金<input inputMode="decimal" value={fee} onChange={e => setFee(e.target.value)} /></label>
        <label>交易单位<select value={fractional ? "fraction" : "whole"}
          onChange={e => setFractional(e.target.value === "fraction")}>
          <option value="whole">整股</option><option value="fraction">碎股 · 8 位</option>
        </select></label>
      </div>
      <p>{mark > 0n ? <>最近报表价 <button onClick={() => setPrice(formatDecimal(mark))}>{money(mark)}</button>（非实时）</> : "无报表价，请填写买入价"}
        {mode === "target" && mark > 0n && mark < unit && " · 初始目标取报表价与摊薄价的中点，仅作示例"}</p>
      {!checked ? <p>校验持仓版本…</p> : p === null || f === null || v === null
        ? <p className="sim-alert">请填完整，使用非负数字，最多 8 位小数。</p>
        : <Projection setPrice={setPrice} scenario={{
          quantity: parseDecimal(row.openQty), cost: parseDecimal(row.dilutedTotalCost!),
          mode, value: v, fee: f, price: p, fractional,
        }} />}
      </div>
      {batch !== null && <div hidden={!batch}><BatchPanel checked={checked} row={row} initial={price} target={values.target} /></div>}
    </div>
  </dialog>;
}

function StepChart({ units }: { units: bigint[] }) {
  const high = units.reduce((a, b) => a > b ? a : b);
  const low = units.reduce((a, b) => a < b ? a : b);
  const points = units.map((u, i) => ({
    x: 12 + i * 476 / (units.length - 1),
    y: high === low ? 55 : 9 + Number((high - u) * 9200n / (high - low)) / 100,
  }));
  return <div className="sim-chart">
    <div><span>{money(high)}</span><span>{money(low)}</span></div>
    <svg viewBox="0 0 500 112" role="img" aria-label="各批成交后真实摊薄单价">
      <path d="M12 9H488 M12 55H488 M12 101H488" stroke="#d8e3e1" strokeDasharray="4 4" />
      <path d={points.map((p, i) => i ? `H${p.x}V${p.y}` : `M${p.x} ${p.y}`).join(" ")}
        fill="none" stroke="var(--accent)" strokeWidth="2.5" />
      {points.map((p, i) => <circle key={i} cx={p.x} cy={p.y} r="5" fill="var(--accent)">
        <title>{i ? `第 ${i} 批` : "当前"} · {money(units[i]!)}</title>
      </circle>)}
    </svg>
    <footer>{units.map((_, i) => <span key={i}>{i || "当前"}</span>)}</footer>
  </div>;
}

function ladder(first: bigint, drop: bigint) {
  let price = first;
  return Array.from({ length: 10 }, () => {
    const text = price > 0n ? formatDecimal(price) : "";
    price = (price * (100n * ONE - drop) + 50n * ONE) / (100n * ONE);
    return text;
  });
}

function BatchPanel({ checked, row, initial, target }: { checked: boolean; row: MergedPositionRow; initial: string; target: string }) {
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
  const result = !checked ? { error: "校验持仓版本…", rows: undefined, last: undefined } as const : planBatches({
    quantity: parseDecimal(row.openQty), cost: parseDecimal(row.dilutedTotalCost!),
    mode, orders, value: readInput(value) ?? 0n, fee: readInput(fee) ?? -1n, fractional,
  });
  const { rows, last } = result;
  const fields = (items: string[], update: (items: string[]) => void, i: number, label: string) =>
    <input aria-label={`第 ${i + 1} 批${label}`} inputMode="decimal" value={items[i]}
      onChange={e => update(items.map((v, j) => i === j ? e.target.value : v))} />;
  return <>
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
        <option value="whole">整股</option><option value="fraction">碎股 · 8 位</option>
      </select></label>
      <label>每档跌幅 %<input inputMode="decimal" value={drop} onChange={e => setDrop(e.target.value)} /></label>
      <button className="btn sim-fill" disabled={!first || gap === null || gap >= 100n * ONE}
        onClick={() => setPrices(ladder(first!, gap!))}>按首档重排价格</button>
    </div>
    <p>首档初值沿用首次切换时的单次买入价，报表价非实时。按前一档递减，可逐行修改。
      {mode !== "shares" && "扣除各批佣金后按权重分本金，实际比例受取整影响。"}
      {mode === "target" && "每批至少一个交易单位，差额在最低价档补足。目标初值仅作示例。"}</p>
    <div className="table-wrap"><table className="batch-table">
      <thead><tr><th>批次</th><th>买入价</th>{mode !== "shares" && <th>资金权重</th>}
        <th>买入股数</th><th>含佣投入</th></tr></thead>
      <tbody>{orders.map((o, i) => <tr key={i}>
        <td>{i + 1}</td><td>{fields(prices, setPrices, i, "买入价")}</td>
        {mode !== "shares" && <td>{strategy === "custom" && fields(custom, setCustom, i, "权重")}
          {total > 0n && <span>{percent(o.weight * 100n * ONE / total)}</span>}</td>}
        <td>{mode === "shares" ? fields(shares, setShares, i, "股数") : rows ? formatDecimal(rows[i]!.shares) : "—"}</td>
        <td>{rows ? money(rows[i]!.outlay) : "—"}</td>
      </tr>)}</tbody>
    </table></div>
    {!rows ? <p className="sim-alert" role="status">{mode !== "shares" && !value ? "填写推演值后查看逐批结果" : result.error}</p> :
      <>
        <div className="sim-results" aria-live="polite">
          <div>全部买入<strong>{formatDecimal(result.added)} 股</strong></div>
          <div>含佣总投入<strong>{money(last.spent)}</strong></div>
          <div>摊薄后单价<strong>{money(last.unit)}</strong></div>
          <small>成交均价 {money(result.average)}（不含佣）
            {mode === "budget" && "　预算结余 " + money(result.budget - last.spent)}
            {last.unit > result.before && "　全部成交后成本上升"}</small>
        </div>
        <p className="sim-alert">全部成交后若从末档价格再跌 20%，持仓市值将减少 {money(result.totalLoss)}，
          其中新增股份对应的市值减少 <b>{money(result.extraLoss)}</b>。</p>
        <h3>逐批成交情景 <small>按列表顺序成交，后续批次尚未买入</small></h3>
        <div className="table-wrap"><table>
          <thead><tr><th>成交进度</th><th>累计投入</th><th>剩余资金</th><th>累计持股</th><th>摊薄单价</th></tr></thead>
          <tbody><tr><td>未成交</td><td>$0</td><td>{money(result.budget)}</td><td>{row.openQty}</td><td>{money(result.before)}</td></tr>
            {rows.map((r, i) => <tr key={i} className={r === last ? "sim-current" : ""}>
              <td>{r === last ? "全部成交" : `前 ${i + 1} 批`}</td><td>{money(r.spent)}</td>
              <td>{money(result.budget - r.spent)}</td><td>{formatDecimal(r.quantity)}</td><td>{money(r.unit)}</td>
            </tr>)}</tbody>
        </table></div>
        <h3>成本阶梯图 <small>横轴为已成交批次</small></h3>
        <StepChart units={[result.before, ...rows.map(r => r.unit)]} />
      </>}
  </>;
}
