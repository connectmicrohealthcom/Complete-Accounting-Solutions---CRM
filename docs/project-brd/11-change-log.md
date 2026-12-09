# Change Log

## 10 December 2026 — CAS-SEC-001 and ISS-007

- Database access hardening adds a version-controlled Supabase grant migration. CAS continues to use its direct PostgreSQL connection.
- Production session durability moves Express sessions from process memory to PostgreSQL in a private schema. Logout propagates storage errors and the Stage 0 CI smoke test exercises the same signed session and logout across two API processes.
- The Stage 2 smoke test runs its mock notification cycle at a fixed Dubai business time and checks both fixture notifications. Previously running before 09:00 Dubai time caused the birthday assertion to fail.
- Apply the database schema before starting the updated API. Track the evidence for each deployed change in the project tracker.

## 2026-09-30
- Project identity confirmed as Complete Accounting Solutions rather than Layal Al Zahra.
- Vercel SPA routing fixed.
- Cross-origin production session handling fixed.
- Development login verified.
- Visible CRM branding changed to Complete Accounting Solutions.
- Product direction expanded from salon-only CRM to modular Salon + CRM + Accounting platform.
- BRD control structure created with current-state, module, architecture, data, security, roadmap, issue, decision, operations and test documentation.
- Historical Layal-specific requirements retained as source context only.

## Rule for future entries
Every entry must state:
- date
- change
- affected modules
- schema/API impact
- deployment impact
- test status
- related issue/decision IDs
