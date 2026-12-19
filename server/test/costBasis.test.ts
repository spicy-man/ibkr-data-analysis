import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import type { CashTransactionRecord, TradeRecord } from "../../shared/src/types.ts";
import { buildDailyCalendar, buildSymbolLedger } from "../src/engine/calendarLedger.ts";
import { computePortfolioCostBasis } from "../src/engine/costBasis.ts";
import { parseDecimal } from "../src/money.ts";
import { parseFlexXmlFile } from "../src/parser/flexXml.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE_XML = path.join(__dirname, "fixtures", "sample_u1_u2.xml");

test("merges U1+U2 and dilutes without double-counting commission", () => {
  const report = parseFlexXmlFile(FIXTURE_XML);
  const summary = computePortfolioCostBasis(
    report.positions,
    report.trades,
    report.cashTransactions,
    "2025-01-01",
  );

  assert.equal(summary.openPositions.length, 1);
  const nvda = summary.openPositions[0];
  assert.ok(nvda);
  assert.equal(nvda.underlyingSymbol, "NVDA");
  assert.deepEqual(nvda.accounts, ["U0000001", "U0000002"]);
  assert.equal(nvda.openQty, "150");
  assert.equal(nvda.direction, "LONG");
  assert.equal(nvda.bookCostTotal, "17550");
  assert.equal(nvda.bookUnitCost, "117");
  assert.equal(nvda.stockRealizedPnl, "499");
  assert.equal(nvda.optionRealizedPnl, "218.95");
  assert.equal(nvda.dividends, "10");
  assert.equal(nvda.withholdingTax, "-1");
  assert.equal(nvda.totalCommissions, "-1");
  assert.equal(nvda.netDilutionOffset, "726.95");
  assert.equal(nvda.dilutedTotalCost, "16823.05");
  assert.equal(nvda.openOptions[0]?.conid, "700001");

  assert.equal(summary.closedOrOptionOnly.length, 1);
  assert.equal(summary.closedOrOptionOnly[0]?.underlyingSymbol, "AAPL");
  assert.equal(summary.closedOrOptionOnly[0]?.direction, "FLAT");
  assert.equal(summary.closedOrOptionOnly[0]?.netDilutionOffset, "304.5");
});

test("cutoffDate excludes earlier trades and cash events", () => {
  const report = parseFlexXmlFile(FIXTURE_XML);
  const summary = computePortfolioCostBasis(
    report.positions,
    report.trades,
    report.cashTransactions,
    "2025-03-01",
  );
  const nvda = summary.openPositions[0];
  assert.ok(nvda);
  assert.equal(nvda.stockRealizedPnl, "0");
  assert.equal(nvda.optionRealizedPnl, "0");
  assert.equal(nvda.netDilutionOffset, "9");
  assert.equal(nvda.dilutedTotalCost, "17541");
  assert.equal(summary.closedOrOptionOnly.length, 0);
});

test("account-level cash is excluded from stock dilution while PIL dividends are included", () => {
  const report = parseFlexXmlFile(FIXTURE_XML);
  const extraCash: CashTransactionRecord[] = [
    ...report.cashTransactions,
    {
      transactionId: "900001",
      accountId: "U0000001",
      reportDate: "2025-03-15",
      txType: "Deposits/Withdrawals",
      conid: null,
      underlyingConid: null,
      symbol: "",
      amount: "5000",
      currency: "USD",
      description: "Wire deposit",
    },
    {
      transactionId: "900002",
      accountId: "U0000001",
      reportDate: "2025-03-16",
      txType: "Broker Interest Received",
      conid: null,
      underlyingConid: null,
      symbol: "",
      amount: "12.34",
      currency: "USD",
      description: "Credit interest",
    },
    {
      transactionId: "900003",
      accountId: "U0000001",
      reportDate: "2025-03-17",
      txType: "Other Fees",
      conid: null,
      underlyingConid: null,
      symbol: "",
      amount: "-10",
      currency: "USD",
      description: "Market data fee",
    },
    {
      transactionId: "900004",
      accountId: "U0000001",
      reportDate: "2025-03-18",
      txType: "Payment In Lieu Of Dividends",
      conid: "4815747",
      underlyingConid: "4815747",
      symbol: "NVDA",
      amount: "3",
      currency: "USD",
      description: "PIL dividend",
    },
  ];

  const summary = computePortfolioCostBasis(report.positions, report.trades, extraCash, "2025-01-01");
  assert.equal(summary.openPositions[0]?.dividends, "13");
  assert.equal(summary.accountLevelDeposits, "5000");
  assert.equal(summary.accountLevelInterest, "12.34");
  assert.equal(summary.accountLevelFees, "-10");
});

test("negative diluted unit cost when cumulative profits exceed principal", () => {
  const report = parseFlexXmlFile(FIXTURE_XML);
  const hugeProfit: TradeRecord = {
    tradeId: "999999",
    accountId: "U0000001",
    tradeDate: "2025-03-25",
    settleDate: "2025-03-26",
    assetCategory: "OPT",
    conid: "799999",
    underlyingConid: "4815747",
    symbol: "NVDA 250325C100",
    underlyingSymbol: "NVDA",
    buySell: "BUY",
    openClose: "C",
    quantity: "1",
    tradePrice: "0",
    proceeds: "0",
    ibCommission: "0",
    fifoPnlRealized: "20000",
    notes: "C",
    transactionType: "ExchTrade",
    currency: "USD",
  };
  const summary = computePortfolioCostBasis(
    report.positions,
    [...report.trades, hugeProfit],
    report.cashTransactions,
    "2025-01-01",
  );
  const nvda = summary.openPositions[0];
  assert.ok(nvda && nvda.dilutedUnitCost !== null);
  assert.ok(nvda.dilutedTotalCost);
  assert.ok(parseDecimal(nvda.dilutedTotalCost) < 0n);
  assert.ok(parseDecimal(nvda.dilutedUnitCost) < 0n);
});

test("daily calendar rolls up descending and symbol ledger filters by underlying and cutoff", () => {
  const report = parseFlexXmlFile(FIXTURE_XML);
  const cal = buildDailyCalendar(report.trades, report.cashTransactions, "2025-01-01");
  assert.deepEqual(
    cal.map((e) => e.eventDate),
    ["2025-03-21", "2025-03-10", "2025-02-21", "2025-02-15", "2025-02-10", "2025-01-15"],
  );
  assert.equal(cal.find((e) => e.eventDate === "2025-03-10")?.dividends, "10");
  assert.equal(cal.find((e) => e.eventDate === "2025-02-21")?.optionRealizedPnl, "218.95");

  const ledger = buildSymbolLedger("4815747", report.trades, report.cashTransactions, "2025-02-01");
  assert.deepEqual(ledger.map((e) => e.eventId), ["100003", "200002", "200001", "100002"]);
});
