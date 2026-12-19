import { absDecimal, formatDecimal, parseDecimal } from "../../server/src/money";

export function formatMoney(raw: string | null | undefined, digits = 2): string {
  if (!raw) return "--";
  const amount = parseDecimal(raw);
  const scale = 10n ** BigInt(8 - digits);
  const rounded = (absDecimal(amount) + scale / 2n) / scale;
  const base = 10n ** BigInt(digits);
  const whole = (rounded / base).toLocaleString("en-US");
  const fraction = digits ? "." + String(rounded % base).padStart(digits, "0") : "";
  return (amount < 0n ? "-$" : "$") + whole + fraction;
}

export function formatSignedMoney(raw: string | null | undefined, digits = 2): string {
  return (raw && parseDecimal(raw) > 0n ? "+" : "") + formatMoney(raw, digits);
}

export function formatQty(raw: string | null | undefined): string {
  return raw ? formatDecimal(parseDecimal(raw)) : "--";
}

export function pnlClassName(raw: string | null | undefined): string {
  const amount = parseDecimal(raw || "0");
  return amount === 0n ? "muted" : amount > 0n ? "pos" : "neg";
}
