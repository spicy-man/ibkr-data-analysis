import { divDecimal, parseDecimal } from "../money.ts";

const ONE = parseDecimal("1");
export type Mode = "target" | "budget" | "shares";
export interface Scenario {
  quantity: bigint;
  cost: bigint;
  price: bigint;
  fee: bigint;
  mode: Mode;
  value: bigint;
  fractional: boolean;
}

export function readInput(text: string): bigint | null {
  const raw = text.trim();
  if (!/^(?:\d{1,24}(?:\.\d{0,8})?|\.\d{1,8})$/.test(raw)) return null;
  return parseDecimal(raw.startsWith(".") ? "0" + raw : raw.replace(/\.$/, ""));
}

// Keep products in scale² until the final division. Rounding first can
// underbuy at the target or exceed a budget by one trading increment.
function position(s: Scenario, added: bigint) {
  const quantity = s.quantity + added;
  const outlay = added === 0n ? 0n : s.price * added + s.fee * ONE;
  const cost = s.cost * ONE + outlay;
  const market = s.price * quantity;
  const unit = divDecimal(cost, quantity * ONE);
  return {
    quantity, added, unit,
    spend: divDecimal(outlay, ONE * ONE),
    market: divDecimal(market, ONE * ONE),
    pnl: divDecimal(market - cost, ONE * ONE),
    downside: divDecimal(-market, 10n * ONE * ONE),
    recovery: cost > market ? divDecimal((cost - market) * 100n, market) : 0n,
  };
}

export function simulate(s: Scenario) {
  const { quantity, cost, price, fee, mode, value, fractional } = s;
  if (quantity <= 0n) return { error: "仅支持正股多头持仓" } as const;
  if (price <= 0n || value <= 0n || fee < 0n) return { error: "买入价和推演值须大于零，佣金不能为负" } as const;
  const step = fractional ? 1n : ONE;
  let added: bigint;
  if (mode === "target") {
    const gap = cost * ONE - quantity * value;
    if (gap <= 0n) return { error: "已达到目标，无需加仓" } as const;
    if (price >= value) return { error: "不可达，买入价须低于目标价" } as const;
    const perStep = (value - price) * step;
    added = ((gap + fee * ONE + perStep - 1n) / perStep) * step;
  } else if (mode === "budget") {
    if (value <= fee) return { error: "预算须大于佣金" } as const;
    added = ((value - fee) * ONE / (price * step)) * step;
    if (!added) return { error: "预算不足，无法买入最小单位" } as const;
  } else {
    if (value % step) return { error: "请输入整数股，或切换到碎股" } as const;
    added = value;
  }
  const before = position(s, 0n);
  const after = position(s, added);
  const change = cost > 0n
    ? divDecimal((price * added + fee * ONE) * quantity * 100n - cost * ONE * added * 100n,
        cost * ONE * after.quantity)
    : null;
  return { before, after, change } as const;
}

export function priceMatrix(s: Scenario) {
  return [110n, 105n, 100n, 95n, 90n, 85n, 80n].map(percent => {
    const price = (s.price * percent + 50n) / 100n;
    return { price, delta: percent - 100n, result: simulate({ ...s, price }) };
  });
}

export function costCurve(s: Scenario, added: bigint) {
  const step = s.fractional ? 1n : ONE;
  const count = added / step;
  const samples = count < 32n ? count : 32n;
  // A fixed fee can make the first increment the highest-cost point.
  const points = [position(s, 0n)];
  if (count / samples > 1n) points.push(position(s, step));
  for (let i = 1n; i <= 2n * samples; i++) {
    points.push(position(s, (count * i / samples) * step));
  }
  return points;
}
