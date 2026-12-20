import { readInput } from "../../server/src/engine/dilution";
import { formatDecimal, parseDecimal, ZERO, type ScaledDecimal } from "../../server/src/money";

function formatNumber(raw: string | null | undefined, digits: number): { num: number; text: string } | null {
  if (raw === null || raw === undefined || raw === "") return null;
  const num = Number(raw);
  if (!Number.isFinite(num)) return null;
  return {
    num,
    text: Math.abs(num).toLocaleString("en-US", {
      minimumFractionDigits: digits,
      maximumFractionDigits: digits,
    }),
  };
}

export function formatMoney(raw: string | null | undefined, digits = 2): string {
  if (raw === null || raw === undefined || raw === "") return "--";
  const parsed = formatNumber(raw, digits);
  return parsed ? (parsed.num < 0 ? `-$${parsed.text}` : `$${parsed.text}`) : raw;
}

export function formatSignedMoney(raw: string | null | undefined, digits = 2): string {
  if (raw === null || raw === undefined || raw === "") return "--";
  const parsed = formatNumber(raw, digits);
  if (!parsed) return raw;
  return parsed.num > 0 ? `+$${parsed.text}` : parsed.num < 0 ? `-$${parsed.text}` : `$${parsed.text}`;
}

export function formatQty(raw: string | null | undefined): string {
  if (raw === null || raw === undefined || raw === "") return "--";
  const num = Number(raw);
  return Number.isFinite(num) ? num.toLocaleString("en-US", { maximumFractionDigits: 2 }) : raw;
}

export function formatPercent(raw: string | null | undefined, digits = 2): string {
  if (raw === null || raw === undefined || raw === "") return "--";
  const num = Number(raw);
  if (!Number.isFinite(num)) return raw;
  const safe = Math.abs(num) < 0.5 * 10 ** -digits ? 0 : num;
  return `${safe.toLocaleString("en-US", {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  })}%`;
}

export function pnlClassName(raw: string | null | undefined): string {
  const num = Number(raw ?? "0");
  if (!Number.isFinite(num) || num === 0) return "muted";
  return num > 0 ? "pos" : "neg";
}

export function parseOptional(raw: string | null | undefined): ScaledDecimal | null {
  const trimmed = raw?.trim();
  return trimmed ? parseDecimal(trimmed) : null;
}

export function readSignedInput(text: string): ScaledDecimal | null {
  const raw = text.trim();
  if (!raw) return null;
  if (raw.startsWith("-")) {
    const rest = readInput(raw.slice(1));
    return rest === null ? null : -rest;
  }
  return readInput(raw);
}

function roundCents(value: ScaledDecimal): bigint {
  return ((value < ZERO ? -value : value) + 500000n) / 1000000n;
}

export function money2(value: ScaledDecimal | null, minus = "-"): string {
  if (value === null) return "--";
  const cents = roundCents(value);
  const sign = value < ZERO && cents > ZERO ? `${minus}$` : "$";
  return `${sign}${(cents / 100n).toLocaleString("en-US")}.${String(cents % 100n).padStart(2, "0")}`;
}

export function signedMoney2(value: ScaledDecimal | null, minus = "-"): string {
  if (value === null) return "--";
  return value > ZERO ? `+${money2(value, minus)}` : money2(value, minus);
}

export function qty2(value: ScaledDecimal | null): string {
  if (value === null) return "--";
  const rounded = roundCents(value);
  const signed = (value < ZERO && rounded > ZERO ? -rounded : rounded) * 1000000n;
  return formatDecimal(signed, 2);
}

export function fixed2(value: ScaledDecimal | null): string {
  if (value === null) return "";
  const cents = roundCents(value);
  const sign = value < ZERO && cents > ZERO ? "-" : "";
  return `${sign}${cents / 100n}.${String(cents % 100n).padStart(2, "0")}`;
}

/** Floor positive value to 2 decimal places so "用尽资金池" never rounds up into a -$0.01 deficit. */
export function floor2Input(value: ScaledDecimal): string {
  if (value <= ZERO) return "0";
  const cents = value / 1000000n;
  return `${cents / 100n}.${String(cents % 100n).padStart(2, "0")}`;
}

export function pct2(value: ScaledDecimal | null, minus = "-"): string {
  if (value === null) return "--";
  const rounded = roundCents(value);
  return `${value < ZERO && rounded > ZERO ? minus : ""}${formatDecimal(rounded * 1000000n, 2)}%`;
}

export function pct1(value: ScaledDecimal | null): string {
  if (value === null) return "--";
  const tenths = ((value < ZERO ? -value : value) + 5000000n) / 10000000n;
  return `${value < ZERO && tenths > ZERO ? "-" : ""}${tenths / 10n}.${tenths % 10n}%`;
}

export function lev2(value: ScaledDecimal | null): string {
  return value === null ? "--" : `${fixed2(value)}x`;
}

export function signedLev2(value: ScaledDecimal | null): string {
  return value === null ? "--" : `${value > ZERO ? "+" : ""}${fixed2(value)}x`;
}
