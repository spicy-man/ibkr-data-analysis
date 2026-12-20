import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import type { TradeRecord } from "../../shared/src/types.ts";
import { computePortfolioCostBasis } from "../src/engine/costBasis.ts";
import { computeTargetCost, computeZeroCost, targetCostPriceMatrix, zeroCostPriceMatrix } from "../src/engine/zeroCost.ts";
import { divDecimal, parseDecimal as d } from "../src/money.ts";
import { parseFlexXmlFile } from "../src/parser/flexXml.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE_XML = path.join(__dirname, "fixtures", "sample_u1_u2.xml");
const ONE = d("1");

test("D > 0 减仓归零：支持 0.01 股与整股，取整方向保证 D' <= 0", () => {
  const exact = computeZeroCost({ quantity: d("100"), dilutedTotalCost: d("5000"), price: d("100") });
  assert.equal(exact.status, "sell");
  assert.equal(exact.targetShares, d("50"));
  assert.equal(exact.deltaShares, d("-50"));
  assert.equal(exact.resultingCost, d("0"));
  assert.equal(exact.cashFlow, d("5000"));

  // D / P = 100 / 30 = 3.3333... -> centi 卖出 3.34 股，whole 卖出 4 股
  const centi = computeZeroCost({ quantity: d("10"), dilutedTotalCost: d("100"), price: d("30"), unit: "centi" });
  assert.equal(centi.status, "sell");
  assert.equal(centi.deltaShares, d("-3.34"));
  assert.equal(centi.targetShares, d("6.66"));
  assert.equal(centi.resultingCost, d("-0.2"));
  assert.ok(centi.resultingCost !== null && centi.resultingCost <= 0n);

  const whole = computeZeroCost({ quantity: d("10"), dilutedTotalCost: d("100"), price: d("30"), unit: "whole" });
  assert.equal(whole.status, "sell");
  assert.equal(whole.deltaShares, d("-4"));
  assert.equal(whole.targetShares, d("6"));
  assert.equal(whole.resultingCost, d("-20"));
  assert.ok(whole.resultingCost !== null && whole.resultingCost <= 0n);
});

test("D > 0 碎股持仓向上取整触及总股数时封顶至清仓且 D' <= 0", () => {
  const res = computeZeroCost({ quantity: d("10.005"), dilutedTotalCost: d("100.04"), price: d("10"), unit: "centi" });
  assert.equal(res.status, "sell");
  assert.equal(res.deltaShares, d("-10.005"));
  assert.equal(res.targetShares, d("0"));
  assert.equal(res.resultingCost, d("-0.01"));
});

test("D < 0 加仓归零：向下取整保证 D' <= 0，余量不足最小单位时无需调整", () => {
  // |D| / P = 100 / 30 = 3.3333... -> centi 加仓 3.33 股，whole 加仓 3 股
  const centi = computeZeroCost({ quantity: d("10"), dilutedTotalCost: d("-100"), price: d("30"), unit: "centi" });
  assert.equal(centi.status, "buy");
  assert.equal(centi.deltaShares, d("3.33"));
  assert.equal(centi.targetShares, d("13.33"));
  assert.equal(centi.resultingCost, d("-0.1"));
  assert.equal(centi.cashFlow, d("-99.9"));
  assert.ok(centi.resultingCost !== null && centi.resultingCost <= 0n);

  const whole = computeZeroCost({ quantity: d("10"), dilutedTotalCost: d("-100"), price: d("30"), unit: "whole" });
  assert.equal(whole.status, "buy");
  assert.equal(whole.deltaShares, d("3"));
  assert.equal(whole.targetShares, d("13"));
  assert.equal(whole.resultingCost, d("-10"));
  assert.ok(whole.resultingCost !== null && whole.resultingCost <= 0n);

  const tiny = computeZeroCost({ quantity: d("10"), dilutedTotalCost: d("-0.05"), price: d("100"), unit: "centi" });
  assert.equal(tiny.status, "already_zero");
  assert.equal(tiny.deltaShares, d("0"));
  assert.equal(tiny.targetShares, d("10"));
  assert.equal(tiny.resultingCost, d("-0.05"));
});

