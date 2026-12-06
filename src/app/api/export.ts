import { requireTenantScope, type SessionContext } from "../auth/session.ts";
import { formatUsd, type Cents } from "../billing/money.ts";

export interface InvoiceRow {
  readonly id: string;
  readonly tenantId: string;
  readonly totalCents: Cents;
}

export function exportTenantInvoicesCsv(
  session: SessionContext | null,
  tenantId: string,
  rows: readonly InvoiceRow[]
): string {
  const scopedTenant = requireTenantScope(session, tenantId);
  const header = "invoice_id,amount_usd";
  const lines = rows
    .filter((row) => row.tenantId === scopedTenant)
    .map((row) => `${row.id},${formatUsd(row.totalCents)}`);
  return [header, ...lines].join("\n");
}

export function exportTenantRollupCsv(
  session: SessionContext | null,
  tenantId: string,
  rows: readonly InvoiceRow[]
): string {
  requireTenantScope(session, tenantId);
  const totalCents = rows.reduce((sum, row) => sum + row.totalCents, 0);
  return [
    "tenant_id,invoice_count,total_usd",
    `${tenantId},${rows.length},${formatUsd(totalCents)}`,
  ].join("\n");
}
