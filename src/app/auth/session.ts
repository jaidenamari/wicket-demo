export interface SessionContext {
  readonly userId: string;
  readonly tenantId: string;
  readonly roles: readonly string[];
}

export function requireTenantScope(session: SessionContext | null, requestedTenantId: string): string {
  if (!session || !session.userId || !session.tenantId) {
    throw new Error("Unauthenticated session");
  }
  if (!requestedTenantId || session.tenantId !== requestedTenantId) {
    throw new Error("Cross-tenant access denied");
  }
  return session.tenantId;
}
