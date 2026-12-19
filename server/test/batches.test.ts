import assert from "node:assert/strict";
import test from "node:test";
import { planBatches, type BatchPlan } from "../src/engine/batches.ts";
import { parseDecimal as d } from "../src/money.ts";

const base: BatchPlan = {
  quantity: d("100"), cost: d("30000"), fee: 0n, fractional: false,
  mode: "shares", value: d("280"),
  orders: ["260", "250", "240"].map((p, i) => ({
    price: d(p), shares: d(i === 2 ? "25" : "20"), weight: BigInt(i + 1),
  })),
};
test("逐批成交与末档下跌风险", () => {
  const r = planBatches(base);
  assert.ok(r.rows);
  assert.deepEqual(r.rows.map(row => row.spent), ["5200", "10200", "16200"].map(d));
  assert.equal(r.rows[0]?.unit, d("293.33333333"));
  assert.equal(r.last.unit, d("280"));
  assert.equal(r.average, d("249.23076923"));
  assert.equal(r.extraLoss, d("3120"));
  assert.equal(r.totalLoss, d("7920"));
});
test("预算扣除各批佣金再分配，不超支", () => {
  for (const fractional of [false, true]) {
    const r = planBatches({ ...base, mode: "budget", value: d("6003"), fee: d("1"), fractional });
    assert.ok(r.rows);
    assert.equal(r.rows[1]?.shares, d("8"));
    assert.ok(r.last.spent <= d("6003"));
    assert.equal(r.rows[0]?.shares, d(fractional ? "3.84615384" : "3"));
  }
});
test("按目标反推允许首批高于目标，整股和碎股均满足未舍入目标", () => {
  for (const fractional of [true, false]) {
    const value = d("251");
    const r = planBatches({ ...base, mode: "target", value, fee: d("1"), fractional });
    assert.ok(r.rows);
    const total = r.rows.reduce((sum, row) => sum + row.price * row.shares, d("30003") * d("1"));
    assert.ok(total <= value * r.last.quantity);
    assert.ok(r.rows.every(row => row.shares > 0n));
  }
});
test("不可达目标、已达目标、预算过小和非法批数", () => {
  for (const patch of [{ mode: "target", value: d("230") }, { mode: "target", value: d("300") },
    { mode: "budget", value: d("1") }, { orders: base.orders.slice(0, 1) },
    { orders: Array(11).fill(base.orders[0]) }] as const) assert.ok(planBatches({ ...base, ...patch }).error);
});