test("D = 0、未回本、无现价、空仓与空头边界", () => {
  const zero = computeZeroCost({ quantity: d("25"), dilutedTotalCost: d("0"), price: d("50") });
  assert.equal(zero.status, "already_zero");
  assert.equal(zero.targetShares, d("25"));
  assert.equal(zero.deltaShares, d("0"));
  assert.equal(zero.resultingCost, d("0"));

  const underwater = computeZeroCost({ quantity: d("10"), dilutedTotalCost: d("1500"), price: d("100") });
  assert.equal(underwater.status, "unreachable");
  assert.equal(underwater.targetShares, null);

  assert.equal(computeZeroCost({ quantity: d("10"), dilutedTotalCost: d("500"), price: null }).status, "no_price");
  assert.equal(computeZeroCost({ quantity: d("10"), dilutedTotalCost: d("500"), price: d("0") }).status, "no_price");
  assert.equal(computeZeroCost({ quantity: d("0"), dilutedTotalCost: d("0"), price: d("100") }).status, "flat");
  assert.equal(computeZeroCost({ quantity: d("-10"), dilutedTotalCost: d("-500"), price: d("100") }).status, "short_unsupported");
});

test("价格敏感度矩阵生成 7 档且 0% 档与直接计算一致", () => {
  const input = { quantity: d("100"), dilutedTotalCost: d("5000"), price: d("100"), unit: "centi" as const };
  const matrix = zeroCostPriceMatrix(input);
  assert.equal(matrix.length, 7);
  const current = matrix.find((row) => row.delta === 0n);
  assert.ok(current);
  assert.deepEqual(current.result, computeZeroCost(input));
});

test("基于 U0000001 / U0000002 fixture 验证持仓表 zeroCostTarget 口径与重算 D' <= 0", () => {
  const report = parseFlexXmlFile(FIXTURE_XML);
  const summary = computePortfolioCostBasis(
    report.positions,
    report.trades,
    report.cashTransactions,
    "2025-01-01",
  );
  const nvda = summary.openPositions[0];
  assert.ok(nvda);
  assert.equal(nvda.underlyingSymbol, "NVDA");
  assert.equal(nvda.zeroCostTarget.status, "sell");
  assert.ok(nvda.zeroCostTarget.targetShares !== null);
  assert.ok(nvda.zeroCostTarget.deltaShares !== null);
  assert.ok(nvda.zeroCostTarget.resultingCost !== null);
  assert.ok(nvda.markPrice !== null);

  // 独立重算 D' = D - s * P，确认 <= 0 且在 0.01 * P 取整误差内
  const sellShares = -d(nvda.zeroCostTarget.deltaShares);
  const markPrice = d(nvda.markPrice);
  const recomputed = d(nvda.dilutedTotalCost) - divDecimal(sellShares * markPrice, ONE * ONE);
  assert.equal(recomputed, d(nvda.zeroCostTarget.resultingCost));
  assert.ok(recomputed <= 0n);
  assert.ok(-recomputed < divDecimal(d("0.01") * markPrice, ONE * ONE));

  // 已清仓标的为 flat
  const aapl = summary.closedOrOptionOnly[0];
  assert.ok(aapl);
  assert.equal(aapl.zeroCostTarget.status, "flat");

  // 负摊薄总成本场景：验证可加仓且重算 D' <= 0
  const hugeProfit: TradeRecord = {
    tradeId: "999998",
    accountId: "U0000001",
    tradeDate: "2025-03-25",
    settleDate: "2025-03-26",
    assetCategory: "OPT",
    conid: "799998",
    underlyingConid: "4815747",
    symbol: "NVDA 250325C100",
    underlyingSymbol: "NVDA",
    buySell: "BUY",
    openClose: "C",
    quantity: "1",
    tradePrice: "0",
    proceeds: "0",
    ibCommission: "0",
    fifoPnlRealized: "20000",
    notes: "C",
    transactionType: "ExchTrade",
    currency: "USD",
  };
  const negSummary = computePortfolioCostBasis(
    report.positions,
    [...report.trades, hugeProfit],
    report.cashTransactions,
    "2025-01-01",
  );
  const negNvda = negSummary.openPositions[0];
  assert.ok(negNvda);
  assert.equal(negNvda.zeroCostTarget.status, "buy");
  assert.ok(negNvda.zeroCostTarget.deltaShares !== null && negNvda.zeroCostTarget.resultingCost !== null);
  const buyShares = d(negNvda.zeroCostTarget.deltaShares);
  const recomputedBuy = d(negNvda.dilutedTotalCost) + divDecimal(buyShares * markPrice, ONE * ONE);
  assert.equal(recomputedBuy, d(negNvda.zeroCostTarget.resultingCost));
  assert.ok(recomputedBuy <= 0n);
  assert.ok(-recomputedBuy < divDecimal(d("0.01") * markPrice, ONE * ONE));
});

