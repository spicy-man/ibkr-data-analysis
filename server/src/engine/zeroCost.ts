import type { ZeroCostStatus, ZeroCostTarget } from "../../../shared/src/types.ts";
import { divDecimal, formatDecimal, parseDecimal, ZERO, type ScaledDecimal } from "../money.ts";

const ONE = parseDecimal("1");
const CENTI = parseDecimal("0.01");

export type ZeroCostUnit = "centi" | "whole";

export interface ZeroCostInput {
  readonly quantity: ScaledDecimal;
  readonly dilutedTotalCost: ScaledDecimal;
  readonly price: ScaledDecimal | null;
  readonly unit?: ZeroCostUnit;
}

export interface TargetCostInput extends ZeroCostInput {
  readonly targetUnitCost: ScaledDecimal;
}

export interface ZeroCostResult {
  readonly status: ZeroCostStatus;
  readonly targetShares: ScaledDecimal | null;
  readonly deltaShares: ScaledDecimal | null;
  readonly resultingCost: ScaledDecimal | null;
  readonly cashFlow: ScaledDecimal | null;
  readonly priceUsed: ScaledDecimal | null;
}

export function computeTargetCost(input: TargetCostInput): ZeroCostResult {
  const { quantity, dilutedTotalCost, price, targetUnitCost, unit = "centi" } = input;
  const empty = (status: ZeroCostStatus, priceUsed: ScaledDecimal | null = null): ZeroCostResult => ({
    status,
    targetShares: null,
    deltaShares: null,
    resultingCost: null,
    cashFlow: null,
    priceUsed,
  });

  if (quantity < ZERO) return empty("short_unsupported");
  if (quantity === ZERO) return empty("flat");
  if (price === null || price <= ZERO) return empty("no_price");

  // Compare D vs T * N in scale^2 to avoid any intermediate rounding.
  const gap = dilutedTotalCost * ONE - targetUnitCost * quantity;

  if (gap === ZERO) {
    return {
      status: "already_zero",
      targetShares: quantity,
      deltaShares: ZERO,
      resultingCost: dilutedTotalCost,
      cashFlow: ZERO,
      priceUsed: price,
    };
  }

  if (targetUnitCost === price) {
    if (gap < ZERO) {
      return {
        status: "already_zero",
        targetShares: quantity,
        deltaShares: ZERO,
        resultingCost: dilutedTotalCost,
        cashFlow: ZERO,
        priceUsed: price,
      };
    }
    return empty("unreachable", price);
  }

  const step = unit === "whole" ? ONE : CENTI;

  if (targetUnitCost < price) {
    const spread = price - targetUnitCost; // > 0
    const denom = step * spread;

    if (gap > ZERO) {
      // Current unit cost > target < price: must sell shares at P to lower unit cost to <= T.
      // Check reachability: selling all N shares leaves D - N * P.
      // For T = 0, D <= N * P is reachable (can sell up to N); for T != 0, need remaining shares > 0 so D < N * P.
      const totalProceeds = quantity * price;
      if (dilutedTotalCost * ONE > totalProceeds) {
        return empty("unreachable", price);
      }
      if (targetUnitCost !== ZERO && dilutedTotalCost * ONE === totalProceeds) {
        return empty("unreachable", price);
      }

      const stepsToSell = (gap + denom - 1n) / denom;
      let sellShares = stepsToSell * step;
      if (sellShares >= quantity) {
        if (targetUnitCost === ZERO) {
          sellShares = quantity;
        } else {
          return empty("unreachable", price);
        }
      }
      let proceeds = divDecimal(sellShares * price, ONE * ONE);
      let targetShares = quantity - sellShares;
      let resultingCost = dilutedTotalCost - proceeds;
      if (targetShares > ZERO && resultingCost * ONE > targetUnitCost * targetShares) {
        sellShares += step;
        if (sellShares >= quantity) {
          if (targetUnitCost === ZERO) {
            sellShares = quantity;
          } else {
            return empty("unreachable", price);
          }
        }
        proceeds = divDecimal(sellShares * price, ONE * ONE);
        targetShares = quantity - sellShares;
        resultingCost = dilutedTotalCost - proceeds;
      }
      return {
        status: "sell",
        targetShares,
        deltaShares: -sellShares,
        resultingCost,
        cashFlow: proceeds,
        priceUsed: price,
      };
    }

    // gap < 0 and target < price: already below target, can buy up to floor(|gap| / (P - T)) without exceeding T.
    const absGap = -gap;
    const stepsToBuy = absGap / denom;
    let buyShares = stepsToBuy * step;
    if (buyShares === ZERO) {
      return {
        status: "already_zero",
        targetShares: quantity,
        deltaShares: ZERO,
        resultingCost: dilutedTotalCost,
        cashFlow: ZERO,
        priceUsed: price,
      };
    }
    let outlay = divDecimal(buyShares * price, ONE * ONE);
    let targetShares = quantity + buyShares;
    let resultingCost = dilutedTotalCost + outlay;
    if (resultingCost * ONE > targetUnitCost * targetShares) {
      buyShares -= step;
      if (buyShares <= ZERO) {
        return {
          status: "already_zero",
          targetShares: quantity,
          deltaShares: ZERO,
          resultingCost: dilutedTotalCost,
          cashFlow: ZERO,
          priceUsed: price,
        };
      }
      outlay = divDecimal(buyShares * price, ONE * ONE);
      targetShares = quantity + buyShares;
      resultingCost = dilutedTotalCost + outlay;
    }
    return {
      status: "buy",
      targetShares,
      deltaShares: buyShares,
      resultingCost,
      cashFlow: -outlay,
      priceUsed: price,
    };
  }

  // targetUnitCost > price:
  if (gap < ZERO) {
    // Current unit cost is already below target; no need to adjust.
    return {
      status: "already_zero",
      targetShares: quantity,
      deltaShares: ZERO,
      resultingCost: dilutedTotalCost,
      cashFlow: ZERO,
      priceUsed: price,
    };
  }

  // gap > 0 and target > price: average down by buying at P < T.
  const spread = targetUnitCost - price; // > 0
  const denom = step * spread;
  const stepsToBuy = (gap + denom - 1n) / denom;
  let buyShares = stepsToBuy * step;
  let outlay = divDecimal(buyShares * price, ONE * ONE);
  let targetShares = quantity + buyShares;
  let resultingCost = dilutedTotalCost + outlay;
  if (resultingCost * ONE > targetUnitCost * targetShares) {
    buyShares += step;
    outlay = divDecimal(buyShares * price, ONE * ONE);
    targetShares = quantity + buyShares;
    resultingCost = dilutedTotalCost + outlay;
  }
  return {
    status: "buy",
    targetShares,
    deltaShares: buyShares,
    resultingCost,
    cashFlow: -outlay,
    priceUsed: price,
  };
}

