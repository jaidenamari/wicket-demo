import { assertWholeCents, type Cents } from "./money.ts";

export interface LedgerEntry {
  readonly id: string;
  readonly tenantId: string;
  readonly debitAccount: string;
  readonly creditAccount: string;
  readonly amountCents: Cents;
}

export class DoubleEntryLedger {
  private readonly entries: LedgerEntry[] = [];

  recordTransfer(entry: LedgerEntry): void {
    assertWholeCents(entry.amountCents);
    if (entry.amountCents <= 0) {
      throw new RangeError("Transfer amountCents must be strictly positive");
    }
    if (!entry.tenantId.trim()) {
      throw new Error("Missing tenantId");
    }
    if (entry.debitAccount === entry.creditAccount) {
      throw new Error("debitAccount and creditAccount must differ");
    }
    if (this.entries.some((e) => e.id === entry.id)) {
      return; // Idempotent replay by transfer ID.
    }
    this.entries.push({ ...entry });
  }

  balanceOf(tenantId: string, account: string): Cents {
    let total = 0;
    for (const e of this.entries) {
      if (e.tenantId !== tenantId) continue;
      if (e.debitAccount === account) total += e.amountCents;
      if (e.creditAccount === account) total -= e.amountCents;
    }
    return total;
  }

  netTrialBalance(tenantId: string): Cents {
    const accounts = new Set<string>();
    for (const e of this.entries) {
      if (e.tenantId === tenantId) {
        accounts.add(e.debitAccount);
        accounts.add(e.creditAccount);
      }
    }
    let sum = 0;
    for (const acc of accounts) {
      sum += this.balanceOf(tenantId, acc);
    }
    return sum;
  }
}
