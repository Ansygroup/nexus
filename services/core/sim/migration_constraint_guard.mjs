// A migration that rewrites CHECK constraints must not take a guard it does not own with it (2026-12-07).
//
// 0021 rewrote the level constraints on capability_evidence by dropping every CHECK whose definition mentions
// `level`. 0019's `capability_evidence_public_verification` also mentions `level`, so it was dropped too and a
// sandbox-root `tested` row with no public verification was accepted again (T-TESTED-13 caught it with
// `INSERT 0 1`). T-TESTED-13 proves the behaviour; this suite proves the constraint is still installed, so the
// next rewrite of the level list fails here by name instead of silently reopening the hole.
//
// Needs Postgres at NEXUS_DB_URL, psql at PSQL.
import { execFileSync } from 'node:child_process';

const DB = process.env.NEXUS_DB_URL;
const PSQL = process.env.PSQL;
const results = [];
const check = (id, name, ok, detail = '') => { results.push(!!ok); console.log(`${ok ? 'PASS' : 'FAIL'} [${id}] ${name}${ok ? '' : '  -> ' + String(detail).slice(0, 300)}`); };
const sql = (q) => execFileSync(PSQL, [DB, '-X', '-At', '-v', 'ON_ERROR_STOP=1', '-c', q], { stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim();
const sqlTry = (q) => { try { return { ok: true, out: sql(q) }; } catch (e) { return { ok: false, out: String(e.stderr || e) }; } };

const def = (name) => sql(`SELECT coalesce(pg_get_constraintdef(oid),'') FROM pg_constraint
  WHERE conrelid='capability_evidence'::regclass AND conname='${name}'`);

// MIG-1: the guard 0019 installed is still there, and still says what it said.
const guard = def('capability_evidence_public_verification');
check('MIG-1', '0019\'s public-verification guard survived the level rewrite',
  guard.includes('artifact_url') && guard.includes('verified_artifact_sha256'), guard || '(constraint missing)');

// MIG-2: the level constraints 0021 owns are installed, and the new level is one of them.
const level = def('capability_evidence_level_check');
check('MIG-2', 'the level constraint lists locally_proved', level.includes('locally_proved'), level || '(constraint missing)');

// MIG-3 negative control: the MIG-1 detector can fail. Drop the guard inside a transaction, read it again, roll back.
const probe = sqlTry(`BEGIN; ALTER TABLE capability_evidence DROP CONSTRAINT capability_evidence_public_verification;
  SELECT count(*) FROM pg_constraint WHERE conrelid='capability_evidence'::regclass
    AND conname='capability_evidence_public_verification'; ROLLBACK;`);
const gone = probe.ok ? probe.out.split('\n').map((s) => s.trim()).filter((s) => /^\d+$/.test(s)).pop() : null;
const restored = def('capability_evidence_public_verification').includes('artifact_url');
check('MIG-3', 'negative control: with the guard dropped MIG-1 reads nothing, and the rollback puts it back',
  gone === '0' && restored, `inside-tx=${gone} restored=${restored} ${probe.out.slice(0, 100)}`);

const failed = results.filter((r) => !r).length;
console.log(`RESULT ${results.length - failed}/${results.length} checks passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
