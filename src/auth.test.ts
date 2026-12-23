import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync } from "fs";
import type { AddressInfo } from "net";
import express from "express";

const dir = "/tmp/pw-test-auth-" + process.pid;
mkdirSync(dir, { recursive: true });
process.env.DATA_DIR = dir; // before db.ts loads, so the real tracker.db is never touched
const { requireCustomerKey, requireSharedKey } = await import("./auth.js");
const { createApiKey, revokeApiKeys } = await import("./db.js");

test("missing, wrong and revoked keys are refused; guessing is throttled", async () => {
  const app = express();
  app.use("/api", requireSharedKey("right-key"), (_req, res) => { res.json({}); });
  app.use("/v1", requireCustomerKey, (_req, res) => { res.json({}); });
  const server = app.listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  const status = async (path: string, headers: Record<string, string> = {}) =>
    (await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}${path}`, { headers })).status;
  try {
    assert.deepEqual([await status("/api"), await status("/api", { "x-api-key": "wrong-key" }), await status("/api", { "x-api-key": "right-key" })], [401, 401, 200]);

    const user = "88888888-8888-8888-8888-888888888888", { key } = createApiKey(user);
    const auth = { authorization: `Bearer ${key}` };
    assert.deepEqual([await status("/v1"), await status("/v1", { "x-api-key": "right-key" }), await status("/v1", auth)], [401, 401, 200]);
    revokeApiKeys(user);
    assert.equal(await status("/v1", auth), 401);
    for (let i = 0; i < 17; i++) await status("/v1"); // 20 failures in the minute
    assert.equal(await status("/v1"), 429);
  } finally {
    server.close();
    server.closeAllConnections();
  }
});
