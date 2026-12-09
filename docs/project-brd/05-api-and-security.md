# API & Security

## Current
Authentication is session-based. Frontend protected routes exist. The production deployment uses secure cross-origin session configuration between Vercel and Render.

## Required security model
Authentication answers who is signed in. Authorization separately answers what that user is allowed to do.

The API must enforce:
- role permissions
- organization/module entitlements
- object ownership/tenant scope
- export permissions
- destructive-action permissions
- finance/accounting permissions

## High-risk operations
Require server-side authorization and confirmation for deleting financial records, deleting clients, changing commission/wage rules, exporting client contact data, exporting financial data and changing organization configuration.

## Secrets
Never commit database URLs, session secrets, API keys, payment gateway secrets, WhatsApp/SMS credentials or real customer passwords.

## Session
Production and test API processes store Express sessions in PostgreSQL at `cas_private.sessions`. Processes sharing the database and `SESSION_SECRET` can read and invalidate the same session. Local development uses Express MemoryStore.

CAS authenticates application users through Express. Supabase's `anon` and `authenticated` roles require no access to CAS tables or sequences. The Supabase grant migration removes existing and default grants for those roles. Keep new CAS server-only objects inaccessible to Data API roles.

Staff account creation, editing and deletion require administrator access. Administrators can rotate passwords in Staff Directory by editing the account and entering a new password. Protected requests check the current staff role and active status. Changing a password invalidates sessions issued with the old password, including the administrator's own session if they rotate their password.

## Audit
The target platform needs audit logs for security-sensitive and financial changes, including actor, timestamp, action, entity and relevant before/after values.

## Privacy
Client phone numbers, birthdays, payment information and exports must be permission-controlled. Messaging features must include consent and opt-out handling.
