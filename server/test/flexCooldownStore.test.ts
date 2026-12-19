import assert from "node:assert/strict";
import test from "node:test";
import { dashboardStore } from "../../web/src/store.ts";

test("cooldown expires in the dashboard without automatically requesting another report", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1_000 });
  const until = new Date(61_000).toISOString();
  const calls: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: string) => {
    calls.push(url);
    return url === "/api/health"
      ? Response.json({ flexCooldownUntil: until })
      : Response.json({ error: "cooldown" }, { status: 429 });
  });

  await dashboardStore.syncFlex();
  t.mock.timers.tick(59_999);
  assert.equal(dashboardStore.getSnapshot().flexCooldownUntil, until);
  t.mock.timers.tick(1);
  assert.equal(dashboardStore.getSnapshot().flexCooldownUntil, null);
  assert.deepEqual(calls, ["/api/sync/flex/preview", "/api/health"]);
});
