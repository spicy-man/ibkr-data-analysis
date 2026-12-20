import { divDecimal, parseDecimal, ZERO, type ScaledDecimal } from "../money.ts";

const ONE = parseDecimal("1");
const CENTI = parseDecimal("0.01");
const IBKR_TIERED_RATE = parseDecimal("0.0035");
const IBKR_TIERED_MIN_FEE = parseDecimal("0.35");
const IBKR_TIERED_MAX_RATE = parseDecimal("0.01");

/** Estimate IBKR US Tiered stock commission: min(max(shares * $0.0035, $0.35), gross * 1%). */
export function estimateIbkrTieredFee(shares: ScaledDecimal, price: ScaledDecimal): ScaledDecimal {
  if (shares <= ZERO || price <= ZERO) return ZERO;
  const gross = divDecimal(shares * price, ONE * ONE);
  if (gross <= ZERO) return ZERO;
  const perShare = divDecimal(shares * IBKR_TIERED_RATE, ONE * ONE);
  const floored = perShare > IBKR_TIERED_MIN_FEE ? perShare : IBKR_TIERED_MIN_FEE;
  const cap = divDecimal(gross * IBKR_TIERED_MAX_RATE, ONE * ONE);
  return floored < cap ? floored : cap;
}

export type RebalanceAction = "sell" | "buy";
export type RebalanceStepMode = "shares" | "amount" | "targetCost";

export interface RebalanceHoldingInput {
  readonly conid: string;
  readonly symbol: string;
  readonly quantity: ScaledDecimal;
  readonly dilutedTotalCost: ScaledDecimal;
  readonly markPrice: ScaledDecimal | null;
}

export interface RebalanceStepInput {
  readonly id: string;
  readonly action: RebalanceAction;
  readonly isNewPosition?: boolean;
  readonly conid: string;
  readonly symbol: string;
  readonly mode: RebalanceStepMode;
  readonly value: ScaledDecimal | null;
  readonly price: ScaledDecimal | null;
  /** Omit (undefined) to auto-estimate via IBKR US Tiered fee schedule; pass explicit value to override. */
  readonly fee?: ScaledDecimal | null;
  readonly fractional: boolean;
  readonly note?: string;
}

export interface RebalancePlanInput {
  readonly initialCash: ScaledDecimal;
  readonly totalNav: ScaledDecimal | null;
  /** Optional market value of non-long holdings (e.g. short/option) to align total exposure with dashboard. */
  readonly otherMarketValue?: ScaledDecimal;
  readonly holdings: readonly RebalanceHoldingInput[];
  readonly steps: readonly RebalanceStepInput[];
}

export interface RebalanceStepResult {
  readonly id: string;
  readonly index: number;
  readonly action: RebalanceAction;
  readonly isNewPosition: boolean;
  readonly conid: string;
  readonly symbol: string;
  readonly mode: RebalanceStepMode;
  readonly price: ScaledDecimal;
  readonly fee: ScaledDecimal;
  readonly note: string;
  readonly error: string | null;
  readonly beforeQty: ScaledDecimal;
  readonly afterQty: ScaledDecimal;
  readonly deltaShares: ScaledDecimal;
  readonly beforeCost: ScaledDecimal;
  readonly afterCost: ScaledDecimal;
  readonly beforeUnitCost: ScaledDecimal | null;
  readonly afterUnitCost: ScaledDecimal | null;
  readonly grossAmount: ScaledDecimal;
  /** Positive for cash inflow (sell), negative for cash outflow (buy). */
  readonly cashFlow: ScaledDecimal;
  readonly cashPoolAfter: ScaledDecimal;
}

export interface RebalancePositionComparison {
  readonly conid: string;
  readonly symbol: string;
  readonly isNewPosition: boolean;
  readonly touched: boolean;
  readonly beforeQty: ScaledDecimal;
  readonly afterQty: ScaledDecimal;
  readonly deltaQty: ScaledDecimal;
  readonly beforeCost: ScaledDecimal;
  readonly afterCost: ScaledDecimal;
  readonly beforeUnitCost: ScaledDecimal | null;
  readonly afterUnitCost: ScaledDecimal | null;
  readonly unitCostDelta: ScaledDecimal | null;
  readonly referencePrice: ScaledDecimal | null;
  readonly beforeMarketValue: ScaledDecimal;
  readonly afterMarketValue: ScaledDecimal;
  readonly beforeRecoveryPercent: ScaledDecimal | null;
  readonly afterRecoveryPercent: ScaledDecimal | null;
  readonly beforeNavWeightPercent: ScaledDecimal | null;
  readonly afterNavWeightPercent: ScaledDecimal | null;
}

