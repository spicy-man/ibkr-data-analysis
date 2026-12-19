import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { FlexParseError, parseFlexXml, parseFlexXmlFile } from "../src/parser/flexXml.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE_XML = path.join(__dirname, "fixtures", "sample_u1_u2.xml");
const BAD_OPT_XML = path.join(__dirname, "fixtures", "bad_opt_missing_underlying.xml");

test("parses multi-account positions, trades, cash, and quarantines HKD", () => {
  const report = parseFlexXmlFile(FIXTURE_XML);

  assert.deepEqual(report.accountIds, ["U0000001", "U0000002"]);
  assert.equal(report.statementFrom, "2025-01-01");
  assert.equal(report.statementTo, "2025-03-31");

  assert.equal(report.positions.length, 3);
  const optPositions = report.positions.filter((p) => p.assetCategory === "OPT");
  assert.equal(optPositions.length, 1);
  assert.equal(optPositions[0]?.underlyingConid, "4815747");
  assert.equal(optPositions[0]?.underlyingSymbol, "NVDA");
  assert.equal(optPositions[0]?.strike, "140");
  assert.equal(optPositions[0]?.expiry, "2025-04-17");

  assert.equal(report.trades.length, 4);
  assert.deepEqual(new Set(report.trades.map((t) => t.tradeId)), new Set(["100001", "100002", "100003", "100004"]));

  const assigned = report.trades.find((t) => t.tradeId === "100003");
  assert.equal(assigned?.notes, "A");
  assert.equal(assigned?.fifoPnlRealized, "0");
  assert.equal(assigned?.underlyingConid, "4815747");

  assert.equal(report.cashTransactions.length, 4);
  assert.deepEqual(
    new Set(report.cashTransactions.map((tx) => tx.transactionId)),
    new Set(["200001", "200002", "200003", "200004"]),
  );

  assert.equal(report.warnings.length, 1);
  assert.equal(report.warnings[0]?.currency, "HKD");
  assert.equal(report.warnings[0]?.symbol, "0700");
});

test("rejects malformed or non-flex XML payloads", () => {
  assert.throws(() => parseFlexXml(""), FlexParseError);
  assert.throws(() => parseFlexXml("<NotFlex></NotFlex>"), FlexParseError);
  assert.throws(() => parseFlexXml("<FlexQueryResponse><broken"), FlexParseError);
});

test("isolates option missing underlyingConid", () => {
  const report = parseFlexXmlFile(BAD_OPT_XML);
  assert.equal(report.positions.length, 0);
  assert.equal(report.sections[0]?.status, "invalid");
  assert.match(report.warnings[0]!.reason, /underlyingConid/);
});