export function computeZeroCost(input: ZeroCostInput): ZeroCostResult {
  return computeTargetCost({ ...input, targetUnitCost: ZERO });
}

export function toZeroCostTarget(result: ZeroCostResult): ZeroCostTarget {
  return {
    status: result.status,
    targetShares: result.targetShares !== null ? formatDecimal(result.targetShares) : null,
    deltaShares: result.deltaShares !== null ? formatDecimal(result.deltaShares) : null,
    resultingCost: result.resultingCost !== null ? formatDecimal(result.resultingCost) : null,
    cashFlow: result.cashFlow !== null ? formatDecimal(result.cashFlow) : null,
    priceUsed: result.priceUsed !== null ? formatDecimal(result.priceUsed) : null,
  };
}

export function targetCostPriceMatrix(input: TargetCostInput) {
  if (input.price === null || input.price <= ZERO) return [];
  const basePrice = input.price;
  return [120n, 110n, 105n, 100n, 95n, 90n, 80n].map((percent) => {
    const price = (basePrice * percent + 50n) / 100n;
    return {
      delta: percent - 100n,
      price,
      result: computeTargetCost({ ...input, price }),
    };
  });
}

export function zeroCostPriceMatrix(input: ZeroCostInput) {
  return targetCostPriceMatrix({ ...input, targetUnitCost: ZERO });
}