export interface RebalanceFlowNode {
  readonly kind: "cash" | "sell" | "buy" | "deficit" | "remaining";
  readonly id: string;
  readonly label: string;
  readonly amount: ScaledDecimal;
  readonly shares: ScaledDecimal | null;
  readonly beforeUnitCost: ScaledDecimal | null;
  readonly afterUnitCost: ScaledDecimal | null;
  readonly beforeRecoveryPercent: ScaledDecimal | null;
  readonly afterRecoveryPercent: ScaledDecimal | null;
  readonly beforeNavWeightPercent: ScaledDecimal | null;
  readonly afterNavWeightPercent: ScaledDecimal | null;
  readonly isNewPosition?: boolean;
}

export interface RebalanceCashSummary {
  readonly initialCash: ScaledDecimal;
  readonly totalReleased: ScaledDecimal;
  readonly totalDeployed: ScaledDecimal;
  readonly totalFees: ScaledDecimal;
  readonly endingCash: ScaledDecimal;
  readonly peakDeficit: ScaledDecimal;
  readonly availableFunding: ScaledDecimal;
  readonly utilizationPercent: ScaledDecimal | null;
}

export interface RebalancePlanResult {
  readonly steps: readonly RebalanceStepResult[];
  readonly validStepCount: number;
  readonly errorStepCount: number;
  readonly cash: RebalanceCashSummary;
  readonly positions: readonly RebalancePositionComparison[];
  readonly flowSources: readonly RebalanceFlowNode[];
  readonly flowTargets: readonly RebalanceFlowNode[];
  readonly totalFlowVolume: ScaledDecimal;
  readonly totalNav: ScaledDecimal | null;
  readonly totalBeforeMarketValue: ScaledDecimal;
  readonly totalAfterMarketValue: ScaledDecimal;
  readonly marketValueDelta: ScaledDecimal;
  readonly beforeNavWeightPercent: ScaledDecimal | null;
  readonly afterNavWeightPercent: ScaledDecimal | null;
  readonly beforeLeverage: ScaledDecimal | null;
  readonly afterLeverage: ScaledDecimal | null;
  readonly leverageDelta: ScaledDecimal | null;
  readonly totalBeforeDilutedCost: ScaledDecimal;
  readonly totalAfterDilutedCost: ScaledDecimal;
}

interface MutablePosition {
  readonly conid: string;
  readonly symbol: string;
  readonly isNewPosition: boolean;
  readonly initialQty: ScaledDecimal;
  readonly initialCost: ScaledDecimal;
  readonly initialMarkPrice: ScaledDecimal | null;
  qty: ScaledDecimal;
  cost: ScaledDecimal;
  lastPrice: ScaledDecimal | null;
  touched: boolean;
  soldShares: ScaledDecimal;
  soldProceedsNet: ScaledDecimal;
  boughtShares: ScaledDecimal;
  boughtOutlayTotal: ScaledDecimal;
}

interface ValidatedStep {
  readonly action: RebalanceAction;
  readonly mode: RebalanceStepMode;
  readonly value: ScaledDecimal;
  readonly price: ScaledDecimal;
  readonly fee: ScaledDecimal;
  readonly fractional: boolean;
}

function unitCostOf(cost: ScaledDecimal, qty: ScaledDecimal): ScaledDecimal | null {
  return qty > ZERO ? divDecimal(cost, qty) : null;
}

/** Required rally percentage from reference market value to break even on diluted cost (0 when already profitable). */
function recoveryPercentOf(cost: ScaledDecimal, marketValue: ScaledDecimal, qty: ScaledDecimal): ScaledDecimal | null {
  if (qty <= ZERO || marketValue <= ZERO) return null;
  if (cost <= marketValue) return ZERO;
  return divDecimal((cost - marketValue) * 100n, marketValue);
}

function makeErrorStep(
  step: RebalanceStepInput,
  index: number,
  pos: Pick<MutablePosition, "isNewPosition" | "qty" | "cost">,
  cashPool: ScaledDecimal,
  error: string,
): RebalanceStepResult {
  const unit = unitCostOf(pos.cost, pos.qty);
  return {
    id: step.id,
    index,
    action: step.action,
    isNewPosition: pos.isNewPosition,
    conid: step.conid,
    symbol: step.symbol.trim().toUpperCase(),
    mode: step.mode,
    price: step.price ?? ZERO,
    fee: step.fee ?? ZERO,
    note: step.note?.trim() ?? "",
    error,
    beforeQty: pos.qty,
    afterQty: pos.qty,
    deltaShares: ZERO,
    beforeCost: pos.cost,
    afterCost: pos.cost,
    beforeUnitCost: unit,
    afterUnitCost: unit,
    grossAmount: ZERO,
    cashFlow: ZERO,
    cashPoolAfter: cashPool,
  };
}

