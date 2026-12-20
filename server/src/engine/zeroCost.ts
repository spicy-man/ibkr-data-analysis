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

export interface ZeroCostResult {
  readonly status: ZeroCostStatus;
  readonly targetShares: ScaledDecimal | null;
  readonly deltaShares: ScaledDecimal | null;
  readonly resultingCost: ScaledDecimal | null;
  readonly cashFlow: ScaledDecimal | null;
  readonly priceUsed: ScaledDecimal | null;
}

export function computeZeroCost(input: ZeroCostInput): ZeroCostResult {
  const { quantity, dilutedTotalCost, price, unit = "centi" } = input;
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

  if (dilutedTotalCost === ZERO) {
    return {
      status: "already_zero",
      targetShares: quantity,
      deltaShares: ZERO,
      resultingCost: ZERO,
      cashFlow: ZERO,
      priceUsed: price,
    };
  }

  const step = unit === "whole" ? ONE : CENTI;
  const denom = step * price;

  if (dilutedTotalCost > ZERO) {
    // Even selling 100% of shares cannot cover dilutedTotalCost at this price.
    if (dilutedTotalCost * ONE > quantity * price) {
      return empty("unreachable", price);
    }
    const stepsToSell = (dilutedTotalCost * ONE + denom - 1n) / denom;
    let sellShares = stepsToSell * step;
    if (sellShares > quantity) {
      sellShares = quantity;
    }
    const proceeds = divDecimal(sellShares * price, ONE * ONE);
    return {
      status: "sell",
      targetShares: quantity - sellShares,
      deltaShares: -sellShares,
      resultingCost: dilutedTotalCost - proceeds,
      cashFlow: proceeds,
      priceUsed: price,
    };
  }

  // dilutedTotalCost < 0: already below zero cost, can add shares without exceeding 0.
  const absCost = -dilutedTotalCost;
  const stepsToBuy = (absCost * ONE) / denom;
  const buyShares = stepsToBuy * step;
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
  const outlay = divDecimal(buyShares * price, ONE * ONE);
  return {
    status: "buy",
    targetShares: quantity + buyShares,
    deltaShares: buyShares,
    resultingCost: dilutedTotalCost + outlay,
    cashFlow: -outlay,
    priceUsed: price,
  };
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

export function zeroCostPriceMatrix(input: ZeroCostInput) {
  if (input.price === null || input.price <= ZERO) return [];
  const basePrice = input.price;
  return [120n, 110n, 105n, 100n, 95n, 90n, 80n].map((percent) => {
    const price = (basePrice * percent + 50n) / 100n;
    return {
      delta: percent - 100n,
      price,
      result: computeZeroCost({ ...input, price }),
    };
  });
}
