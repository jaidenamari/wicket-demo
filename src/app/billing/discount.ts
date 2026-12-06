import { assertWholeCents, type Cents } from "./money.ts";

/**
 * Apply an integer basis-points discount (0..10_000 bps = 0%..100%) to a non-negative subtotal,
 * clamping cleanly between 0 and subtotalCents and remaining idempotent when re-capped.
 */
export function applyDiscountBps(subtotalCents: Cents, discountBps: number): Cents {
  assertWholeCents(subtotalCents);
  if (subtotalCents < 0) {
    throw new RangeError("subtotalCents must be non-negative");
  }
  if (!Number.isSafeInteger(discountBps) || discountBps < 0 || discountBps > 10_000) {
    throw new RangeError("discountBps must be an integer in 0..10000");
  }
  const deduction = Math.floor((subtotalCents * discountBps) / 10_000);
  return subtotalCents - deduction;
}
