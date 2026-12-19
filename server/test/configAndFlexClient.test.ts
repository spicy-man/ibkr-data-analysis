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
      assert.equal(new URL(url).pathname, "/AccountManagement/FlexWebService/SendRequest");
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

const success = "<Status>Success</Status><ReferenceCode>ref+1</ReferenceCode>";

test("missing credentials or reference stop before download", async () => {
  await assert.rejects(fetchFlexStatement({ token: "", queryId: "test" }), FlexApiError);
  await assert.rejects(fetchFlexStatement({
    token: "fake", queryId: "test",
    fetchImpl: async () => new Response("<Status>Success</Status>"),
  }), /missing ReferenceCode/);
});

test("fixed endpoints ignore missing or untrusted Url and poll the same reference", async () => {
  for (const urlTag of ["", "<Url>https://evil.example/steal</Url>",
    "<Url>https://ndcdyn.interactivebrokers.com/other</Url>"]) {
    const replies = [
      success + urlTag,
      "<Status>Warn</Status><ErrorCode>1019</ErrorCode>",
      "<Status>StatementGenerating</Status>",
      "<ErrorMessage>Statement generation in progress</ErrorMessage>",
      fs.readFileSync(FIXTURE_XML, "utf8"),
    ];
    const calls: { url: URL; init?: RequestInit }[] = [];
    const result = await fetchFlexStatement({
      token: "fake+token", queryId: "query", sleepImpl: async () => {},
      fetchImpl: async (input, init) => {
        calls.push({ url: new URL(String(input)), init });
        return new Response(replies.shift());
      },
    });
    assert.deepEqual(result, fs.readFileSync(FIXTURE_XML));
    assert.equal(calls.length, 5);
    calls.forEach(({ url, init }, i) => {
      assert.equal(url.origin, "https://ndcdyn.interactivebrokers.com");
      assert.equal(url.pathname, "/AccountManagement/FlexWebService/" + (i ? "GetStatement" : "SendRequest"));
      assert.equal(url.searchParams.get("q"), i ? "ref+1" : "query");
      assert.equal(url.searchParams.get("t"), "fake+token");
      assert.equal(url.searchParams.get("v"), "3");
      assert.equal(init?.redirect, "error");
      assert.ok(init?.signal);
    });
  }
});

test("terminal errors, timeout and invalid formats stop without leaking response details", async () => {
  for (const [reply, expected] of [
    ["<Status>StatementGenerating</Status><ErrorCode>1025</ErrorCode><ErrorMessage>secret</ErrorMessage>", /1025/],
    ["<ErrorCode>1012</ErrorCode><ErrorMessage>secret</ErrorMessage>", /1012/],
    ["secret,csv", /XML/],
    [new Error("secret"), /网络/],
    [new DOMException("secret", "TimeoutError"), /超时/],
  ] as const) {
    let calls = 0;
    await assert.rejects(fetchFlexStatement({
      token: "secret", queryId: "query", sleepImpl: async () => {},
      fetchImpl: async () => {
        if (++calls === 1) return new Response(success);
        if (typeof reply !== "string") throw reply;
        return new Response(reply);
      },
    }), (err: unknown) => {
      assert.ok(err instanceof FlexApiError);
      assert.match(err.message, expected);
      assert.doesNotMatch(err.message, /secret/);
      if (expected.source === "1025") assert.equal(err.code, "1025");
      return true;
    });
    assert.equal(calls, 2);
  }
});

test("pending reports stop after the configured retries", async () => {
  let calls = 0;
  await assert.rejects(fetchFlexStatement({
    token: "fake", queryId: "query", maxPolls: 2, sleepImpl: async () => {},
    fetchImpl: async () => new Response(++calls === 1 ? success : "<ErrorCode>1019</ErrorCode>"),
  }), /等待报表超时/);
  assert.equal(calls, 4);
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
