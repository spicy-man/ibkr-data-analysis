import fs from "node:fs";
import path from "node:path";

export interface AppConfig {
  readonly navToken: string;
  readonly navQueryId: string;
  readonly flexToken: string;
  readonly flexQueryId: string;
  readonly dataDir: string;
  readonly dbPath: string;
  readonly archiveDir: string;
  readonly defaultCutoffDate: string | null;
  readonly host: "127.0.0.1";
  readonly port: number;
}

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export function isValidIsoDate(value: string): boolean {
  if (!ISO_DATE_RE.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

export function loadDotEnv(envPath: string): void {
  for (const [key, value] of Object.entries(readEnvFile(envPath))) {
    if (process.env[key] === undefined) process.env[key] = value;
  }
}

export function readEnvFile(envPath: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = Object.create(null);
  if (!fs.existsSync(envPath)) return env;
  const lines = fs.readFileSync(envPath, "utf8").split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eqIdx = line.indexOf("=");
    if (eqIdx <= 0) continue;
    const key = line.slice(0, eqIdx).trim();
    let value = line.slice(eqIdx + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (key && env[key] === undefined) {
      env[key] = value;
    }
  }
  return env;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const hostRaw = (env.IBKR_HOST ?? "127.0.0.1").trim();
  if (hostRaw !== "127.0.0.1") {
    throw new Error(
      `Security policy violation: IBKR_HOST must be '127.0.0.1', got '${hostRaw}'.`,
    );
  }

  const portRaw = (env.IBKR_PORT ?? "8000").trim();
  const port = Number.parseInt(portRaw, 10);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid IBKR_PORT '${portRaw}': expected integer 1-65535.`);
  }

  const cutoffRaw = (env.IBKR_DEFAULT_CUTOFF_DATE ?? "").trim();
  if (cutoffRaw && !isValidIsoDate(cutoffRaw)) {
    throw new Error(`Invalid IBKR_DEFAULT_CUTOFF_DATE '${cutoffRaw}': expected YYYY-MM-DD.`);
  }

  const dataDir = path.resolve((env.IBKR_DATA_DIR ?? "./data").trim());
  return {
    ...readFlexConfig(env),
    dataDir,
    dbPath: path.join(dataDir, "ibkr.db"),
    archiveDir: path.join(dataDir, "raw_xml"),
    defaultCutoffDate: cutoffRaw || null,
    host: "127.0.0.1",
    port,
  };
}

export function readFlexConfig(env: NodeJS.ProcessEnv) {
  return {
    flexToken: (env.IBKR_FLEX_TOKEN ?? "").trim(),
    flexQueryId: (env.IBKR_FLEX_QUERY_ID ?? "").trim(),
    navToken: (env.IBKR_NAV_FLEX_TOKEN ?? "").trim(),
    navQueryId: (env.IBKR_NAV_FLEX_QUERY_ID ?? "").trim(),
  };
}
