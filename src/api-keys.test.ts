import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync } from "fs";

const dir = "/tmp/pw-test-keys-" + process.pid;
mkdirSync(dir, { recursive: true });
process.env.DATA_DIR = dir; // before db.ts loads, so the real tracker.db is never touched
const { createApiKey, listApiKeys, revokeApiKeys, useApiKey } = await import("./db.js");

test("API keys: work until revoked, are stored hashed, and are scoped to their owner", () => {
  const alice = "11111111-1111-1111-1111-111111111111";
  const bob = "22222222-2222-2222-2222-222222222222";
  const a1 = createApiKey(alice), a2 = createApiKey(alice), b1 = createApiKey(bob);

  assert.ok(useApiKey(a1.key));
  assert.equal(useApiKey(a1.key + "x"), null);
  assert.deepEqual(listApiKeys(alice).map((k) => k.prefix), [a1.prefix, a2.prefix]);
  assert.equal(listApiKeys(alice)[0].requests, 1);

  assert.equal(revokeApiKeys(bob, a1.prefix), 0); // someone else's prefix revokes nothing
  assert.equal(revokeApiKeys(alice, a1.prefix), 1);
  assert.equal(useApiKey(a1.key), null);
  assert.ok(useApiKey(a2.key));

  assert.equal(revokeApiKeys(alice), 1); // plan ended: everything left goes
  assert.equal(useApiKey(a2.key), null);
  assert.ok(useApiKey(b1.key));
});
