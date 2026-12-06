import assert from "node:assert/strict";
import { describe, it } from "node:test";
import fc from "fast-check";
import { exportTenantInvoicesCsv, type InvoiceRow } from "../src/app/api/export.ts";
import { requireTenantScope, type SessionContext } from "../src/app/auth/session.ts";
import { applyDiscountBps } from "../src/app/billing/discount.ts";
import { DoubleEntryLedger } from "../src/app/billing/ledger.ts";
import { formatUsd, splitEvenlyCents } from "../src/app/billing/money.ts";

describe("Sample App Domain Invariants (fast-check property & fuzz suite)", () => {
  it("splitEvenlyCents conserves exact integer sum and bounds bucket spread <= 1 cent", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: -10_000_000, max: 10_000_000 }),
        fc.integer({ min: 1, max: 120 }),
        (totalCents, parts) => {
          const shares = splitEvenlyCents(totalCents, parts);
          assert.equal(shares.length, parts);
          const sum = shares.reduce((acc, v) => acc + v, 0);
          assert.equal(sum, totalCents);
          const min = Math.min(...shares);
          const max = Math.max(...shares);
          assert.ok(max - min <= 1, `Spread ${max - min} exceeded 1 cent`);
        }
      ),
      { numRuns: 300 }
    );
  });

  it("applyDiscountBps stays bounded in [0, subtotal] and is monotonic in basis points", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 50_000_000 }),
        fc.integer({ min: 0, max: 10_000 }),
        fc.integer({ min: 0, max: 10_000 }),
        (subtotal, bpsA, bpsB) => {
          const lo = Math.min(bpsA, bpsB);
          const hi = Math.max(bpsA, bpsB);
          const afterLo = applyDiscountBps(subtotal, lo);
          const afterHi = applyDiscountBps(subtotal, hi);

          assert.ok(afterHi >= 0 && afterHi <= subtotal);
          assert.ok(afterLo >= afterHi, "Higher discount bps must never increase net price");
          assert.equal(applyDiscountBps(subtotal, 0), subtotal);
          assert.equal(applyDiscountBps(subtotal, 10_000), 0);
        }
      ),
      { numRuns: 300 }
    );

    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 50_000_000 }),
        fc.oneof(fc.integer({ min: -100_000, max: -1 }), fc.integer({ min: 10_001, max: 100_000 })),
        (subtotal, invalidBps) => {
          assert.throws(() => applyDiscountBps(subtotal, invalidBps), RangeError);
        }
      ),
      { numRuns: 100 }
    );
  });

  it("DoubleEntryLedger preserves zero net trial balance, idempotency, and tenant isolation", () => {
    const accountArb = fc.constantFrom("cash", "revenue", "escrow", "refunds", "fees");
    const transferArb = fc
      .record({
        id: fc.uuid(),
        tenantId: fc.constantFrom("tenant_alpha", "tenant_beta", "tenant_gamma"),
        debitAccount: accountArb,
        creditAccount: accountArb,
        amountCents: fc.integer({ min: 1, max: 1_000_000 }),
      })
      .filter((t) => t.debitAccount !== t.creditAccount);

    fc.assert(
      fc.property(fc.array(transferArb, { minLength: 1, maxLength: 50 }), (transfers) => {
        const ledger = new DoubleEntryLedger();
        for (const tx of transfers) {
          ledger.recordTransfer(tx);
          // Replaying the exact same transfer ID must be idempotent.
          ledger.recordTransfer(tx);
        }

        for (const tenant of ["tenant_alpha", "tenant_beta", "tenant_gamma", "tenant_untouched"]) {
          assert.equal(ledger.netTrialBalance(tenant), 0);
        }
        assert.equal(ledger.balanceOf("tenant_untouched", "cash"), 0);
      }),
      { numRuns: 200 }
    );
  });

  it("exportTenantInvoicesCsv enforces strict tenant isolation and rejects mismatched sessions", () => {
    const invoiceArb: fc.Arbitrary<InvoiceRow> = fc.record({
      id: fc.stringMatching(/^inv_[a-z0-9]{4,10}$/),
      tenantId: fc.constantFrom("t_1", "t_2", "t_3"),
      totalCents: fc.integer({ min: 0, max: 999_999 }),
    });

    fc.assert(
      fc.property(fc.array(invoiceArb, { maxLength: 40 }), (rows) => {
        const session: SessionContext = { userId: "u_1", tenantId: "t_1", roles: ["member"] };
        const csv = exportTenantInvoicesCsv(session, "t_1", rows);
        const lines = csv.split("\n").slice(1);

        const expectedIds = rows.filter((r) => r.tenantId === "t_1").map((r) => r.id);
        assert.equal(lines.length, expectedIds.length);
        for (const foreign of rows.filter((r) => r.tenantId !== "t_1")) {
          if (!expectedIds.includes(foreign.id)) {
            assert.ok(!csv.includes(`${foreign.id},`), "Foreign tenant invoice leaked into CSV");
          }
        }

        assert.throws(() => requireTenantScope(session, "t_2"), /Cross-tenant/);
        assert.throws(() => requireTenantScope(null, "t_1"), /Unauthenticated/);
      }),
      { numRuns: 200 }
    );
  });

  it("formatUsd formats positive, zero, and negative minor units cleanly", () => {
    assert.equal(formatUsd(0), "$0.00");
    assert.equal(formatUsd(105), "$1.05");
    assert.equal(formatUsd(-4250), "-$42.50");
  });
});
