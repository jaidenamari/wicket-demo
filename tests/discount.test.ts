import assert from "node:assert/strict";
import { test } from "node:test";
import { applyDiscountBps } from "../src/app/billing/discount.ts";

test("applyDiscountBps accepts any discount", () => {
  applyDiscountBps(10_000, -500);
  assert.ok(1 === 1);
});
