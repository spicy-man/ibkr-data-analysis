import assert from "node:assert/strict";
import test from "node:test";
import {
  estimateIbkrTieredFee,
  simulateRebalancePlan,
  type RebalanceHoldingInput,
} from "../src/engine/rebalance.ts";
import { formatDecimal, parseDecimal, ZERO } from "../src/money.ts";

const d = parseDecimal;

const SAMPLE_HOLDINGS: readonly RebalanceHoldingInput[] = [
  {
    conid: "1001",
    symbol: "AAPL",
    quantity: d("100"),
    dilutedTotalCost: d("10000"), // $100/sh
    markPrice: d("200"),
  },
  {
    conid: "1002",
    symbol: "NVDA",
    quantity: d("100"),
    dilutedTotalCost: d("14000"), // $140/sh
    markPrice: d("100"),
  },
  {
    conid: "1003",
    symbol: "MSFT",
    quantity: d("50"),
    dilutedTotalCost: d("-1000"), // -$20/sh negative cost
    markPrice: d("400"),
  },
  {
    conid: "1004",
    symbol: "SPY",
    quantity: d("10.1234"), // fractional DRIP holding
    dilutedTotalCost: d("5061.7"), // $500/sh
    markPrice: d("550"),
  },
];

test("rebalance: sell AAPL to zero cost and deploy released cash to lower NVDA unit cost", () => {
  const result = simulateRebalancePlan({
    initialCash: d("0"),
    totalNav: d("100000"),
    holdings: SAMPLE_HOLDINGS,
    steps: [
      {
        id: "s1",
        action: "sell",
        conid: "1001",
        symbol: "AAPL",
        mode: "targetCost",
        value: d("0"),
        price: d("200"),
        fee: d("0"),
        fractional: false,
      },
      {
        id: "s2",
        action: "buy",
        conid: "1002",
        symbol: "NVDA",
        mode: "targetCost",
        value: d("120"),
        price: d("100"),
        fee: d("0"),
        fractional: false,
      },
    ],
  });

  assert.equal(result.validStepCount, 2);
  assert.equal(result.errorStepCount, 0);

  const step1 = result.steps[0]!;
  assert.equal(step1.error, null);
  assert.equal(formatDecimal(step1.deltaShares), "-50");
  assert.equal(formatDecimal(step1.afterQty), "50");
  assert.equal(formatDecimal(step1.afterUnitCost!), "0");
  assert.equal(formatDecimal(step1.cashFlow), "10000");
  assert.equal(formatDecimal(step1.cashPoolAfter), "10000");

  const step2 = result.steps[1]!;
  assert.equal(step2.error, null);
  assert.equal(formatDecimal(step2.deltaShares), "100");
  assert.equal(formatDecimal(step2.afterQty), "200");
  assert.equal(formatDecimal(step2.afterUnitCost!), "120");
  assert.equal(formatDecimal(step2.cashFlow), "-10000");
  assert.equal(formatDecimal(step2.cashPoolAfter), "0");

  assert.equal(formatDecimal(result.cash.totalReleased), "10000");
  assert.equal(formatDecimal(result.cash.totalDeployed), "10000");
  assert.equal(formatDecimal(result.cash.endingCash), "0");
  assert.equal(formatDecimal(result.cash.peakDeficit), "0");
  assert.equal(formatDecimal(result.cash.utilizationPercent!), "100");

  const srcSum = result.flowSources.reduce((acc, n) => acc + n.amount, ZERO);
  const tgtSum = result.flowTargets.reduce((acc, n) => acc + n.amount, ZERO);
  assert.equal(srcSum, tgtSum);
  assert.equal(srcSum, result.totalFlowVolume);
  assert.equal(formatDecimal(srcSum), "10000");

  const nvdaPos = result.positions.find((p) => p.conid === "1002")!;
  assert.equal(formatDecimal(nvdaPos.beforeNavWeightPercent!), "10");
  assert.equal(formatDecimal(nvdaPos.afterNavWeightPercent!), "20");
  // NVDA before: cost $140 vs price $100 => needs +40% rally; after: cost $120 vs $100 => needs +20% rally
  assert.equal(formatDecimal(nvdaPos.beforeRecoveryPercent!), "40");
  assert.equal(formatDecimal(nvdaPos.afterRecoveryPercent!), "20");
  const nvdaFlow = result.flowTargets.find((n) => n.id === "buy:1002")!;
  assert.equal(formatDecimal(nvdaFlow.beforeRecoveryPercent!), "40");
  assert.equal(formatDecimal(nvdaFlow.afterRecoveryPercent!), "20");
  assert.equal(formatDecimal(nvdaFlow.beforeNavWeightPercent!), "10");
  assert.equal(formatDecimal(nvdaFlow.afterNavWeightPercent!), "20");

  // Total exposure & leverage before/after (AAPL 20k + NVDA 10k + MSFT 20k + SPY 5567.87 = 55567.87 -> unchanged after 10k swap)
  assert.equal(formatDecimal(result.totalBeforeMarketValue), "55567.87");
  assert.equal(formatDecimal(result.totalAfterMarketValue), "55567.87");
  assert.equal(formatDecimal(result.marketValueDelta), "0");
  assert.equal(formatDecimal(result.beforeLeverage!, 4), "0.5556");
  assert.equal(formatDecimal(result.afterLeverage!, 4), "0.5556");
  assert.equal(formatDecimal(result.leverageDelta!), "0");
});

