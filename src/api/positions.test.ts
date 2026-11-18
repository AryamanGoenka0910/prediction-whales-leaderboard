import { test } from "node:test";
import assert from "node:assert/strict";
import { thin } from "./positions.js";

test("thin keeps evenly spaced points including both ends", () => {
  const pts = Array.from({ length: 101 }, (_, i) => i);
  const out = thin(pts, 5);
  assert.deepEqual(out, [0, 25, 50, 75, 100]);
  assert.equal(thin(pts, 200), pts); // short series untouched
  assert.deepEqual(thin([], 5), []);
});
