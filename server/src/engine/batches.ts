import { divDecimal, parseDecimal } from "../money.ts";
import type { Mode } from "./dilution.ts";

const ONE = parseDecimal("1");
const ceil = (a: bigint, b: bigint) => (a + b - 1n) / b;
const amount = (product: bigint) => divDecimal(product, ONE * ONE);

export interface BatchPlan {
  quantity: bigint;
  cost: bigint;
  mode: Mode;
  value: bigint;
  fee: bigint;
  fractional: boolean;
  orders: readonly { price: bigint; weight: bigint; shares: bigint }[];
}

export function planBatches(plan: BatchPlan) {
  const { quantity, cost, mode, value, fee, fractional, orders } = plan;
  const step = fractional ? 1n : ONE;
  if (quantity <= 0n || orders.length < 2 || orders.length > 10 || fee < 0n ||
      orders.some(o => o.price <= 0n || (mode !== "shares" && o.weight <= 0n))) {
    return { error: "请检查持仓、买入价、佣金和分配权重" } as const;
  }
  const fees = fee * BigInt(orders.length);
  const totalWeight = orders.reduce((sum, o) => sum + o.weight, 0n);
  let sizes: bigint[];
  if (mode === "shares") {
    if (orders.some(o => o.shares <= 0n || o.shares % step !== 0n)) {
      return { error: "每批股数须为正数，整股模式下不能输入小数股" } as const;
    }
    sizes = orders.map(o => o.shares);
  } else if (mode === "budget") {
    if (value <= fees) return { error: "预算须大于全部佣金" } as const;
    sizes = orders.map(o => (value - fees) * ONE * o.weight / (totalWeight * o.price * step) * step);
    if (sizes.some(q => !q)) return { error: "有批次不足最小交易单位，请调整分配、预算或改用碎股" } as const;
  } else {
    if (value <= 0n) return { error: "目标价须大于零" } as const;
    if (cost * ONE <= value * quantity) return { error: "已达到目标，无需加仓" } as const;
    const gap = (cost + fees) * ONE - value * quantity;
    // Common denominator keeps the ideal share mix (weight / price) exact.
    const product = orders.reduce((p, o) => p * o.price, 1n);
    const mix = orders.map(o => o.weight * (product / o.price));
    const benefit = orders.reduce((sum, o, i) => sum + mix[i]! * (value - o.price), 0n);
    if (benefit <= 0n) return { error: "按此配比无法达到目标，请降低买入价或调整权重" } as const;
    sizes = mix.map(m => (gap * m / (benefit * step) || 1n) * step);
    const left = orders.reduce((sum, o, i) => sum - sizes[i]! * (value - o.price), gap);
    const lowest = orders.reduce((idx, o, i) => o.price <= orders[idx]!.price ? i : idx, 0);
    if (left > 0n) sizes[lowest] = sizes[lowest]! + ceil(left, (value - orders[lowest]!.price) * step) * step;
  }

  let spend = 0n;
  let added = 0n;
  const rows = orders.map((o, i) => {
    const shares = sizes[i]!;
    const outlay = shares * o.price + fee * ONE;
    spend += outlay;
    added += shares;
    return {
      price: o.price, shares, outlay: amount(outlay), spent: amount(spend),
      quantity: quantity + added,
      unit: divDecimal(cost * ONE + spend, (quantity + added) * ONE),
    };
  });
  const last = rows[rows.length - 1]!;
  const budget = mode === "budget" ? value : amount(spend);
  return {
    rows, budget, added, last, average: divDecimal(spend - fees * ONE, added * ONE),
    before: divDecimal(cost, quantity),
    extraLoss: amount(last.price * added / 5n),
    totalLoss: amount(last.price * last.quantity / 5n),
  } as const;
}