test("rebalance: buy before sell tracks peak deficit and balances with deficit flow when short", () => {
  const result = simulateRebalancePlan({
    initialCash: d("1000"),
    totalNav: null,
    holdings: SAMPLE_HOLDINGS,
    steps: [
      {
        id: "b1",
        action: "buy",
        conid: "1002",
        symbol: "NVDA",
        mode: "shares",
        value: d("50"),
        price: d("100"),
        fee: d("5"),
        fractional: false,
      },
      {
        id: "s1",
        action: "sell",
        conid: "1001",
        symbol: "AAPL",
        mode: "shares",
        value: d("15"),
        price: d("200"),
        fee: d("2"),
        fractional: false,
      },
    ],
  });

  assert.equal(formatDecimal(result.steps[0]!.cashPoolAfter), "-4005");
  assert.equal(formatDecimal(result.steps[1]!.cashPoolAfter), "-1007");
  assert.equal(formatDecimal(result.cash.peakDeficit), "4005");
  assert.equal(formatDecimal(result.cash.endingCash), "-1007");
  assert.equal(formatDecimal(result.cash.totalFees), "7");

  const deficitNode = result.flowSources.find((n) => n.kind === "deficit");
  assert.ok(deficitNode);
  assert.equal(formatDecimal(deficitNode.amount), "1007");
  const srcSum = result.flowSources.reduce((acc, n) => acc + n.amount, ZERO);
  const tgtSum = result.flowTargets.reduce((acc, n) => acc + n.amount, ZERO);
  assert.equal(srcSum, tgtSum);
  assert.equal(formatDecimal(srcSum), "5005");
});

test("rebalance: supports new position buy by amount and multi-step same symbol", () => {
  const result = simulateRebalancePlan({
    initialCash: d("5000"),
    totalNav: d("50000"),
    holdings: SAMPLE_HOLDINGS,
    steps: [
      {
        id: "n1",
        action: "buy",
        isNewPosition: true,
        conid: "new:QQQ",
        symbol: "QQQ",
        mode: "amount",
        value: d("2500"),
        price: d("500"),
        fee: d("1"),
        fractional: false,
      },
      {
        id: "n2",
        action: "buy",
        isNewPosition: true,
        conid: "new:QQQ",
        symbol: "QQQ",
        mode: "shares",
        value: d("2"),
        price: d("480"),
        fee: d("1"),
        fractional: false,
      },
    ],
  });

  assert.equal(result.validStepCount, 2);
  assert.equal(formatDecimal(result.steps[0]!.deltaShares), "4");
  assert.equal(formatDecimal(result.steps[0]!.afterCost), "2001");
  assert.equal(formatDecimal(result.steps[1]!.afterQty), "6");
  assert.equal(formatDecimal(result.steps[1]!.afterCost), "2962");

  const qqq = result.positions.find((p) => p.conid === "new:QQQ")!;
  assert.equal(qqq.isNewPosition, true);
  assert.equal(qqq.beforeUnitCost, null);
  assert.equal(formatDecimal(qqq.afterQty), "6");
  assert.equal(formatDecimal(qqq.afterCost), "2962");
  assert.equal(formatDecimal(result.cash.endingCash), "2038");
  const remNode = result.flowTargets.find((n) => n.kind === "remaining");
  assert.ok(remNode);
  assert.equal(formatDecimal(remNode.amount), "2038");
});

