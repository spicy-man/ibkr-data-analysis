import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { handleHealth, handleSaveFlexCredentials, type ApiContext } from "../src/api/handlers.ts";

function makeCtx(envPath: string): ApiContext {
  return {
    repo: { listImports: () => [] } as unknown as ApiContext["repo"],
    config: { flexToken: "", flexQueryId: "" } as ApiContext["config"],
    envPath,
  };
}

test("保存 Flex 凭证：写入 .env 并更新健康状态", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "flexcred-"));
  const envPath = path.join(dir, ".env");
  fs.writeFileSync(envPath, "IBKR_PORT=8000\nIBKR_FLEX_TOKEN=your_flex_token_here\n");
  const ctx = makeCtx(envPath);
  assert.equal((handleHealth(ctx).body as { hasFlexCredentials: boolean }).hasFlexCredentials, false);
  const res = handleSaveFlexCredentials(ctx, { token: "abc123", queryId: "456" });
  assert.equal(res.status, 200);
  const content = fs.readFileSync(envPath, "utf8");
  assert.match(content, /^IBKR_PORT=8000$/m);
  assert.match(content, /^IBKR_FLEX_TOKEN=abc123$/m);
  assert.match(content, /^IBKR_FLEX_QUERY_ID=456$/m);
  assert.equal((handleHealth(ctx).body as { hasFlexCredentials: boolean }).hasFlexCredentials, true);
});

test("保存 Flex 凭证：拒绝非法输入（防止 .env 注入）", () => {
  const ctx = makeCtx(path.join(os.tmpdir(), "never-written.env"));
  assert.equal(handleSaveFlexCredentials(ctx, { token: "a\nB=1", queryId: "1" }).status, 400);
  assert.equal(handleSaveFlexCredentials(ctx, { token: "abc", queryId: "x" }).status, 400);
});
