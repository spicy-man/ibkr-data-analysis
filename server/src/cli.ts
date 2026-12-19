import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isValidIsoDate, loadConfig, loadDotEnv } from "./config.ts";
import { SQLiteRepository } from "./db/repository.ts";
import { computePortfolioCostBasis } from "./engine/costBasis.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "../..");

loadDotEnv(path.join(repoRoot, ".env"));
const config = loadConfig();
const repo = new SQLiteRepository(config.dbPath, config.archiveDir);

const [command, ...args] = process.argv.slice(2);

try {
  if (command === "import") {
    if (args.length === 0) {
      console.error("Usage: node server/src/cli.ts import <file1.xml> [file2.xml ...]");
      process.exitCode = 1;
    } else {
      for (const fileArg of args) {
        const resolved = path.resolve(fileArg);
        const xmlBytes = fs.readFileSync(resolved);
        const summary = repo.importFlexXml(xmlBytes, "manual_file");
        console.log(
          JSON.stringify({
            file: path.basename(resolved),
            alreadyImported: summary.alreadyImported,
            positionsUpserted: summary.positionsUpserted,
            tradesInserted: summary.tradesInserted,
            tradesSkipped: summary.tradesSkipped,
            cashTxInserted: summary.cashTxInserted,
            cashTxSkipped: summary.cashTxSkipped,
            warnings: summary.warnings.length,
          }),
        );
      }
    }
  } else if (command === "summary") {
    const cutoffArg = args[0];
    if (cutoffArg && !isValidIsoDate(cutoffArg)) {
      throw new Error(`Invalid cutoffDate '${cutoffArg}': expected YYYY-MM-DD`);
    }
    const effectiveCutoff = cutoffArg ?? repo.getSetting("cutoff_date") ?? config.defaultCutoffDate;
    const summary = computePortfolioCostBasis(
      repo.getLatestPositions(),
      repo.listTrades(effectiveCutoff ?? undefined),
      repo.listCashTransactions(effectiveCutoff ?? undefined),
      effectiveCutoff,
    );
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
    console.log("Commands:\n  import <xml...>   Import historical Flex XML files into data/ibkr.db\n  summary [YYYY-MM-DD]   Print aggregated portfolio dilution summary");
  }
} finally {
  repo.close();
}