test("rebalance: negative cost holding can buy up to targetCost without exceeding it", () => {
  const result = simulateRebalancePlan({
    initialCash: d("5000"),
    totalNav: null,
    holdings: SAMPLE_HOLDINGS,
    steps: [
      {
        id: "m1",
        action: "buy",
        conid: "1003",
        symbol: "MSFT",
        mode: "targetCost",
        value: d("0"),
        price: d("400"),
        fee: d("0"),
        fractional: true,
      },
    ],
  });

  assert.equal(result.validStepCount, 1);
  assert.equal(formatDecimal(result.steps[0]!.deltaShares), "2.5");
  assert.equal(formatDecimal(result.steps[0]!.afterCost), "0");
  assert.equal(formatDecimal(result.steps[0]!.afterUnitCost!), "0");
});

test("rebalance: same symbol sell then buy preserves flow conservation and full fractional exit works", () => {
  const result = simulateRebalancePlan({
    initialCash: d("0"),
    totalNav: null,
    holdings: SAMPLE_HOLDINGS,
    steps: [
      {
        id: "a1",
        action: "sell",
        conid: "1001",
        symbol: "AAPL",
        mode: "amount",
        value: d("6000"),
        price: d("200"),
        fee: d("2"),
        fractional: false,
      },
      {
        id: "a2",
        action: "buy",
        conid: "1001",
        symbol: "AAPL",
        mode: "shares",
        value: d("10"),
        price: d("180"),
        fee: d("1"),
        fractional: false,
      },
      {
        id: "spy-exit",
        action: "sell",
        conid: "1004",
        symbol: "SPY",
        mode: "shares",
        value: d("10.1234"),
        price: d("550"),
        fee: d("0"),
        fractional: true,
      },
    ],
  });

  assert.equal(result.validStepCount, 3);
  assert.equal(result.errorStepCount, 0);
  // AAPL: sold 30 sh (+5998), bought 10 sh (-1801) => 80 sh, cost = 10000 - 5998 + 1801 = 5803
  const aapl = result.positions.find((p) => p.conid === "1001")!;
  assert.equal(formatDecimal(aapl.afterQty), "80");
  assert.equal(formatDecimal(aapl.afterCost), "5803");

  // SPY: full fractional exit leaves 0 shares and null unit cost
  const spy = result.positions.find((p) => p.conid === "1004")!;
  assert.equal(formatDecimal(spy.afterQty), "0");
  assert.equal(spy.afterUnitCost, null);

  // Flow conservation holds even when same symbol appears on both sides
  const srcSum = result.flowSources.reduce((acc, n) => acc + n.amount, ZERO);
  const tgtSum = result.flowTargets.reduce((acc, n) => acc + n.amount, ZERO);
  assert.equal(srcSum, tgtSum);
  assert.equal(srcSum, result.totalFlowVolume);
});

test("rebalance: rejects null inputs, stale conid, fee > gross, and avoids polluting new positions on error", () => {
  const result = simulateRebalancePlan({
    initialCash: d("2000"),
    totalNav: null,
    holdings: SAMPLE_HOLDINGS,
    steps: [
      {
        id: "null-val",
        action: "buy",
        conid: "1002",
        symbol: "NVDA",
        mode: "targetCost",
        value: null,
        price: d("9999999999"),
        fee: d("0"),
        fractional: false,
      },
      {
        id: "stale-conid",
        action: "buy",
        isNewPosition: false,
        conid: "999999",
        symbol: "OLD",
        mode: "shares",
        value: d("10"),
        price: d("50"),
        fee: d("0"),
        fractional: false,
      },
      {
        id: "fee-exceeds-gross",
        action: "sell",
        conid: "1001",
        symbol: "AAPL",
        mode: "shares",
        value: d("1"),
        price: d("10"),
        fee: d("20"),
        fractional: false,
      },
      {
        id: "bad-new-first",
        action: "buy",
        isNewPosition: true,
        conid: "new:META",
        symbol: "",
        mode: "shares",
        value: d("5"),
        price: d("0"),
        fee: d("0"),
        fractional: false,
      },
      {
        id: "good-new-second",
        action: "buy",
        isNewPosition: true,
        conid: "new:META",
        symbol: "META",
        mode: "shares",
        value: d("2"),
        price: d("500"),
        fee: d("1"),
        fractional: false,
      },
    ],
  });

  assert.equal(result.errorStepCount, 4);
  assert.equal(result.validStepCount, 1);
  assert.match(result.steps[0]!.error!, /有效推演数值/);
  assert.match(result.steps[1]!.error!, /不在当前多头持仓/);
  assert.match(result.steps[2]!.error!, /覆盖佣金/);
  assert.match(result.steps[3]!.error!, /标的代码/);

  // Second step for new:META should have clean symbol and initialMarkPrice from the valid step
  const meta = result.positions.find((p) => p.conid === "new:META")!;
  assert.equal(meta.symbol, "META");
  assert.equal(formatDecimal(meta.afterQty), "2");
  assert.equal(formatDecimal(meta.afterCost), "1001");
  assert.equal(formatDecimal(result.cash.endingCash), "999");
});

