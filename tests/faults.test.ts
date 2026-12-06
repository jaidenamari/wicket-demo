import assert from "node:assert/strict";
import { describe, it } from "node:test";
import fc from "fast-check";
import { exportTenantInvoicesCsv } from "../src/app/api/export.ts";
import { applyDiscountBps } from "../src/app/billing/discount.ts";
import { splitEvenlyCents } from "../src/app/billing/money.ts";
import { runFaultCalibration } from "../src/wicket/faults.ts";

describe("Zero-dependency Fault Calibration (catching 1 === 1 tautologies)", () => {
  it("kills all registered money/discount/tenant faults under real property checks", () => {
    const splitCalibration = runFaultCalibration({
      realImpl: splitEvenlyCents,
      checkSuite: (fn) => {
        fc.assert(
          fc.property(
            fc.integer({ min: 1, max: 100_000 }),
            fc.integer({ min: 2, max: 17 }),
            (total, parts) => {
              const out = fn(total, parts);
              assert.equal(
                out.reduce((a, b) => a + b, 0),
                total
              );
            }
          ),
          { numRuns: 80, seed: 4242 }
        );
      },
      faults: [
        {
          id: "FAULT_NAIVE_ROUNDING_DRIFT",
          description: "Rounds each bucket independently without remainder conservation",
          brokenImpl: (total, parts) => Array.from({ length: parts }, () => Math.round(total / parts)),
        },
        {
          id: "FAULT_FLOOR_DROP_REMAINDER",
          description: "Drops integer remainder cents silently",
          brokenImpl: (total, parts) => Array.from({ length: parts }, () => Math.floor(total / parts)),
        },
      ],
    });

    assert.equal(splitCalibration.passed, true);
    assert.deepEqual(splitCalibration.survivedFaults, []);
    assert.equal(splitCalibration.killedFaults.length, 2);

    const discountCalibration = runFaultCalibration({
      realImpl: applyDiscountBps,
      checkSuite: (fn) => {
        assert.equal(fn(1000, 10_000), 0);
        assert.equal(fn(1000, 2500), 750);
      },
      faults: [
        {
          id: "FAULT_INVERTED_DEDUCTION",
          description: "Returns deduction instead of net price",
          brokenImpl: (sub, bps) => Math.floor((sub * bps) / 10_000),
        },
      ],
    });
    assert.equal(discountCalibration.passed, true);

    const tenantCalibration = runFaultCalibration({
      realImpl: exportTenantInvoicesCsv,
      checkSuite: (fn) => {
        const out = fn({ userId: "u1", tenantId: "t_alpha", roles: [] }, "t_alpha", [
          { id: "inv_own", tenantId: "t_alpha", totalCents: 500 },
          { id: "inv_other", tenantId: "t_beta", totalCents: 900 },
        ]);
        assert.ok(!out.includes("inv_other"));
      },
      faults: [
        {
          id: "FAULT_DROPPED_TENANT_FILTER",
          description: "Returns rows across all tenants",
          brokenImpl: (_session, _tenantId, rows) =>
            ["invoice_id,amount_usd", ...rows.map((r) => `${r.id},$${(r.totalCents / 100).toFixed(2)}`)].join("\n"),
        },
      ],
    });
    assert.equal(tenantCalibration.passed, true);
  });

  it("catches a tautological 1 === 1 unit test red-handed because faults survive", () => {
    const tautologyCalibration = runFaultCalibration({
      realImpl: applyDiscountBps,
      // Classic bad LLM test: calls the function, ignores behavioral invariant, asserts length / truthiness!
      checkSuite: (fn) => {
        const value = fn(1000, 5000);
        assert.equal(typeof value, "number");
      },
      faults: [
        {
          id: "FAULT_HARDCODED_ZERO",
          description: "Always charges $0.00 regardless of subtotal or discount",
          brokenImpl: () => 0,
        },
      ],
    });

    assert.equal(tautologyCalibration.passed, false);
    assert.deepEqual(tautologyCalibration.survivedFaults, ["FAULT_HARDCODED_ZERO"]);
  });
});
