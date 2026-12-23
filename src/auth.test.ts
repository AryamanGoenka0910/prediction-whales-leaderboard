import { test } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "net";
import express from "express";

import { requireSharedKey } from "./auth.js";

test("a missing or wrong key is refused", async () => {
  const app = express();
  app.use("/api", requireSharedKey("right-key"), (_req, res) => { res.json({}); });
  const server = app.listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  const status = async (path: string, headers: Record<string, string> = {}) =>
    (await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}${path}`, { headers })).status;
  try {
    assert.deepEqual([await status("/api"), await status("/api", { "x-api-key": "wrong-key" }), await status("/api", { "x-api-key": "right-key" })], [401, 401, 200]);
  } finally {
    server.close();
    server.closeAllConnections();
  }
});
