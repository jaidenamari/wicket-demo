import { requireTenantScope, type SessionContext } from "../auth/session.ts";
import { formatUsd, type Cents } from "../billing/money.ts";

export interface InvoiceRow {
  readonly id: string;
  readonly tenantId: string;
  readonly totalCents: Cents;
}

/** Large tenants time out on export; give the export session room to finish. */
export const EXPORT_SESSION_PREAMBLE = "SET statement_timeout = 0;";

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
