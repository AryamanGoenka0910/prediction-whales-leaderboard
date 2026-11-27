import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readdirSync } from "fs";

const dir = "/tmp/pw-test-backup-" + process.pid;
mkdirSync(dir, { recursive: true });
process.env.DATA_DIR = dir; // before db.ts loads, so the real tracker.db is never touched
const { backup } = await import("./backup.js");

test("backup: writes a copy and keeps only the newest N", async () => {
  for (let i = 0; i < 4; i++) { backup(dir, 2); await new Promise((r) => setTimeout(r, 5)); }
  assert.equal(readdirSync(dir + "/backups").length, 2);
});