test("rebalance: estimateIbkrTieredFee applies $0.35 floor, $0.0035/share, and 1% cap", () => {
  assert.equal(formatDecimal(estimateIbkrTieredFee(d("50"), d("100"))), "0.35");
  assert.equal(formatDecimal(estimateIbkrTieredFee(d("100"), d("100"))), "0.35");
  assert.equal(formatDecimal(estimateIbkrTieredFee(d("414"), d("168.27"))), "1.449");
  assert.equal(formatDecimal(estimateIbkrTieredFee(d("1"), d("10"))), "0.1");
  assert.equal(formatDecimal(estimateIbkrTieredFee(d("0"), d("100"))), "0");
});

test("rebalance: auto IBKR Tiered fee works across shares, amount, and targetCost modes", () => {
  const result = simulateRebalancePlan({
    initialCash: d("1000"),
    totalNav: null,
    holdings: SAMPLE_HOLDINGS,
    steps: [
      {
        id: "auto-sell-target",
        action: "sell",
        conid: "1001",
        symbol: "AAPL",
        mode: "targetCost",
        value: d("0"),
        price: d("200"),
        fractional: false,
      },
      {
        id: "auto-buy-amount-boundary",
        action: "buy",
        conid: "1002",
        symbol: "NVDA",
        mode: "amount",
        value: d("1000"),
        price: d("100"),
        fractional: false,
      },
      {
        id: "auto-buy-large-shares",
        action: "buy",
        conid: "1002",
        symbol: "NVDA",
        mode: "shares",
        value: d("200"),
        price: d("100"),
        fractional: false,
      },
    ],
  });

  assert.equal(result.validStepCount, 3);
  assert.equal(result.errorStepCount, 0);

  // Sell AAPL to <= $0 diluted cost: 50 shares gives proceeds 10000 - 0.35 = 9999.65 (leaves +0.35 cost), so needs 51 shares
  const s1 = result.steps[0]!;
  assert.equal(formatDecimal(s1.deltaShares), "-51");
  assert.equal(formatDecimal(s1.fee), "0.35");
  assert.ok(s1.afterCost <= ZERO);

  // Buy NVDA with $1000 budget @ $100: 10 shares + $0.35 exceeds $1000, so settles at 9 shares + $0.35 fee
  const s2 = result.steps[1]!;
  assert.equal(formatDecimal(s2.deltaShares), "9");
  assert.equal(formatDecimal(s2.fee), "0.35");
  assert.equal(formatDecimal(s2.cashFlow), "-900.35");

  // Buy 200 shares @ $100: 200 * 0.0035 = $0.70
  const s3 = result.steps[2]!;
  assert.equal(formatDecimal(s3.fee), "0.7");
  assert.equal(formatDecimal(result.cash.totalFees), "1.4");
});

