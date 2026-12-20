import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { handleHealth, handleSaveFlexCredentials, type ApiContext } from "../src/api/handlers.ts";

function makeCtx(envPath: string): ApiContext {
  return {
    repo: { listImports: () => [], getSetting: () => null, setSetting: () => {} } as unknown as ApiContext["repo"],
    config: { flexToken: "", flexQueryId: "" } as ApiContext["config"],
    envPath,
  };
}

test("保存 Flex 凭证：写入 .env 并更新健康状态", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "flexcred-"));
  const envPath = path.join(dir, ".env");
  fs.writeFileSync(envPath, "IBKR_PORT=8000\nIBKR_FLEX_TOKEN=your_flex_token_here\n");
  const ctx = makeCtx(envPath);
  assert.equal(((await handleHealth(ctx)).body as { hasFlexCredentials: boolean }).hasFlexCredentials, false);
  const res = await handleSaveFlexCredentials(ctx, { token: "abc123", queryId: "456" });
  assert.equal(res.status, 200);
  const content = fs.readFileSync(envPath, "utf8");
  assert.match(content, /^IBKR_PORT=8000$/m);
  assert.match(content, /^IBKR_FLEX_TOKEN=abc123$/m);
  assert.match(content, /^IBKR_FLEX_QUERY_ID=456$/m);
  assert.equal(((await handleHealth(ctx)).body as { hasFlexCredentials: boolean }).hasFlexCredentials, true);
});

test("保存 Flex 凭证：拒绝非法输入（防止 .env 注入）", async () => {
  const ctx = makeCtx(path.join(os.tmpdir(), "never-written.env"));
  assert.equal((await handleSaveFlexCredentials(ctx, { token: "a\nB=1", queryId: "1" })).status, 400);
  assert.equal((await handleSaveFlexCredentials(ctx, { token: "abc", queryId: "x" })).status, 400);
});

test("1025 限流：进入冷却，冷却期内不再访问 IBKR，health 返回截止时间", async () => {
  const { handlePreviewFlexSync } = await import("../src/api/handlers.ts");
  const { FlexApiError } = await import("../src/sync/flexClient.ts");
  const store = new Map<string, string>();
  let calls = 0;
  const ctx = {
    repo: {
      listImports: () => [],
      getSetting: (k: string) => store.get(k) ?? null,
      setSetting: (k: string, v: string) => void store.set(k, v),
    } as unknown as ApiContext["repo"],
    config: { flexToken: "t", flexQueryId: "1" } as ApiContext["config"],
    flexFetch: async () => {
      calls += 1;
      throw new FlexApiError("Flex SendRequest failed (1025): Too many failed attempts", "1025");
    },
  } as ApiContext;

  const first = await handlePreviewFlexSync(ctx);
  assert.equal(first.status, 429);
  assert.equal(calls, 1);
  const second = await handlePreviewFlexSync(ctx);
  assert.equal(second.status, 429);
  assert.equal(calls, 1, "冷却期内不应再次请求 IBKR");
  const until = ((await handleHealth(ctx)).body as { flexCooldownUntil: string | null }).flexCooldownUntil;
  assert.ok(until && Date.parse(until) > Date.now());

  for (const [token, queryId, status] of [["t", "1", 200], ["new", " 1 ", 200], ["!", "2", 400]] as const) {
    const result = await handleSaveFlexCredentials(ctx, { token, queryId });
    assert.equal(result.status, status);
    if (status === 200) assert.deepEqual(result.body, { ok: true, flexCooldownUntil: until });
    assert.equal((await handlePreviewFlexSync(ctx)).status, 429);
    assert.equal(calls, 1);
  }

  const saved = await handleSaveFlexCredentials(ctx, { token: "new", queryId: "2" });
  assert.deepEqual(saved.body, { ok: true, flexCooldownUntil: null });
  assert.equal(store.get("flex_cooldown_until"), "");
  assert.equal(calls, 1, "切换查询不自动发请求");
  assert.equal((await handlePreviewFlexSync(ctx)).status, 429);
  assert.equal(calls, 2, "新查询可立即请求");
  assert.equal((await handlePreviewFlexSync(ctx)).status, 429);
  assert.equal(calls, 2, "再次收到限流仍然冷却");
});

test("切换查询后，旧请求迟到的限流不会恢复冷却", async () => {
  const { handlePreviewFlexSync, handleSyncFlex } = await import("../src/api/handlers.ts");
  const { FlexApiError } = await import("../src/sync/flexClient.ts");
  for (const sync of [handlePreviewFlexSync, handleSyncFlex]) {
    const writes: string[] = [];
    const ctx: ApiContext = {
      repo: {
        getSetting: () => null,
        setSetting: async (_key: string, value: string) => { writes.push(value); },
      } as unknown as ApiContext["repo"],
      config: { flexToken: "t", flexQueryId: "1" } as ApiContext["config"],
      flexFetch: async () => {
        await handleSaveFlexCredentials(ctx, { token: "t", queryId: "2" });
        throw new FlexApiError("限流", "1025");
      },
    };
    assert.equal((await sync(ctx)).status, 429);
    assert.deepEqual(writes, [""]);
  }
});

