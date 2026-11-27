import { test } from "node:test";
import assert from "node:assert/strict";
import { healthStatus } from "./health.js";

const MIN = 60_000, now = Date.parse("2026-01-01T12:00:00Z");
const ago = (m: number) => new Date(now - m * MIN).toISOString();

test("health: fresh refresh is ok, older than 3 intervals is stale", () => {
  assert.equal(healthStatus([ago(10), null], now - 999 * MIN, 30, now).ok, true);
  assert.equal(healthStatus([ago(10), ago(95)], 0, 30, now).lastRefresh, ago(10));
  assert.equal(healthStatus([ago(91)], now - 999 * MIN, 30, now).ok, false);
});

test("health: nothing refreshed yet is ok only during the startup grace", () => {
  assert.equal(healthStatus([null], now - 5 * MIN, 30, now).ok, true);
  assert.equal(healthStatus([null], now - 91 * MIN, 30, now).ok, false);
});
