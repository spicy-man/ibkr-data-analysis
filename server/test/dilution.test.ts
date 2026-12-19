import test from "node:test";
import assert from "node:assert/strict";
import { costCurve, priceMatrix, readInput, simulate, type Scenario } from "../src/engine/dilution.ts";
import { parseDecimal as d } from "../src/money.ts";

const base: Scenario = {
  quantity: d("100"), cost: d("30000"), price: d("250"), fee: 0n,
  mode: "target", value: d("280"), fractional: false,
};
function valid(input: Partial<Scenario> = {}) {
  const result = simulate({ ...base, ...input });
  assert.ok(result.after);
  return result;
}
test("目标模式按总成本向上取整，盈亏仅受佣金影响", () => {
  const { before, after } = valid();
  assert.equal(after.added, d("67"));
  assert.equal(after.spend, d("16750"));
  assert.equal(after.unit, d("279.94011976"));
  assert.equal(after.pnl, before.pnl);
  assert.equal(after.downside, d("-4175"));
  assert.equal(before.recovery, d("20"));
  const charged = valid({ fee: d("11") }).after;
  assert.equal(charged.added, d("68"));
  assert.equal(charged.pnl, before.pnl - d("11"));
});
test("碎股目标向上、预算向下，原持仓允许碎股", () => {
  assert.equal(valid({ fractional: true }).after.added, d("66.66666667"));
  const budget = { mode: "budget", value: d("11"), fee: d("1"), price: d("3") } as const;
  assert.equal(valid(budget).after.spend, d("10"));
  assert.equal(valid({ ...budget, fractional: true }).after.added, d("3.33333333"));
  assert.equal(valid({ quantity: d("99.5"), mode: "shares", value: d("2") }).after.quantity, d("101.5"));
  assert.equal(valid({ cost: d("30000.00000001"), price: d("260") }).after.added, d("101"));
});
test("边界与输入校验", () => {
  for (const patch of [{ quantity: -1n }, { price: d("280") }, { price: d("290") },
    { cost: d("-10") }, { fee: -1n }, { value: 0n }, { mode: "budget", value: d("2") },
    { mode: "shares", value: d("1.2") }] as const) {
    assert.ok(simulate({ ...base, ...patch }).error);
  }
  for (const raw of ["", "1e8", "1,2", "-1", "1.000000001"]) assert.equal(readInput(raw), null);
  assert.equal(readInput(".25"), d("0.25"));
});
test("矩阵逐行重算，曲线含本次投入点和零投入点", () => {
  const matrix = priceMatrix({ ...base, value: d("260") });
  assert.ok(matrix[0]?.result.error);
  assert.equal(matrix[2]?.result.after?.added, d("400"));
  const { before, after } = valid();
  const points = costCurve(base, after.added);
  assert.deepEqual(points[0], before);
  assert.deepEqual(points.find(p => p.added === after.added), after);
  assert.equal(points.at(-1)?.spend, d("33500"));
});

test("固定佣金导致的首股成本峰值不会被采样跳过", () => {
  const points = costCurve({
    ...base, quantity: d("1"), cost: d("100"), price: d("90"), fee: d("20"),
  }, d("100"));
  assert.equal(points[1]?.added, d("1"));
  assert.equal(points[1]?.unit, d("105"));
});
