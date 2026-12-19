/**
 * Exact fixed-point decimal arithmetic using BigInt (scale = 8).
 * Never use JS floating-point `number` for financial aggregation.
 */

const SCALE = 8;
const SCALE_FACTOR = 10n ** BigInt(SCALE);

export type ScaledDecimal = bigint;

export const ZERO: ScaledDecimal = 0n;

export function parseDecimal(raw: string): ScaledDecimal {
  const cleaned = raw.trim().replaceAll(",", "");
  if (!cleaned) {
    throw new Error("Empty decimal string");
  }

  const match = /^([+-]?)(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(cleaned);
  if (!match) {
    throw new Error(`Invalid decimal value: '${raw}'`);
  }

  const sign = match[1] === "-" ? -1n : 1n;
  const intPart = match[2] ?? "0";
  const fracPart = match[3] ?? "";
  const exp = match[4] ? Number.parseInt(match[4], 10) : 0;

  let digits = intPart + fracPart;
  let shift = SCALE - fracPart.length + exp;

  if (shift >= 0) {
    digits += "0".repeat(shift);
    return sign * BigInt(digits);
  }

  const cut = digits.length + shift;
  if (cut <= 0) {
    const absScaled = 0n;
    const roundedDigit = cut === 0 && Number(digits[0] ?? "0") >= 5 ? 1n : 0n;
    return sign * (absScaled + roundedDigit);
  }

  const kept = BigInt(digits.slice(0, cut));
  const nextDigit = Number(digits[cut] ?? "0");
  return sign * (nextDigit >= 5 ? kept + 1n : kept);
}

export function absDecimal(value: ScaledDecimal): ScaledDecimal {
  return value < 0n ? -value : value;
}

export function divDecimal(numerator: ScaledDecimal, denominator: ScaledDecimal): ScaledDecimal {
  if (denominator === 0n) {
    throw new Error("Division by zero in scaled decimal");
  }
  const sign = (numerator < 0n) !== (denominator < 0n) ? -1n : 1n;
  const num = absDecimal(numerator) * SCALE_FACTOR;
  const den = absDecimal(denominator);
  const quotient = num / den;
  const remainder = num % den;
  const rounded = remainder * 2n >= den ? quotient + 1n : quotient;
  return sign * rounded;
}

export function formatDecimal(value: ScaledDecimal, maxFractionDigits = SCALE): string {
  const negative = value < 0n;
  const abs = negative ? -value : value;
  const intPart = abs / SCALE_FACTOR;
  const fracRaw = (abs % SCALE_FACTOR).toString().padStart(SCALE, "0");
  const trimmed = fracRaw.replace(/0+$/, "");

  if (!trimmed) {
    return `${negative && intPart !== 0n ? "-" : ""}${intPart.toString()}`;
  }

  const limited = trimmed.slice(0, maxFractionDigits).replace(/0+$/, "");
  if (!limited) {
    return `${negative && intPart !== 0n ? "-" : ""}${intPart.toString()}`;
  }
  return `${negative ? "-" : ""}${intPart.toString()}.${limited}`;
}
