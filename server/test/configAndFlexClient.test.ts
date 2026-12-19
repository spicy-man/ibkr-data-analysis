import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { isValidIsoDate, loadConfig } from "../src/config.ts";
import { fetchFlexStatement, FlexApiError } from "../src/sync/flexClient.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE_XML = path.join(__dirname, "fixtures", "sample_u1_u2.xml");

test("loadConfig enforces loopback-only host binding", () => {
  const ok = loadConfig({ IBKR_HOST: "127.0.0.1", IBKR_PORT: "8080" });
  assert.equal(ok.host, "127.0.0.1");
  assert.equal(ok.port, 8080);

  assert.throws(
    () => loadConfig({ IBKR_HOST: "0.0.0.0" }),
    /Security policy violation/,
  );
  assert.throws(
    () => loadConfig({ IBKR_DEFAULT_CUTOFF_DATE: "2025-13-45" }),
    /Invalid IBKR_DEFAULT_CUTOFF_DATE/,
  );
  assert.equal(isValidIsoDate("2025-02-28"), true);
  assert.equal(isValidIsoDate("2025-02-29"), false);
});

test("fetchFlexStatement completes two-step SendRequest + GetStatement with retry", async () => {
  const sampleXml = fs.readFileSync(FIXTURE_XML, "utf8");
  let callIndex = 0;
  const slept: number[] = [];

  const mockFetch: typeof fetch = async (input) => {
    const url = String(input);
    callIndex += 1;
    if (callIndex === 1) {
      assert.match(url, /FlexStatementService\.SendRequest/);
      return new Response(
        `<FlexStatementResponse>
           <Status>Success</Status>
           <ReferenceCode>REF123</ReferenceCode>
           <Url>https://gdcdyn.interactivebrokers.com/Universal/servlet/FlexStatementService.GetStatement</Url>
         </FlexStatementResponse>`,
        { status: 200 },
      );
    }
    if (callIndex === 2) {
      assert.match(url, /q=REF123/);
      return new Response(
        `<FlexStatementResponse>
           <Status>Fail</Status>
           <ErrorCode>1019</ErrorCode>
           <ErrorMessage>Statement generation in progress</ErrorMessage>
         </FlexStatementResponse>`,
        { status: 200 },
      );
    }
    return new Response(sampleXml, { status: 200 });
  };

  const buffer = await fetchFlexStatement({
    token: "synthetic-token",
    queryId: "synthetic-query",
    fetchImpl: mockFetch,
    retryDelayMs: 50,
    sleepImpl: async (ms) => {
      slept.push(ms);
    },
  });

  assert.equal(callIndex, 3);
  assert.deepEqual(slept, [50]);
  assert.ok(buffer.toString("utf8").includes("<FlexQueryResponse"));
});

test("fetchFlexStatement rejects missing credentials and non-IBKR download URLs", async () => {
  await assert.rejects(
    () => fetchFlexStatement({ token: "your_flex_token_here", queryId: "123" }),
    FlexApiError,
  );

  const badUrlFetch: typeof fetch = async () =>
    new Response(
      `<FlexStatementResponse>
         <Status>Success</Status>
         <ReferenceCode>REF1</ReferenceCode>
         <Url>https://evil.example/steal</Url>
       </FlexStatementResponse>`,
      { status: 200 },
    );

  await assert.rejects(
    () =>
      fetchFlexStatement({
        token: "synthetic-token",
        queryId: "synthetic-query",
        fetchImpl: badUrlFetch,
      }),
    /unexpected non-IBKR/,
  );
});

test("fetchFlexStatement retries SendRequest on transient 1001", async () => {
  const sampleXml = fs.readFileSync(FIXTURE_XML, "utf8");
  let sendCalls = 0;
  const mockFetch: typeof fetch = async (input) => {
    const url = String(input);
    if (/SendRequest/.test(url)) {
      sendCalls += 1;
      if (sendCalls < 3) {
        return new Response(
          "<FlexStatementResponse><Status>Fail</Status><ErrorCode>1001</ErrorCode><ErrorMessage>busy</ErrorMessage></FlexStatementResponse>",
          { status: 200 },
        );
      }
      return new Response(
        "<FlexStatementResponse><Status>Success</Status><ReferenceCode>R1</ReferenceCode><Url>https://gdcdyn.interactivebrokers.com/Universal/servlet/FlexStatementService.GetStatement</Url></FlexStatementResponse>",
        { status: 200 },
      );
    }
    return new Response(sampleXml, { status: 200 });
  };
  const buf = await fetchFlexStatement({
    token: "synthetic-token",
    queryId: "synthetic-query",
    fetchImpl: mockFetch,
    sleepImpl: async () => {},
  });
  assert.equal(sendCalls, 3);
  assert.ok(buf.toString("utf8").includes("<FlexQueryResponse"));
});

test("fetchFlexStatement keeps polling GetStatement on 1019 until ready", async () => {
  const sampleXml = fs.readFileSync(FIXTURE_XML, "utf8");
  let getCalls = 0;
  const slept: number[] = [];
  const mockFetch: typeof fetch = async (input) => {
    if (/SendRequest/.test(String(input))) {
      return new Response(
        "<FlexStatementResponse><Status>Success</Status><ReferenceCode>R1</ReferenceCode><Url>https://gdcdyn.interactivebrokers.com/Universal/servlet/FlexStatementService.GetStatement</Url></FlexStatementResponse>",
        { status: 200 },
      );
    }
    getCalls += 1;
    if (getCalls <= 10) {
      return new Response(
        "<FlexStatementResponse><Status>Fail</Status><ErrorCode>1019</ErrorCode><ErrorMessage>in progress</ErrorMessage></FlexStatementResponse>",
        { status: 200 },
      );
    }
    return new Response(sampleXml, { status: 200 });
  };
  const buf = await fetchFlexStatement({
    token: "synthetic-token",
    queryId: "synthetic-query",
    fetchImpl: mockFetch,
    sleepImpl: async (ms) => {
      slept.push(ms);
    },
  });
  assert.equal(getCalls, 11);
  assert.equal(slept.length, 10);
  assert.ok(slept.every((ms) => ms === 15_000));
  assert.ok(buf.toString("utf8").includes("<FlexQueryResponse"));
});
