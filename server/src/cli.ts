import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isValidIsoDate, loadConfig, loadDotEnv } from "./config.ts";
import { openLocalRepository, readLedgers } from "./db/local.ts";
import { computePortfolioCostBasis } from "./engine/costBasis.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "../..");

loadDotEnv(path.join(repoRoot, ".env"));
const config = loadConfig();
const ledgers = readLedgers(config.dataDir);
let [command, ...args] = process.argv.slice(2);
if (command === "bootstrap") {
  if (ledgers.length || fs.existsSync(config.dbPath) || !fs.existsSync(config.dataDir)) process.exit(0);
  args = fs.readdirSync(config.dataDir).filter(name => name.endsWith(".xml")).sort()
    .map(name => path.join(config.dataDir, name));
  if (!args.length) process.exit(0);
  command = "import";
}
const ledger = ledgers.find(item => item.ledgerId === process.env.IBKR_LEDGER_ID);
if (!ledger && (ledgers.length || process.env.IBKR_LEDGER_ID)) {
  throw new Error("请用 IBKR_LEDGER_ID 指定已配置的账本");
}
const repo = openLocalRepository(config, ledger ? { kind: "ledger", ...ledger } : { kind: "standalone" });

try {
  if (command === "import") {
    if (args.length === 0) {
      console.error("Usage: node server/src/cli.ts import <file1.xml> [file2.xml ...]");
      process.exitCode = 1;
    } else {
      // Check the exact bytes that will be imported before archiving any file.
      const batch = ledger ? args.map(file => fs.readFileSync(file)) : undefined;
      if (batch) for (const bytes of batch) await repo.previewFlexXml(bytes);
      for (const [index, file] of args.entries()) {
        const resolved = path.resolve(file);
        const xmlBytes = batch?.[index] ?? fs.readFileSync(resolved);
        const summary = await repo.importFlexXml(xmlBytes, "manual_file");
        if (summary.warnings.some(w => w.section === "FlexStatement")) {
          console.warn("报表缺少预期子账户，数据不完整");
        }
        console.log(
          JSON.stringify({
            file: path.basename(resolved),
            alreadyImported: summary.alreadyImported,
            positionsUpserted: summary.positionsUpserted,
            tradesInserted: summary.tradesInserted,
            tradesSkipped: summary.tradesSkipped,
            cashTxInserted: summary.cashTxInserted,
            cashTxSkipped: summary.cashTxSkipped,
            warnings: summary.warnings.filter(w => w.section !== "CorporateActions").length,
            corporateActions: summary.warnings.filter(w => w.section === "CorporateActions").length,
          }),
        );
      }
    }
  } else if (command === "summary") {
    const cutoffArg = args[0];
    if (cutoffArg && !isValidIsoDate(cutoffArg)) {
      throw new Error(`Invalid cutoffDate '${cutoffArg}': expected YYYY-MM-DD`);
    }
    const effectiveCutoff = cutoffArg ?? await repo.getSetting("cutoff_date") ?? (ledger ? null : config.defaultCutoffDate);
    const { positions, trades, cash, equitySummaries } = await repo.readActivity(effectiveCutoff ?? undefined);
    const summary = computePortfolioCostBasis(positions, trades, cash, effectiveCutoff, equitySummaries);
    console.log(
      JSON.stringify(
        {
          asOfDate: summary.asOfDate,
          cutoffDate: summary.cutoffDate,
          openCount: summary.openPositions.length,
          closedOrOptionOnlyCount: summary.closedOrOptionOnly.length,
          totalBookCost: summary.totalBookCost,
          totalDilutedCost: summary.totalDilutedCost,
          totalStockRealizedPnl: summary.totalStockRealizedPnl,
          totalOptionRealizedPnl: summary.totalOptionRealizedPnl,
          totalDividends: summary.totalDividends,
          totalWithholdingTax: summary.totalWithholdingTax,
        },
        null,
        2,
      ),
    );
  } else {
    console.log("Commands:\n  import <xml...>   Import historical Flex XML files into the selected local database\n  summary [YYYY-MM-DD]   Print aggregated portfolio dilution summary");
  }
} finally {
  repo.close();
}
