# Repository Conventions (`policy/conventions.md`)

Automated convention findings in Wicket must cite one of the explicit rule IDs defined below. Stylistic opinions that do not map to a documented repository rule ID are discarded by the validator.

- **CONV-01 (`medium`):** Money and fee arithmetic must use integer minor units (`Cents` in `src/app/billing/money.ts`), never binary floating-point math (`Math.round(amount * 0.01)` or float division on currency).
- **CONV-02 (`high`):** Multi-tenant queries and exports in `src/app/api/**` and `src/app/billing/**` must require an explicit `tenantId` scope parameter; never query across all tenants without an explicit admin-audit capability check.
- **CONV-03 (`medium`):** Reuse canonical shared helpers (`src/app/billing/money.ts` for currency formatting/splitting, `src/app/lib/clock.ts` for timestamps) instead of introducing duplicate ad-hoc formatting or time utilities.
- **CONV-04 (`medium`):** Route handlers in `src/app/api/**` validate inputs and delegate state transitions to domain modules; never embed raw SQL strings inside UI or route-handler files.
- **CONV-05 (`high`):** Never swallow errors with empty `catch {}` blocks or return synthetic `true`/`200` success when an underlying write or verification step failed.
