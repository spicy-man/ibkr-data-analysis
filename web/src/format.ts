export function formatMoney(raw: string | null | undefined, digits = 2): string {
  if (raw === null || raw === undefined || raw === "") return "--";
  const num = Number(raw);
  if (!Number.isFinite(num)) return raw;
  const formatted = Math.abs(num).toLocaleString("en-US", {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  });
  return num < 0 ? `-$${formatted}` : `$${formatted}`;
}

export function formatSignedMoney(raw: string | null | undefined, digits = 2): string {
  if (raw === null || raw === undefined || raw === "") return "--";
  const num = Number(raw);
  if (!Number.isFinite(num)) return raw;
  const formatted = Math.abs(num).toLocaleString("en-US", {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  });
  if (num > 0) return `+$${formatted}`;
  if (num < 0) return `-$${formatted}`;
  return `$${formatted}`;
}

export function formatQty(raw: string | null | undefined): string {
  if (raw === null || raw === undefined || raw === "") return "--";
  const num = Number(raw);
  if (!Number.isFinite(num)) return raw;
  return num.toLocaleString("en-US", { maximumFractionDigits: 2 });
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