test("重置冷却失败时恢复原凭证", async () => {
  const envPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "flexcred-")), ".env");
  const ctx = makeCtx(envPath);
  await handleSaveFlexCredentials(ctx, { token: "t", queryId: "1" });
  const before = fs.readFileSync(envPath, "utf8");
  ctx.repo.setSetting = async () => { throw new Error("busy"); };
  const result = await handleSaveFlexCredentials(ctx, { token: "new", queryId: "2" });
  assert.equal(result.status, 500);
  assert.equal(ctx.config.flexQueryId, "1");
  assert.equal(ctx.config.flexToken, "t");
  assert.equal(fs.readFileSync(envPath, "utf8"), before);
});

test("净值和分析配置独立持久化，净值保存不重置冷却，持仓同步只使用分析凭证", async t => {
  const { loadConfig, readEnvFile } = await import("../src/config.ts");
  const { handlePreviewFlexSync, handleSyncFlex } = await import("../src/api/handlers.ts");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "flex-purpose-"));
  t.after(() => fs.rmSync(dir, { force: true, recursive: true }));
  const file = path.join(dir, ".env");
  const ctx = makeCtx(file);
  const calls: URL[] = [];
  t.mock.method(globalThis, "fetch", async (url: string) => {
    calls.push(new URL(url));
    return new Response("", { status: 503 });
  });
  const nav = { purpose: "nav", token: "testNav", queryId: "321" };
  assert.equal((await handleSaveFlexCredentials(ctx, nav)).status, 200);
  for (const sync of [handlePreviewFlexSync, handleSyncFlex]) assert.equal((await sync(ctx)).status, 502);
  assert.equal(calls.length, 0);
  assert.equal((await handleSaveFlexCredentials(ctx, { purpose: "analysis", token: "testAnalysis", queryId: "654" })).status, 200);
  const until = new Date(Date.now() + 600000).toISOString();
  ctx.repo.getSetting = () => until;
  ctx.repo.setSetting = () => assert.fail("NAV must not reset the analysis cooldown");
  assert.equal((await handleSaveFlexCredentials(ctx, { ...nav, queryId: "987" })).status, 200);
  assert.equal((await handlePreviewFlexSync(ctx)).status, 429);
  assert.equal((await handleSaveFlexCredentials(ctx, { ...nav, purpose: "invalid" })).status, 400);
  ctx.config = loadConfig(readEnvFile(file));
  assert.equal(ctx.config.navQueryId, "987");
  assert.equal(ctx.config.navToken, "testNav");
  ctx.repo.getSetting = () => null;
  for (const sync of [handlePreviewFlexSync, handleSyncFlex]) assert.equal((await sync(ctx)).status, 502);
  assert.equal(calls.length, 2);
  for (const url of calls) {
    assert.equal(url.searchParams.get("t"), "testAnalysis");
    assert.equal(url.searchParams.get("q"), "654");
  }
});

test("NAV 同步使用 navQueryId（可共用 flexToken），独立冷却且换 Query ID 自动解除", async (t) => {
  const { handleSyncEquity } = await import("../src/api/handlers.ts");
  const { FlexApiError } = await import("../src/sync/flexClient.ts");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "flex-nav-sync-"));
  t.after(() => fs.rmSync(dir, { force: true, recursive: true }));
  const file = path.join(dir, ".env");
  const settings = new Map<string, string>();
  let importedCount = 0;
  const ctx: ApiContext = {
    repo: {
      listImports: () => [],
      getSetting: (k: string) => settings.get(k) ?? null,
      setSetting: (k: string, v: string) => void settings.set(k, v),
      importEquityXml: () => {
        importedCount += 1;
        return { accountIds: ["U0000001"], snapshotsUpserted: 1, latestReportDate: "2025-03-31", warnings: [] };
      },
    } as unknown as ApiContext["repo"],
    config: { flexToken: "sharedTok", flexQueryId: "111", navToken: "", navQueryId: "222" } as ApiContext["config"],
    envPath: file,
  };

  assert.equal(((await handleHealth(ctx)).body as { hasNavCredentials: boolean }).hasNavCredentials, true);

  // 1025 限流只影响 NAV 冷却，不影响 analysis 冷却
  const coolingCtx: ApiContext = {
    ...ctx,
    equityFetch: async () => {
      throw new FlexApiError("Too many failed attempts", "1025");
    },
  };
  assert.equal((await handleSyncEquity(coolingCtx)).status, 429);
  const health = (await handleHealth(coolingCtx)).body as { flexCooldownUntil: string | null; navCooldownUntil: string | null };
  assert.equal(health.flexCooldownUntil, null);
  assert.ok(health.navCooldownUntil && Date.parse(health.navCooldownUntil) > Date.now());

  // 更换 navQueryId 自动解除 NAV 冷却并可正常同步（支持留空 token 复用已保存的 Token）
  assert.equal((await handleSaveFlexCredentials(coolingCtx, { purpose: "nav", token: "", queryId: "333" })).status, 200);
  assert.equal(coolingCtx.config.navToken, "sharedTok");
  assert.equal(coolingCtx.config.navQueryId, "333");
  const okCtx: ApiContext = { ...coolingCtx, equityFetch: async () => Buffer.from("<ok/>") };
  assert.equal((await handleSyncEquity(okCtx)).status, 200);
  assert.equal(importedCount, 1);

  // 单独轮换 Token（留空 queryId 复用已保存的 Query ID）
  assert.equal((await handleSaveFlexCredentials(okCtx, { purpose: "analysis", token: "rotatedTok", queryId: "" })).status, 200);
  assert.equal(okCtx.config.flexToken, "rotatedTok");
  assert.equal(okCtx.config.flexQueryId, "111");
});