function computeSellShares(
  pos: Pick<MutablePosition, "qty" | "cost">,
  step: ValidatedStep,
  unitStep: ScaledDecimal,
): { shares: ScaledDecimal } | { error: string } {
  if (pos.qty <= ZERO) {
    return { error: "当前无可卖持仓" };
  }

  if (step.mode === "shares") {
    if (step.value <= ZERO) return { error: "卖出股数须大于 0" };
    if (!step.fractional && step.value % ONE !== ZERO) {
      return { error: "请输入整数股，或开启碎股" };
    }
    if (step.value > pos.qty) {
      return { error: "卖出股数超过当前可用持仓" };
    }
    return { shares: step.value };
  }

  if (step.mode === "amount") {
    if (step.value <= ZERO) return { error: "目标卖出金额须大于 0" };
    const shares = ((step.value * ONE) / (step.price * unitStep)) * unitStep;
    if (shares <= ZERO) {
      return { error: "卖出金额不足最小交易单位" };
    }
    if (shares > pos.qty) {
      return { error: "按该金额计算需卖出股数超过当前可用持仓" };
    }
    return { shares };
  }

  // mode === "targetCost": sell at price P to bring diluted unit cost down to <= target T.
  // D - (S * P - fee) <= T * (N - S)  =>  S * (P - T) >= D - T * N + fee
  const target = step.value;
  const gap = pos.cost * ONE - target * pos.qty;
  if (gap <= ZERO) {
    return { error: "当前摊薄单价已低于或等于目标价，无需卖出" };
  }
  if (step.price <= target) {
    return { error: "卖出价须高于目标摊薄单价才能通过减仓摊薄成本" };
  }

  const spread = step.price - target;
  const denom = unitStep * spread;
  const required = gap + step.fee * ONE;
  const stepsToSell = (required + denom - 1n) / denom;
  let sellShares = stepsToSell * unitStep;

  const checkReachable = (candidate: ScaledDecimal): { shares: ScaledDecimal } | { error: string } => {
    if (candidate > pos.qty) {
      return { error: "即使清仓也无法将摊薄单价降至目标价" };
    }
    const gross = divDecimal(candidate * step.price, ONE * ONE);
    if (gross < step.fee) {
      return { error: "成交额不足以覆盖佣金" };
    }
    const afterQty = pos.qty - candidate;
    const afterCost = pos.cost - (gross - step.fee);
    if (afterQty === ZERO) {
      // Allow full exit only for zero-cost target when total proceeds cover cost + fee.
      if (target === ZERO && afterCost <= ZERO) {
        return { shares: candidate };
      }
      return { error: "需清仓才能达到目标价，无剩余股数" };
    }
    return { shares: candidate };
  };

  let checked = checkReachable(sellShares);
  if ("error" in checked) return checked;

  // Bounded refinement against divDecimal half-ULP rounding even at tiny spreads.
  for (let iter = 0; iter < 8; iter += 1) {
    const gross = divDecimal(sellShares * step.price, ONE * ONE);
    const afterQty = pos.qty - sellShares;
    const afterCost = pos.cost - (gross - step.fee);
    if (afterQty === ZERO || afterCost * ONE <= target * afterQty) {
      return { shares: sellShares };
    }
    sellShares += unitStep;
    checked = checkReachable(sellShares);
    if ("error" in checked) return checked;
  }

  const finalGross = divDecimal(sellShares * step.price, ONE * ONE);
  const finalQty = pos.qty - sellShares;
  const finalCost = pos.cost - (finalGross - step.fee);
  if (finalQty > ZERO && finalCost * ONE > target * finalQty) {
    return { error: "无法在可用持仓内精确达到目标摊薄价" };
  }
  return { shares: sellShares };
}

