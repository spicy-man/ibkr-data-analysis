import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isValidIsoDate, loadConfig, loadDotEnv } from "./config.ts";
import { openLocalRepository, readLedgers } from "./db/local.ts";
import { FlexParseError } from "./parser/flexXml.ts";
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
    const overwrite = args[0] === "--overwrite" ? true : args[0] === "--keep" ? false : undefined;
    if (overwrite !== undefined) args.shift();
    if (args.length === 0) {
      console.error("Usage: node server/src/cli.ts import [--keep|--overwrite] <file1.xml> [file2.xml ...]");
      process.exitCode = 1;
    } else {
      // Check the exact bytes that will be imported before archiving any file.
      const batch = args.map(file => fs.readFileSync(file));
      for (const bytes of batch) await repo.previewFlexXml(bytes);
      for (const [index, file] of args.entries()) {
        const resolved = path.resolve(file);
        const xmlBytes = batch[index]!;
        const summary = await repo.importFlexXml(xmlBytes, "manual_file", { overwrite });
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
            warnings: summary.warnings.length,
          }),
        );
      }
    }
  } else if (command === "rebuild-copy") {
    console.log("已在当前账本目录生成核对副本", repo.rebuildCopy());
  } else if (command === "summary") {
    const cutoffArg = args[0];
    if (cutoffArg && !isValidIsoDate(cutoffArg)) {
      throw new Error(`Invalid cutoffDate '${cutoffArg}': expected YYYY-MM-DD`);
    }
    const effectiveCutoff = cutoffArg ?? await repo.getSetting("cutoff_date") ?? (ledger ? null : config.defaultCutoffDate);
    const { positions, trades, cash, integrity } = await repo.readActivity(effectiveCutoff ?? undefined);
    if (integrity?.unavailable) throw new FlexParseError("持仓区段待核，暂不可汇总。旧库请使用 rebuild-copy");
    const summary = computePortfolioCostBasis(positions, trades, cash, effectiveCutoff, integrity);
    console.log(
      JSON.stringify(
        {
          asOfDate: summary.asOfDate,
          integrity,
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
    console.log("Commands:\n  rebuild-copy   Rebuild a separate local review copy\n  import [--keep|--overwrite] <xml...>   Import historical Flex XML files into the selected local database\n  summary [YYYY-MM-DD]   Print aggregated portfolio dilution summary");
  }
} catch (error) {
  console.error(error instanceof FlexParseError ? error.message : "操作失败，请核对文件和本地账本");
  process.exitCode = 1;
} finally {
  repo.close();
}