test("目标成本保留：支持非零目标单价（减仓压低、浮盈加仓至目标、低位补仓摊薄）", () => {
  // 1) T < P 且当前单价 > T：N=100, D=10000 ($100), P=$150, T=$50 -> 卖 50 股，留 50 股，单价恰好 $50
  const sellToTarget = computeTargetCost({
    quantity: d("100"),
    dilutedTotalCost: d("10000"),
    price: d("150"),
    targetUnitCost: d("50"),
  });
  assert.equal(sellToTarget.status, "sell");
  assert.equal(sellToTarget.deltaShares, d("-50"));
  assert.equal(sellToTarget.targetShares, d("50"));
  assert.equal(sellToTarget.resultingCost, d("2500"));

  // 2) T < P 且当前单价 < T：N=100, D=2000 ($20), P=$150, T=$50 -> 可加 30 股，留 130 股，单价恰好 $50
  const buyUpToTarget = computeTargetCost({
    quantity: d("100"),
    dilutedTotalCost: d("2000"),
    price: d("150"),
    targetUnitCost: d("50"),
  });
  assert.equal(buyUpToTarget.status, "buy");
  assert.equal(buyUpToTarget.deltaShares, d("30"));
  assert.equal(buyUpToTarget.targetShares, d("130"));
  assert.equal(buyUpToTarget.resultingCost, d("6500"));

  // 3) T > P 且当前单价 > T（低位补仓）：N=100, D=10000 ($100), P=$60, T=$80 -> 买 100 股，留 200 股，单价 $80
  const avgDown = computeTargetCost({
    quantity: d("100"),
    dilutedTotalCost: d("10000"),
    price: d("60"),
    targetUnitCost: d("80"),
  });
  assert.equal(avgDown.status, "buy");
  assert.equal(avgDown.deltaShares, d("100"));
  assert.equal(avgDown.targetShares, d("200"));
  assert.equal(avgDown.resultingCost, d("16000"));

  // 4) T = P 且当前单价 > T：不可达
  assert.equal(
    computeTargetCost({ quantity: d("100"), dilutedTotalCost: d("10000"), price: d("80"), targetUnitCost: d("80") }).status,
    "unreachable",
  );

  // 5) 非零目标下已达标（D/N <= T 且 P < T）：无需调整
  assert.equal(
    computeTargetCost({ quantity: d("100"), dilutedTotalCost: d("7000"), price: d("60"), targetUnitCost: d("80") }).status,
    "already_zero",
  );

  // 6) targetCostPriceMatrix 7 档与 0% 档一致
  const m = targetCostPriceMatrix({
    quantity: d("100"),
    dilutedTotalCost: d("10000"),
    price: d("150"),
    targetUnitCost: d("50"),
  });
  assert.equal(m.length, 7);
  assert.deepEqual(m.find((r) => r.delta === 0n)?.result, sellToTarget);

  // 7) 8 位小数边界舍入校核：确保调整后单价严格 <= targetUnitCost
  const sellEdge = computeTargetCost({
    quantity: d("0.05"),
    dilutedTotalCost: d("5.05000002"),
    price: d("105.00000040"),
    targetUnitCost: d("100.00000040"),
    unit: "centi",
  });
  assert.equal(sellEdge.status, "sell");
  assert.ok(sellEdge.targetShares !== null && sellEdge.resultingCost !== null);
  assert.ok(sellEdge.resultingCost * ONE <= d("100.00000040") * sellEdge.targetShares);

  const buyEdge = computeTargetCost({
    quantity: d("0.04"),
    dilutedTotalCost: d("3.95000002"),
    price: d("105.00000050"),
    targetUnitCost: d("100.00000050"),
    unit: "centi",
  });
  assert.ok(buyEdge.targetShares !== null && buyEdge.resultingCost !== null);
  assert.ok(buyEdge.resultingCost * ONE <= d("100.00000050") * buyEdge.targetShares);
});
