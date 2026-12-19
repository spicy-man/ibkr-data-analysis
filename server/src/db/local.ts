import fs from "node:fs";
import type { LocalLedger } from "../../../shared/src/types.ts";
import { createHash } from "node:crypto";
import path from "node:path";
import type { AppConfig } from "../config.ts";
import type { AnalysisRepository } from "./analysisRepository.ts";
import { SQLiteRepository } from "./repository.ts";

type LocalScope = { kind: "standalone" } | { kind: "ledger"; ledgerId: string; accountIds: readonly string[] };

// Only the trusted composition root selects a scope. Never infer a ledger from XML or Query ID.
export function openLocalRepository(
  config: Pick<AppConfig, "dataDir" | "dbPath" | "archiveDir">,
  scope: LocalScope,
): AnalysisRepository & { close(): void; rebuildCopy(): string } {
  if (scope.kind === "standalone") {
    const repo = new SQLiteRepository(config.dbPath, config.archiveDir);
    if (repo.getSetting("ledger_binding") !== null) {
      repo.close();
      throw new Error("具名账本禁止作为独立库打开");
    }
    return repo;
  }
  validateScope(scope);
  const dir = ledgerDirectory(config.dataDir, scope.ledgerId);
  const repo = new SQLiteRepository(path.join(dir, "ibkr.db"), path.join(dir, "raw_xml"), scope.accountIds);
  try {
    const binding = JSON.stringify([scope.ledgerId, [...scope.accountIds].sort()]);
    const saved = repo.getSetting("ledger_binding");
    if (saved !== binding) {
      if (saved !== null || repo.listImports().length) {
        throw new Error("账本与历史账户映射不一致，请核对配置并单独迁移");
      }
      repo.setSetting("ledger_binding", binding);
    }
    return repo;
  } catch (error) {
    repo.close();
    throw error;
  }
}

function validateScope(scope: Pick<LocalLedger, "ledgerId" | "accountIds">) {
  if (typeof scope.ledgerId !== "string" || !scope.ledgerId.trim() || scope.ledgerId !== scope.ledgerId.trim() ||
      !Array.isArray(scope.accountIds) || !scope.accountIds.length ||
      scope.accountIds.some(id => typeof id !== "string" || !/^[A-Z0-9-]+$/.test(id)) ||
      new Set(scope.accountIds).size !== scope.accountIds.length) {
    throw new Error("Invalid ledger ID or account mapping");
  }
}

export function ledgerDirectory(dataDir: string, ledgerId: string): string {
  const key = createHash("sha256").update(ledgerId, "utf16le").digest("hex");
  return path.join(dataDir, "ledgers", key);
}

export function readLedgers(dataDir: string): LocalLedger[] {
  const file = path.join(dataDir, "ledgers.json");
  if (!fs.existsSync(file) && !fs.existsSync(path.join(dataDir, "ledgers"))) return [];
  try {
    const entries = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!Array.isArray(entries) || !entries.length) throw new Error();
    const ids = new Set<string>();
    const accounts = new Set<string>();
    return entries.map(({ ledgerId, name, accountIds }) => {
      validateScope({ ledgerId, accountIds });
      if (ids.has(ledgerId) || typeof name !== "string" || !name.trim()) throw new Error();
      ids.add(ledgerId);
      for (const id of accountIds) {
        if (accounts.has(id)) throw new Error();
        accounts.add(id);
      }
      return { ledgerId, name: name.trim(), accountIds };
    });
  } catch {
    throw new Error("请检查 ledgers.json，账本和子账户映射必须唯一且非空");
  }
}
