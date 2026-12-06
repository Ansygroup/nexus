# ADR-042: a migration ledger, so a restart does not kill the deployment

**Status:** accepted, 2026-12-06.

## Problem

`NEXUS_APPLY_MIGRATIONS=1` ran every file in `MIGRATIONS` from the top on each boot, with no record of
what had already run and no `IF NOT EXISTS` in the SQL. The second boot against an existing volume
panicked on `0001_phase0_schema`:

```
migration 0001_phase0_schema failed: error returned from database: relation "organizations" already exists
```

Found by the `docker-deploy` CI job when the dashboard-token change made it recreate the core. Any real
deployment would have died at its first restart, and two instances starting together would have raced
on the same files.

## Decision

1. A `schema_migrations` table (`name` primary key, `checksum`, `applied_at`) records each migration
   after it succeeds.
2. An applied migration is skipped. If its text changed since it was applied, the boot fails with the
   recorded and current checksums: editing an applied migration is a defect, not a deploy.
3. The whole phase runs in one transaction under `pg_advisory_xact_lock`, so concurrent instances
   serialize and a crash mid-way rolls back instead of leaving half a schema recorded.
4. A database that predates the ledger (schema present, `schema_migrations` empty) is baselined: the
   migrations are recorded as applied without running, with a log line saying so.

## Consequences

- A restart is a no-op and is now asserted in CI: the core is restarted after the stack is up, the
  health endpoint answers, the log holds exactly 15 `migration applied:` lines, and
  `schema_migrations` holds 15 rows.
- Migrations must stay transaction-safe (no `CREATE INDEX CONCURRENTLY`) while they run inside the one
  transaction; a future migration that needs it takes its own ADR.
- The ledger is the only source of truth about what ran. `psql -c 'SELECT name, applied_at FROM
  schema_migrations ORDER BY name'` answers "is this database up to date".