function computeBuyShares(
  pos: Pick<MutablePosition, "qty" | "cost">,
  step: ValidatedStep,
  unitStep: ScaledDecimal,
): { shares: ScaledDecimal } | { error: string } {
  if (step.mode === "shares") {
    if (step.value <= ZERO) return { error: "买入股数须大于 0" };
    if (!step.fractional && step.value % ONE !== ZERO) {
      return { error: "请输入整数股，或开启碎股" };
    }
    return { shares: step.value };
  }

  if (step.mode === "amount") {
    if (step.value <= ZERO) return { error: "投入预算须大于 0" };
    if (step.value <= step.fee) return { error: "投入预算须大于佣金" };
    const shares = (((step.value - step.fee) * ONE) / (step.price * unitStep)) * unitStep;
    if (shares <= ZERO) {
      return { error: "预算不足，无法买入最小交易单位" };
    }
    return { shares };
  }

  // mode === "targetCost"
  if (pos.qty <= ZERO) {
    return { error: "新建仓标的请按股数或预算金额买入" };
  }

  const target = step.value;
  const gap = pos.cost * ONE - target * pos.qty;

  if (gap > ZERO) {
    // Current unit cost > target: average down by buying at P < T.
    if (step.price >= target) {
      return { error: "买入价须低于目标摊薄单价才能向下摊薄" };
    }
    const spread = target - step.price;
    const denom = unitStep * spread;
    const required = gap + step.fee * ONE;
    const stepsToBuy = (required + denom - 1n) / denom;
    let buyShares = stepsToBuy * unitStep;
    for (let iter = 0; iter < 8; iter += 1) {
      const gross = divDecimal(buyShares * step.price, ONE * ONE);
      const afterCost = pos.cost + gross + step.fee;
      const afterQty = pos.qty + buyShares;
      if (afterCost * ONE <= target * afterQty) {
        return { shares: buyShares };
      }
      buyShares += unitStep;
    }
    return { shares: buyShares };
  }

  // Current unit cost <= target: if P > T, compute max shares buyable without exceeding T.
  if (step.price <= target) {
    return { error: "当前摊薄单价与买入价均不高于目标价，请改用股数或预算买入" };
  }
  const absGap = -gap;
  if (absGap <= step.fee * ONE) {
    return { error: "当前已接近目标摊薄单价，无额外加仓空间" };
  }
  const spread = step.price - target;
  const denom = unitStep * spread;
  const stepsToBuy = (absGap - step.fee * ONE) / denom;
  let buyShares = stepsToBuy * unitStep;
  if (buyShares <= ZERO) {
    return { error: "当前已接近目标摊薄单价，无额外加仓空间" };
  }
  for (let iter = 0; iter < 8; iter += 1) {
    const gross = divDecimal(buyShares * step.price, ONE * ONE);
    const afterCost = pos.cost + gross + step.fee;
    const afterQty = pos.qty + buyShares;
    if (afterCost * ONE <= target * afterQty) {
      return { shares: buyShares };
    }
    buyShares -= unitStep;
    if (buyShares <= ZERO) {
      return { error: "当前已接近目标摊薄单价，无额外加仓空间" };
    }
  }
  return { shares: buyShares };
}

function solveAutoBuyAmount(
  budget: ScaledDecimal,
  price: ScaledDecimal,
  unitStep: ScaledDecimal,
): { shares: ScaledDecimal; fee: ScaledDecimal } | { error: string } {
  if (budget <= ZERO) return { error: "投入预算须大于 0" };
  let hi = (budget * ONE) / (price * unitStep);
  if (hi <= ZERO) return { error: "预算不足，无法买入最小交易单位" };

  let lo = 0n;
  while (lo < hi) {
    const mid = (lo + hi + 1n) / 2n;
    const shares = mid * unitStep;
    const gross = divDecimal(shares * price, ONE * ONE);
    const fee = estimateIbkrTieredFee(shares, price);
    if (gross + fee <= budget) {
      lo = mid;
    } else {
      hi = mid - 1n;
    }
  }
  if (lo <= ZERO) return { error: "预算不足，无法买入最小交易单位" };
  const shares = lo * unitStep;
  return { shares, fee: estimateIbkrTieredFee(shares, price) };
}

function solveAutoBuyAboveTarget(
  pos: Pick<MutablePosition, "qty" | "cost">,
  target: ScaledDecimal,
  price: ScaledDecimal,
  unitStep: ScaledDecimal,
): { shares: ScaledDecimal; fee: ScaledDecimal } | { error: string } {
  if (price <= target) {
    return { error: "当前摊薄单价与买入价均不高于目标价，请改用股数或预算买入" };
  }
  const absGap = target * pos.qty - pos.cost * ONE;
  const spread = price - target;
  let hi = absGap / (unitStep * spread);
  if (hi <= ZERO) {
    return { error: "当前已接近目标摊薄单价，无额外加仓空间" };
  }

  let lo = 0n;
  while (lo < hi) {
    const mid = (lo + hi + 1n) / 2n;
    const shares = mid * unitStep;
    const gross = divDecimal(shares * price, ONE * ONE);
    const fee = estimateIbkrTieredFee(shares, price);
    const afterCost = pos.cost + gross + fee;
    const afterQty = pos.qty + shares;
    if (afterCost * ONE <= target * afterQty) {
      lo = mid;
    } else {
      hi = mid - 1n;
    }
  }
  if (lo <= ZERO) {
    return { error: "当前已接近目标摊薄单价，无额外加仓空间" };
  }
  const shares = lo * unitStep;
  return { shares, fee: estimateIbkrTieredFee(shares, price) };
}

