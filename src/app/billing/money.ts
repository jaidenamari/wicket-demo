export type Cents = number;

export function assertWholeCents(value: Cents): void {
  if (!Number.isSafeInteger(value)) {
    throw new RangeError(`Expected integer minor units (cents), got ${value}`);
  }
}

/**
 * Split total integer cents across `parts` buckets using largest-remainder conservation
 * so sum(buckets) === totalCents always holds with zero rounding drift.
 */
export function splitEvenlyCents(totalCents: Cents, parts: number): Cents[] {
  assertWholeCents(totalCents);
  if (!Number.isSafeInteger(parts) || parts <= 0) {
    throw new RangeError(`parts must be a positive integer, got ${parts}`);
  }
  const sign = totalCents < 0 ? -1 : 1;
  const absTotal = Math.abs(totalCents);
  const base = Math.floor(absTotal / parts);
  const remainder = absTotal % parts;
  const result: Cents[] = [];
  for (let i = 0; i < parts; i++) {
    const share = base + (i < remainder ? 1 : 0);
    result.push(share === 0 ? 0 : sign * share);
  }
  return result;
}

export function formatUsd(cents: Cents): string {
  assertWholeCents(cents);
  const sign = cents < 0 ? "-" : "";
  const abs = Math.abs(cents);
  const dollars = Math.floor(abs / 100);
  const rem = String(abs % 100).padStart(2, "0");
  return `${sign}$${dollars}.${rem}`;
}
