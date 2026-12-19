import { createHash } from "node:crypto";
import path from "node:path";
import type { AppConfig } from "../config.ts";
import type { AnalysisRepository } from "./analysisRepository.ts";
import { SQLiteRepository } from "./repository.ts";

type LocalScope = { kind: "standalone" } | { kind: "ledger"; ledgerId: string };

// Only the trusted composition root selects a scope. Never infer a ledger from XML or Query ID.
export function openLocalRepository(
  config: Pick<AppConfig, "dataDir" | "dbPath" | "archiveDir">,
  scope: LocalScope,
): AnalysisRepository & { close(): void } {
  if (scope.kind === "standalone") {
    return new SQLiteRepository(config.dbPath, config.archiveDir);
  }
  if (!scope.ledgerId.trim() || scope.ledgerId !== scope.ledgerId.trim()) {
    throw new Error("Invalid ledger ID");
  }
  const key = createHash("sha256").update(scope.ledgerId, "utf16le").digest("hex");
  const dir = path.join(config.dataDir, "ledgers", key);
  return new SQLiteRepository(path.join(dir, "ibkr.db"), path.join(dir, "raw_xml"));
}