function solveAutoTargetMinShares(
  pos: Pick<MutablePosition, "qty" | "cost">,
  action: RebalanceAction,
  target: ScaledDecimal,
  price: ScaledDecimal,
  unitStep: ScaledDecimal,
): { shares: ScaledDecimal; fee: ScaledDecimal } | { error: string } {
  const isSell = action === "sell";
  if (pos.qty <= ZERO) {
    return { error: isSell ? "当前无可卖持仓" : "新建仓标的请按股数或预算金额买入" };
  }
  const gap = pos.cost * ONE - target * pos.qty;
  if (isSell) {
    if (gap <= ZERO) return { error: "当前摊薄单价已低于或等于目标价，无需卖出" };
    if (price <= target) return { error: "卖出价须高于目标摊薄单价才能通过减仓摊薄成本" };
  } else {
    if (gap <= ZERO) return solveAutoBuyAboveTarget(pos, target, price, unitStep);
    if (price >= target) return { error: "买入价须低于目标摊薄单价才能向下摊薄" };
  }

  const isFeasible = (shares: ScaledDecimal): boolean => {
    if (shares <= ZERO) return false;
    if (isSell && shares > pos.qty) return false;
    const gross = divDecimal(shares * price, ONE * ONE);
    const fee = estimateIbkrTieredFee(shares, price);
    if (isSell) {
      if (gross < fee) return false;
      const afterQty = pos.qty - shares;
      const afterCost = pos.cost - (gross - fee);
      return afterQty === ZERO ? target === ZERO && afterCost <= ZERO : afterCost * ONE <= target * afterQty;
    }
    const afterQty = pos.qty + shares;
    const afterCost = pos.cost + gross + fee;
    return afterCost * ONE <= target * afterQty;
  };

  const spread = isSell ? price - target : target - price;
  // For each fractional remainder, adding a whole share increases rounded
  // gross by exactly price. The fee budget therefore grows by spread.
  // This bounds the search to one remainder for whole shares, 100 for cents.
  const firstOffset = (shortfall: bigint, gain: bigint): bigint | null =>
    shortfall <= ZERO ? ZERO : gain > ZERO ? (shortfall + gain - 1n) / gain : null;
  let best: ScaledDecimal | null = null;
  for (let base = unitStep; base <= ONE; base += unitStep) {
    if (isSell && base > pos.qty) break;
    const gross = divDecimal(base * price, ONE * ONE);
    const margin = (isSell ? gross * ONE : -gross * ONE) + (isSell ? -target : target) * base - gap;
    // Floor toward negative infinity: commission is payable in whole scaled units.
    const budget = margin >= ZERO ? margin / ONE : -((-margin + ONE - 1n) / ONE);
    const perShare = divDecimal(base * IBKR_TIERED_RATE, ONE * ONE);

    // min(cap, max(minimum, perShare)) fits if either branch fits.
    // For nonnegative gross, round(gross * rate / ONE) <= budget iff
    // gross * rate + ONE/2 < (budget + 1) * ONE.
    const capOffset = firstOffset(
      gross * IBKR_TIERED_MAX_RATE + ONE / 2n + 1n - (budget + 1n) * ONE,
      spread * ONE - price * IBKR_TIERED_MAX_RATE,
    );
    const minimumOffset = firstOffset(IBKR_TIERED_MIN_FEE - budget, spread);
    const rateOffset = firstOffset(perShare - budget, spread - IBKR_TIERED_RATE);
    const regularOffset = minimumOffset === null || rateOffset === null
      ? null : minimumOffset > rateOffset ? minimumOffset : rateOffset;

    for (const offset of [capOffset, regularOffset]) {
      if (offset === null) continue;
      const shares = base + offset * ONE;
      if ((best === null || shares < best) && isFeasible(shares)) best = shares;
    }
  }
  if (best !== null) return { shares: best, fee: estimateIbkrTieredFee(best, price) };

  if (isSell) {
    const fullGross = divDecimal(pos.qty * price, ONE * ONE);
    const fullFee = estimateIbkrTieredFee(pos.qty, price);
    const fullAfterCost = pos.cost - (fullGross - fullFee);
    if (fullGross >= fullFee && fullAfterCost <= ZERO && target !== ZERO) {
      return { error: "需清仓才能达到目标价，无剩余股数" };
    }
    return { error: "即使清仓也无法将摊薄单价降至目标价" };
  }
  return { error: "含预估佣金后无法通过该买入价达到目标摊薄单价" };
}

function resolveAutoFeeStep(
  pos: Pick<MutablePosition, "qty" | "cost">,
  step: Omit<ValidatedStep, "fee">,
  unitStep: ScaledDecimal,
): { shares: ScaledDecimal; fee: ScaledDecimal } | { error: string } {
  if (step.action === "buy" && step.mode === "amount") {
    return solveAutoBuyAmount(step.value, step.price, unitStep);
  }
  if (step.mode === "targetCost") {
    return solveAutoTargetMinShares(pos, step.action, step.value, step.price, unitStep);
  }
  const computed =
    step.action === "sell"
      ? computeSellShares(pos, { ...step, fee: ZERO }, unitStep)
      : computeBuyShares(pos, { ...step, fee: ZERO }, unitStep);
  if ("error" in computed) return computed;
  return { shares: computed.shares, fee: estimateIbkrTieredFee(computed.shares, step.price) };
}