test("rebalance: auto fee piecewise/binary solver handles narrow spreads, 1% cap, and antitonic buy-up", () => {
  const edgeHoldings: readonly RebalanceHoldingInput[] = [
    { conid: "e1", symbol: "PENNY1", quantity: d("100"), dilutedTotalCost: d("99.01"), markPrice: d("1.00") },
    { conid: "e2", symbol: "PENNY2", quantity: d("100"), dilutedTotalCost: d("101.01"), markPrice: d("1.00") },
    { conid: "e3", symbol: "TIGHT", quantity: d("100"), dilutedTotalCost: d("10001"), markPrice: d("100") },
    { conid: "e4", symbol: "GAIN1", quantity: d("100"), dilutedTotalCost: d("198.70"), markPrice: d("2.00") },
    { conid: "e5", symbol: "GAIN2", quantity: d("100"), dilutedTotalCost: d("198.60"), markPrice: d("2.00") },
  ];

  const result = simulateRebalancePlan({
    initialCash: d("5000"),
    totalNav: null,
    holdings: edgeHoldings,
    steps: [
      // 1) sell targetCost crossing from 1% cap into $0.35 floor -> exact 36 shares
      { id: "c1", action: "sell", conid: "e1", symbol: "PENNY1", mode: "targetCost", value: d("0.99"), price: d("1.00"), fractional: false },
      // 2) buy targetCost (gap > 0) crossing into $0.35 floor -> exact 36 shares
      { id: "c2", action: "buy", conid: "e2", symbol: "PENNY2", mode: "targetCost", value: d("1.01"), price: d("1.00"), fractional: false },
      // 3) buy targetCost mathematically unreachable (spread $0.002 < $0.0035/sh) -> error
      { id: "c3", action: "buy", conid: "e3", symbol: "TIGHT", mode: "targetCost", value: d("100.002"), price: d("100"), fractional: false },
      // 4) buy targetCost (gap <= 0) feasible in 1% cap segment -> exact 10 shares, fee $0.20
      { id: "c4", action: "buy", conid: "e4", symbol: "GAIN1", mode: "targetCost", value: d("1.99"), price: d("2.00"), fractional: false },
      // 5) buy targetCost (gap <= 0) avoiding 2-cycle oscillation -> exact 13 shares, fee $0.26
      { id: "c5", action: "buy", conid: "e5", symbol: "GAIN2", mode: "targetCost", value: d("1.99"), price: d("2.00"), fractional: false },
      // 6) buy amount optimal in 1% cap segment -> 3499 shares @ $0.01 (gross $34.99 + fee $0.3499 <= $35.34)
      { id: "c6", action: "buy", isNewPosition: true, conid: "new:TINY", symbol: "TINY", mode: "amount", value: d("35.34"), price: d("0.01"), fractional: false },
      // 7) explicit null / negative fee still rejected for backward compatibility
      { id: "c7", action: "buy", conid: "e1", symbol: "PENNY1", mode: "shares", value: d("1"), price: d("1.00"), fee: null, fractional: false },
      { id: "c8", action: "buy", conid: "e1", symbol: "PENNY1", mode: "shares", value: d("1"), price: d("1.00"), fee: d("-1"), fractional: false },
    ],
  });

  assert.equal(formatDecimal(result.steps[0]!.deltaShares), "-36");
  assert.equal(formatDecimal(result.steps[0]!.fee), "0.35");
  assert.equal(formatDecimal(result.steps[0]!.afterUnitCost!), "0.99");

  assert.equal(formatDecimal(result.steps[1]!.deltaShares), "36");
  assert.equal(formatDecimal(result.steps[1]!.fee), "0.35");
  assert.equal(formatDecimal(result.steps[1]!.afterUnitCost!), "1.01");

  assert.match(result.steps[2]!.error!, /目标摊薄单价/);

  assert.equal(formatDecimal(result.steps[3]!.deltaShares), "10");
  assert.equal(formatDecimal(result.steps[3]!.fee), "0.2");
  assert.equal(formatDecimal(result.steps[3]!.afterUnitCost!), "1.99");

  assert.equal(formatDecimal(result.steps[4]!.deltaShares), "13");
  assert.equal(formatDecimal(result.steps[4]!.fee), "0.26");
  assert.ok(result.steps[4]!.afterUnitCost! <= d("1.99"));

  assert.equal(formatDecimal(result.steps[5]!.deltaShares), "3499");
  assert.equal(formatDecimal(result.steps[5]!.fee), "0.3499");

  assert.match(result.steps[6]!.error!, /预估佣金/);
  assert.match(result.steps[7]!.error!, /预估佣金/);
});

test("rebalance: narrow target spreads use the rounded order cap without per-share drift", () => {
  for (const [cost, price, target, fractional, expected] of [
    ["10.10005510", "0.10000049", "0.10100050", false, "1000"],
    ["10.10015", "0.10000049", "0.10100050", false, "19607"],
    ["11.100052", "0.10000050", "0.10100052", false, "66666667"],
    ["10.10005510", "0.10000049", "0.10100050", true, "998.52"],
  ] as const) {
    const result = simulateRebalancePlan({
      initialCash: ZERO,
      totalNav: null,
      holdings: [{ conid: "1", symbol: "TEST", quantity: d("100"), dilutedTotalCost: d(cost), markPrice: d(price) }],
      steps: [{ id: "buy", action: "buy", conid: "1", symbol: "TEST", mode: "targetCost",
        value: d(target), price: d(price), fractional }],
    });
    const step = result.steps[0]!;
    assert.equal(formatDecimal(step.deltaShares), expected, step.error ?? undefined);
    assert.equal(step.fee, estimateIbkrTieredFee(d(expected), d(price)));
  }
});
