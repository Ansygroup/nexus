//! ADR-042: a migration ledger.
//!
//! Before this, every boot with `NEXUS_APPLY_MIGRATIONS=1` re-ran 0001..0015 from the top, so the core
//! panicked on the first table that already existed ("relation \"organizations\" already exists") and a
//! restart killed the deployment. Now each migration is recorded once it succeeds, an applied migration
//! is skipped, a changed one is refused, and the whole phase runs under one advisory lock so two
//! instances starting together cannot apply the same file twice.
use sqlx::{PgPool, Row};

/// Arbitrary constant key for `pg_advisory_xact_lock` ("NEXUS_MI"). Transaction-scoped, so it is
/// released by the commit or the rollback even when the process dies mid-way.
const LOCK_KEY: i64 = 0x4E45_5855_535F_4D49;

pub async fn apply(pool: &PgPool, migrations: &[(&str, &str)]) -> Result<(), sqlx::Error> {
    let mut tx = pool.begin().await?;
    sqlx::query("SELECT pg_advisory_xact_lock($1)").bind(LOCK_KEY).execute(&mut *tx).await?;
    sqlx::query(
        "CREATE TABLE IF NOT EXISTS schema_migrations (\
           name text PRIMARY KEY, \
           checksum text NOT NULL, \
           applied_at timestamptz NOT NULL DEFAULT now())",
    )
    .execute(&mut *tx)
    .await?;

    let rows = sqlx::query("SELECT name, checksum FROM schema_migrations").fetch_all(&mut *tx).await?;
    let mut applied: std::collections::HashMap<String, String> = std::collections::HashMap::new();
    for r in &rows {
        applied.insert(r.get("name"), r.get("checksum"));
    }

    // Baseline: a database that predates the ledger already has the schema. Record what is there as
    // applied instead of re-running it, and say so loudly - this is the one-time upgrade path.
    if applied.is_empty() {
        let present: bool = sqlx::query("SELECT to_regclass('public.organizations') IS NOT NULL AS present")
            .fetch_one(&mut *tx)
            .await?
            .get("present");
        if present {
            eprintln!(
                "schema_migrations is empty but the schema already exists: recording {} migrations as applied without running them",
                migrations.len()
            );
            for (name, sql) in migrations {
                sqlx::query("INSERT INTO schema_migrations(name, checksum) VALUES ($1,$2) ON CONFLICT (name) DO NOTHING")
                    .bind(*name)
                    .bind(crate::canon::sha256_hex(sql.as_bytes()))
                    .execute(&mut *tx)
                    .await?;
            }
            tx.commit().await?;
            return Ok(());
        }
    }

    for (name, sql) in migrations {
        let checksum = crate::canon::sha256_hex(sql.as_bytes());
        if let Some(prev) = applied.get(*name) {
            if *prev != checksum {
                return Err(sqlx::Error::Protocol(format!(
                    "migration {} changed after it was applied (recorded {} , now {}): revert the edit and add a new migration instead",
                    name, prev, checksum
                )));
            }
            continue;
        }
        // The migration text is this crate's own, embedded at compile time in the `migrations` slice the caller passes -
        // it is never built from a request. sqlx 0.9 asks for that audit explicitly, so it is stated here rather than
        // silenced by wrapping every query in the file.
        sqlx::raw_sql(sqlx::AssertSqlSafe((*sql).to_string())).execute(&mut *tx).await?;
        sqlx::query("INSERT INTO schema_migrations(name, checksum) VALUES ($1,$2)")
            .bind(*name)
            .bind(&checksum)
            .execute(&mut *tx)
            .await?;
        println!("migration applied: {}", name);
    }

    tx.commit().await?;
    Ok(())
}