export function simulateRebalancePlan(input: RebalancePlanInput): RebalancePlanResult {
  const initialCash = input.initialCash < ZERO ? ZERO : input.initialCash;
  const positionsMap = new Map<string, MutablePosition>();

  for (const h of input.holdings) {
    if (h.quantity <= ZERO) continue;
    positionsMap.set(h.conid, {
      conid: h.conid,
      symbol: h.symbol,
      isNewPosition: false,
      initialQty: h.quantity,
      initialCost: h.dilutedTotalCost,
      initialMarkPrice: h.markPrice,
      qty: h.quantity,
      cost: h.dilutedTotalCost,
      lastPrice: h.markPrice,
      touched: false,
      soldShares: ZERO,
      soldProceedsNet: ZERO,
      boughtShares: ZERO,
      boughtOutlayTotal: ZERO,
    });
  }

  let cashPool = initialCash;
  let totalReleased = ZERO;
  let totalDeployed = ZERO;
  let totalFees = ZERO;
  let minCashBalance = initialCash;
  let validStepCount = 0;
  let errorStepCount = 0;
  const stepResults: RebalanceStepResult[] = [];

  for (let i = 0; i < input.steps.length; i += 1) {
    const step = input.steps[i]!;
    const symbol = step.symbol.trim().toUpperCase();
    const existingPos = positionsMap.get(step.conid);
    const snapshotForError = existingPos ?? {
      isNewPosition: Boolean(step.isNewPosition),
      qty: ZERO,
      cost: ZERO,
    };

    if (!step.isNewPosition && !existingPos) {
      errorStepCount += 1;
      stepResults.push(
        makeErrorStep(
          step,
          i,
          snapshotForError,
          cashPool,
          "该标的已不在当前多头持仓中，请重新选择或切换为新建仓",
        ),
      );
      continue;
    }

    if (!symbol) {
      errorStepCount += 1;
      stepResults.push(makeErrorStep(step, i, snapshotForError, cashPool, "请填写标的代码"));
      continue;
    }
    if (step.price === null || step.price <= ZERO) {
      errorStepCount += 1;
      stepResults.push(makeErrorStep(step, i, snapshotForError, cashPool, "请输入大于 0 的计划成交价"));
      continue;
    }
    const autoFee = step.fee === undefined;
    if (!autoFee && (step.fee === null || step.fee < ZERO)) {
      errorStepCount += 1;
      stepResults.push(makeErrorStep(step, i, snapshotForError, cashPool, "请输入非负预估佣金"));
      continue;
    }
    if (step.value === null) {
      errorStepCount += 1;
      stepResults.push(makeErrorStep(step, i, snapshotForError, cashPool, "请输入有效推演数值"));
      continue;
    }

    const unitStep = step.fractional ? CENTI : ONE;
    const resolved = autoFee
      ? resolveAutoFeeStep(
          snapshotForError,
          {
            action: step.action,
            mode: step.mode,
            value: step.value,
            price: step.price,
            fractional: step.fractional,
          },
          unitStep,
        )
      : (() => {
          const explicitFee = step.fee!;
          const computed =
            step.action === "sell"
              ? computeSellShares(
                  snapshotForError,
                  {
                    action: step.action,
                    mode: step.mode,
                    value: step.value,
                    price: step.price,
                    fee: explicitFee,
                    fractional: step.fractional,
                  },
                  unitStep,
                )
              : computeBuyShares(
                  snapshotForError,
                  {
                    action: step.action,
                    mode: step.mode,
                    value: step.value,
                    price: step.price,
                    fee: explicitFee,
                    fractional: step.fractional,
                  },
                  unitStep,
                );
          return "error" in computed ? computed : { shares: computed.shares, fee: explicitFee };
        })();

    if ("error" in resolved) {
      errorStepCount += 1;
      stepResults.push(makeErrorStep(step, i, snapshotForError, cashPool, resolved.error));
      continue;
    }

    const validated: ValidatedStep = {
      action: step.action,
      mode: step.mode,
      value: step.value,
      price: step.price,
      fee: resolved.fee,
      fractional: step.fractional,
    };

    const shares = resolved.shares;
    const grossAmount = divDecimal(shares * validated.price, ONE * ONE);
    if (step.action === "sell" && grossAmount < validated.fee) {
      errorStepCount += 1;
      stepResults.push(makeErrorStep(step, i, snapshotForError, cashPool, "成交额不足以覆盖佣金"));
      continue;
    }

    let pos = existingPos;
    if (!pos) {
      pos = {
        conid: step.conid,
        symbol,
        isNewPosition: true,
        initialQty: ZERO,
        initialCost: ZERO,
        initialMarkPrice: validated.price,
        qty: ZERO,
        cost: ZERO,
        lastPrice: validated.price,
        touched: false,
        soldShares: ZERO,
        soldProceedsNet: ZERO,
        boughtShares: ZERO,
        boughtOutlayTotal: ZERO,
      };
      positionsMap.set(step.conid, pos);
    }

    const beforeQty = pos.qty;
    const beforeCost = pos.cost;
    const beforeUnitCost = unitCostOf(beforeCost, beforeQty);

    const deltaShares = step.action === "sell" ? -shares : shares;
    const cashFlow =
      step.action === "sell" ? grossAmount - validated.fee : -(grossAmount + validated.fee);
    const afterQty = beforeQty + deltaShares;
    const afterCost = beforeCost - cashFlow;
    const afterUnitCost = unitCostOf(afterCost, afterQty);

    pos.qty = afterQty;
    pos.cost = afterCost;
    pos.lastPrice = validated.price;
    pos.touched = true;
    if (step.action === "sell") {
      pos.soldShares += shares;
      pos.soldProceedsNet += cashFlow;
      totalReleased += cashFlow;
    } else {
      pos.boughtShares += shares;
      pos.boughtOutlayTotal += grossAmount + validated.fee;
      totalDeployed += grossAmount + validated.fee;
    }

    cashPool += cashFlow;
    totalFees += validated.fee;
    if (cashPool < minCashBalance) {
      minCashBalance = cashPool;
    }
    validStepCount += 1;

    stepResults.push({
      id: step.id,
      index: i,
      action: step.action,
      isNewPosition: pos.isNewPosition,
      conid: step.conid,
      symbol,
      mode: step.mode,
      price: validated.price,
      fee: validated.fee,
      note: step.note?.trim() ?? "",
      error: null,
      beforeQty,
      afterQty,
      deltaShares,
      beforeCost,
      afterCost,
      beforeUnitCost,
      afterUnitCost,
      grossAmount,
      cashFlow,
      cashPoolAfter: cashPool,
    });
  }

  const totalNav = input.totalNav !== null && input.totalNav > ZERO ? input.totalNav : null;
  const otherMarketValue = input.otherMarketValue ?? ZERO;
  const positions: RebalancePositionComparison[] = [];
  let totalBeforeMarketValue = otherMarketValue;
  let totalAfterMarketValue = otherMarketValue;
  let totalBeforeDilutedCost = ZERO;
  let totalAfterDilutedCost = ZERO;

  for (const pos of positionsMap.values()) {
    const beforeUnitCost = unitCostOf(pos.initialCost, pos.initialQty);
    const afterUnitCost = unitCostOf(pos.cost, pos.qty);
    const unitCostDelta =
      beforeUnitCost !== null && afterUnitCost !== null ? afterUnitCost - beforeUnitCost : null;
    const referencePrice = pos.lastPrice ?? pos.initialMarkPrice;
    const beforeMark = pos.initialMarkPrice ?? referencePrice;
    const beforeMarketValue =
      beforeMark !== null && pos.initialQty > ZERO
        ? divDecimal(pos.initialQty * beforeMark, ONE * ONE)
        : ZERO;
    const afterMarketValue =
      referencePrice !== null && pos.qty > ZERO
        ? divDecimal(pos.qty * referencePrice, ONE * ONE)
        : ZERO;
    // Compare before vs after breakeven rally against the same referencePrice (planned price if touched, else markPrice).
    const beforeRefMarketValue =
      referencePrice !== null && pos.initialQty > ZERO
        ? divDecimal(pos.initialQty * referencePrice, ONE * ONE)
        : beforeMarketValue;
    const beforeRecoveryPercent = recoveryPercentOf(pos.initialCost, beforeRefMarketValue, pos.initialQty);
    const afterRecoveryPercent = recoveryPercentOf(pos.cost, afterMarketValue, pos.qty);

    totalBeforeMarketValue += beforeMarketValue;
    totalAfterMarketValue += afterMarketValue;
    totalBeforeDilutedCost += pos.initialCost;
    totalAfterDilutedCost += pos.cost;

    const beforeNavWeightPercent =
      totalNav !== null ? divDecimal(beforeMarketValue * 100n, totalNav) : null;
    const afterNavWeightPercent =
      totalNav !== null ? divDecimal(afterMarketValue * 100n, totalNav) : null;

    positions.push({
      conid: pos.conid,
      symbol: pos.symbol,
      isNewPosition: pos.isNewPosition,
      touched: pos.touched,
      beforeQty: pos.initialQty,
      afterQty: pos.qty,
      deltaQty: pos.qty - pos.initialQty,
      beforeCost: pos.initialCost,
      afterCost: pos.cost,
      beforeUnitCost,
      afterUnitCost,
      unitCostDelta,
      referencePrice,
      beforeMarketValue,
      afterMarketValue,
      beforeRecoveryPercent,
      afterRecoveryPercent,
      beforeNavWeightPercent,
      afterNavWeightPercent,
    });
  }

  positions.sort((a, b) => {
    if (a.touched !== b.touched) return a.touched ? -1 : 1;
    const diff = b.afterMarketValue - a.afterMarketValue;
    if (diff !== ZERO) return diff > ZERO ? 1 : -1;
    return a.symbol.localeCompare(b.symbol);
  });

  const flowSources: RebalanceFlowNode[] = [];
  const flowTargets: RebalanceFlowNode[] = [];

  const posSummaryByConid = new Map(positions.map((p) => [p.conid, p]));

  if (initialCash > ZERO) {
    flowSources.push({
      kind: "cash",
      id: "__initial_cash__",
      label: "初始可用现金",
      amount: initialCash,
      shares: null,
      beforeUnitCost: null,
      afterUnitCost: null,
      beforeRecoveryPercent: null,
      afterRecoveryPercent: null,
      beforeNavWeightPercent: null,
      afterNavWeightPercent: null,
    });
  }

  for (const pos of positionsMap.values()) {
    const summary = posSummaryByConid.get(pos.conid);
    if (pos.soldProceedsNet > ZERO) {
      flowSources.push({
        kind: "sell",
        id: `sell:${pos.conid}`,
        label: pos.symbol,
        amount: pos.soldProceedsNet,
        shares: pos.soldShares,
        beforeUnitCost: unitCostOf(pos.initialCost, pos.initialQty),
        afterUnitCost: unitCostOf(pos.cost, pos.qty),
        beforeRecoveryPercent: summary?.beforeRecoveryPercent ?? null,
        afterRecoveryPercent: summary?.afterRecoveryPercent ?? null,
        beforeNavWeightPercent: summary?.beforeNavWeightPercent ?? null,
        afterNavWeightPercent: summary?.afterNavWeightPercent ?? null,
      });
    }
    if (pos.boughtOutlayTotal > ZERO) {
      flowTargets.push({
        kind: "buy",
        id: `buy:${pos.conid}`,
        label: pos.symbol,
        amount: pos.boughtOutlayTotal,
        shares: pos.boughtShares,
        beforeUnitCost: unitCostOf(pos.initialCost, pos.initialQty),
        afterUnitCost: unitCostOf(pos.cost, pos.qty),
        beforeRecoveryPercent: summary?.beforeRecoveryPercent ?? null,
        afterRecoveryPercent: summary?.afterRecoveryPercent ?? null,
        beforeNavWeightPercent: summary?.beforeNavWeightPercent ?? null,
        afterNavWeightPercent: summary?.afterNavWeightPercent ?? null,
        isNewPosition: pos.isNewPosition,
      });
    }
  }

  if (cashPool < ZERO) {
    flowSources.push({
      kind: "deficit",
      id: "__deficit__",
      label: "需补充资金",
      amount: -cashPool,
      shares: null,
      beforeUnitCost: null,
      afterUnitCost: null,
      beforeRecoveryPercent: null,
      afterRecoveryPercent: null,
      beforeNavWeightPercent: null,
      afterNavWeightPercent: null,
    });
  } else if (
    cashPool > ZERO &&
    (totalReleased > ZERO || totalDeployed > ZERO || initialCash > ZERO)
  ) {
    flowTargets.push({
      kind: "remaining",
      id: "__remaining_cash__",
      label: "剩余现金结余",
      amount: cashPool,
      shares: null,
      beforeUnitCost: null,
      afterUnitCost: null,
      beforeRecoveryPercent: null,
      afterRecoveryPercent: null,
      beforeNavWeightPercent: null,
      afterNavWeightPercent: null,
    });
  }

  const totalFlowVolume = flowSources.reduce((acc, item) => acc + item.amount, ZERO);
  const availableFunding = initialCash + totalReleased;
  const utilizationPercent =
    availableFunding > ZERO ? divDecimal(totalDeployed * 100n, availableFunding) : null;

  const marketValueDelta = totalAfterMarketValue - totalBeforeMarketValue;
  const beforeNavWeightPercent =
    totalNav !== null ? divDecimal(totalBeforeMarketValue * 100n, totalNav) : null;
  const afterNavWeightPercent =
    totalNav !== null ? divDecimal(totalAfterMarketValue * 100n, totalNav) : null;
  const beforeLeverage = totalNav !== null ? divDecimal(totalBeforeMarketValue, totalNav) : null;
  const afterLeverage = totalNav !== null ? divDecimal(totalAfterMarketValue, totalNav) : null;
  const leverageDelta =
    beforeLeverage !== null && afterLeverage !== null ? afterLeverage - beforeLeverage : null;

  return {
    steps: stepResults,
    validStepCount,
    errorStepCount,
    cash: {
      initialCash,
      totalReleased,
      totalDeployed,
      totalFees,
      endingCash: cashPool,
      peakDeficit: minCashBalance < ZERO ? -minCashBalance : ZERO,
      availableFunding,
      utilizationPercent,
    },
    positions,
    flowSources,
    flowTargets,
    totalFlowVolume,
    totalNav,
    totalBeforeMarketValue,
    totalAfterMarketValue,
    marketValueDelta,
    beforeNavWeightPercent,
    afterNavWeightPercent,
    beforeLeverage,
    afterLeverage,
    leverageDelta,
    totalBeforeDilutedCost,
    totalAfterDilutedCost,
  };
}
