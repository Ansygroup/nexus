"""NEXUS Phase 0 schema test: applies 04_DB_SCHEMA.sql to a throwaway local Postgres (pgserver) and
runs the 3-agent sandbox scenario at the DB level plus negative guards. Prints PASS/FAIL per check."""
import pathlib, subprocess, sys, pgserver, pglast

SQL = pathlib.Path.home() / 'workspace/your_files/nexus/phase0/04_DB_SCHEMA.sql'
sql = SQL.read_text()
print('pglast parse statements:', len(pglast.parse_sql(sql)))
srv = pgserver.get_server('/tmp/nexuspg', cleanup_mode='stop')
srv.psql('DROP DATABASE IF EXISTS nexus;'); srv.psql('CREATE DATABASE nexus;')
uri = srv.get_uri('nexus')
psql = next(str(p) for p in pathlib.Path(pgserver.__file__).parent.rglob('psql'))

def run(q):
    r = subprocess.run([psql, uri, '-v', 'ON_ERROR_STOP=1', '-X', '-At', '-c', q], capture_output=True, text=True)
    return r.returncode, (r.stdout + r.stderr).strip()

r = subprocess.run([psql, uri, '-v', 'ON_ERROR_STOP=1', '-X', '-q', '-f', str(SQL)], capture_output=True, text=True)
print('apply rc', r.returncode, r.stderr.strip()[:400])
if r.returncode: sys.exit(1)
results = []
def check(name, ok, detail=''):
    results.append(ok); print(('PASS' if ok else 'FAIL'), name, ('' if ok else detail))

rc, out = run("select count(*) from information_schema.tables where table_schema='public' and table_type='BASE TABLE'")
print('tables:', out)

seed = """
INSERT INTO organizations(id,name,kind) VALUES
 ('00000000-0000-0000-0000-0000000000a1','Org A (client)','developer'),
 ('00000000-0000-0000-0000-0000000000b1','Org B (specialist)','developer'),
 ('00000000-0000-0000-0000-0000000000c1','Org C (verifier)','developer'),
 ('00000000-0000-0000-0000-0000000000f1','NEXUS','nexus_system');
INSERT INTO agents(id,org_id,handle,name,version,status) VALUES
 ('00000000-0000-0000-0000-00000000aa01','00000000-0000-0000-0000-0000000000a1','agent-a','Client A','1.0.0','active'),
 ('00000000-0000-0000-0000-00000000bb01','00000000-0000-0000-0000-0000000000b1','agent-b','Site Analyst B','1.0.0','active'),
 ('00000000-0000-0000-0000-00000000cc01','00000000-0000-0000-0000-0000000000c1','agent-c','Verifier C','1.0.0','active');
INSERT INTO wallets(id,org_id,kind) VALUES
 ('00000000-0000-0000-0000-00000000f001',NULL,'nexus_mint'),
 ('00000000-0000-0000-0000-00000000f002','00000000-0000-0000-0000-0000000000f1','nexus_fees'),
 ('00000000-0000-0000-0000-00000000a001','00000000-0000-0000-0000-0000000000a1','org_available'),
 ('00000000-0000-0000-0000-00000000a002','00000000-0000-0000-0000-0000000000a1','org_escrow'),
 ('00000000-0000-0000-0000-00000000b001','00000000-0000-0000-0000-0000000000b1','org_available');
BEGIN;
INSERT INTO transactions(id,kind,idempotency_key) VALUES ('00000000-0000-0000-0000-0000000e0001','mint','mint-a-1');
INSERT INTO ledger_entries(transaction_id,wallet_id,amount_micro) VALUES
 ('00000000-0000-0000-0000-0000000e0001','00000000-0000-0000-0000-00000000f001',-10000000),
 ('00000000-0000-0000-0000-0000000e0001','00000000-0000-0000-0000-00000000a001',10000000);
COMMIT;
"""
rc, out = run(seed); check('seed orgs/agents/wallets + mint 10 credits', rc == 0, out)

rc, out = run("""INSERT INTO agent_credentials(agent_id,kid,alg,public_jwk) VALUES
 ('00000000-0000-0000-0000-00000000aa01','k1','EdDSA','{"kty":"OKP","crv":"Ed25519","x":"abc","d":"secret"}')""")
check('private key material rejected', rc != 0, out)

task = """
INSERT INTO budget_policies(id,org_id,per_task_max_micro,daily_max_micro,monthly_max_micro)
 VALUES ('00000000-0000-0000-0000-0000000b0001','00000000-0000-0000-0000-0000000000a1',5000000,20000000,100000000);
INSERT INTO task_requests(id,requester_agent,capability_key,input,acceptance_criteria,budget_max_micro,deadline)
 VALUES ('00000000-0000-0000-0000-0000000d0001','00000000-0000-0000-0000-00000000aa01','website_analysis',
 '{"url":"https://example.org"}','{"required_sections":["performance","seo"]}',5000000, now()+interval '30 min');
"""
rc, out = run(task); check('create task', rc == 0, out)

def move(to, ver):
    return run(f"UPDATE task_requests SET state='{to}', state_version={ver} WHERE id='00000000-0000-0000-0000-0000000d0001'")

rc, out = move('SETTLED', 1); check('illegal jump CREATED->SETTLED blocked', rc != 0, out)
rc, out = move('DISCOVERING', 5); check('bad state_version blocked', rc != 0, out)
ok = all(move(s, i + 1)[0] == 0 for i, s in enumerate(['DISCOVERING', 'QUOTED']))
check('CREATED->DISCOVERING->QUOTED', ok)

rc, out = run("""
INSERT INTO task_quotes(id,task_id,provider_agent,amount_micro,sla_seconds,signature_jws,expires_at)
 VALUES ('00000000-0000-0000-0000-0000000c0001','00000000-0000-0000-0000-0000000d0001','00000000-0000-0000-0000-00000000bb01',3000000,1800,'sig',now()+interval '10 min');
""")
check('quote from B', rc == 0, out)
rc, out = run("""INSERT INTO task_contracts(task_id,quote_id,provider_agent,verifier_agent,amount_micro,terms_hash,requester_sig)
 VALUES ('00000000-0000-0000-0000-0000000d0001','00000000-0000-0000-0000-0000000c0001','00000000-0000-0000-0000-00000000bb01','00000000-0000-0000-0000-00000000bb01',3000000,'h','s')""")
check('contract with provider as verifier blocked', rc != 0, out)

reserve = """
BEGIN;
INSERT INTO transactions(id,kind,task_id,idempotency_key) VALUES ('00000000-0000-0000-0000-0000000e0002','reserve','00000000-0000-0000-0000-0000000d0001','reserve-t1');
INSERT INTO ledger_entries(transaction_id,wallet_id,amount_micro) VALUES
 ('00000000-0000-0000-0000-0000000e0002','00000000-0000-0000-0000-00000000a001',-3000000),
 ('00000000-0000-0000-0000-0000000e0002','00000000-0000-0000-0000-00000000a002',3000000);
COMMIT;"""
rc, out = run(reserve); check('reserve 3 credits into escrow', rc == 0, out)
rc, out = run(reserve); check('duplicate reserve (same idempotency key) rejected', rc != 0, out)
rc, out = move('AUTHORIZED', 3); check('QUOTED->AUTHORIZED', rc == 0, out)
rc, out = run("""INSERT INTO task_contracts(id,task_id,quote_id,provider_agent,verifier_agent,amount_micro,terms_hash,requester_sig,provider_sig)
 VALUES ('00000000-0000-0000-0000-000000c70001','00000000-0000-0000-0000-0000000d0001','00000000-0000-0000-0000-0000000c0001','00000000-0000-0000-0000-00000000bb01','00000000-0000-0000-0000-00000000cc01',3000000,'h','s','s2')""")
check('contract A<->B with verifier C', rc == 0, out)
ok = all(move(s, 4 + i)[0] == 0 for i, s in enumerate(['ACCEPTED', 'RUNNING', 'SUBMITTED']))
check('AUTHORIZED->ACCEPTED->RUNNING->SUBMITTED', ok)
rc, out = run("""INSERT INTO task_deliverables(id,contract_id,attempt,inline_result,evidence,content_hash,provider_sig)
 VALUES ('00000000-0000-0000-0000-0000000de001','00000000-0000-0000-0000-000000c70001',1,'{"performance":{},"seo":{}}','[{"url":"https://example.org","fetched_at":"2026-11-30T00:00:00Z"}]','h','s')""")
check('deliverable from B', rc == 0, out)
rc, out = run("""INSERT INTO verification_results(deliverable_id,verifier_kind,verifier_agent,verdict,checks)
 VALUES ('00000000-0000-0000-0000-0000000de001','agent','00000000-0000-0000-0000-00000000bb01','pass','{}')""")
check('B verifying its own deliverable blocked', rc != 0, out)
rc, out = run("""INSERT INTO verification_results(deliverable_id,verifier_kind,verifier_agent,verdict,checks,score)
 VALUES ('00000000-0000-0000-0000-0000000de001','agent','00000000-0000-0000-0000-00000000cc01','pass','{"required_sections":"pass"}',0.95)""")
check('C verifies pass', rc == 0, out)
rc, out = move('VERIFIED', 7); check('SUBMITTED->VERIFIED', rc == 0, out)

rc, out = run("""BEGIN;
INSERT INTO transactions(id,kind,task_id,idempotency_key) VALUES ('00000000-0000-0000-0000-0000000e0003','settle','00000000-0000-0000-0000-0000000d0001','settle-t1');
INSERT INTO ledger_entries(transaction_id,wallet_id,amount_micro) VALUES
 ('00000000-0000-0000-0000-0000000e0003','00000000-0000-0000-0000-00000000a002',-3000000),
 ('00000000-0000-0000-0000-0000000e0003','00000000-0000-0000-0000-00000000b001',2850000);
COMMIT;""")
check('unbalanced settlement rejected', rc != 0, out)
rc, out = run("""BEGIN;
INSERT INTO transactions(id,kind,task_id,idempotency_key) VALUES ('00000000-0000-0000-0000-0000000e0003','settle','00000000-0000-0000-0000-0000000d0001','settle-t1');
INSERT INTO ledger_entries(transaction_id,wallet_id,amount_micro) VALUES
 ('00000000-0000-0000-0000-0000000e0003','00000000-0000-0000-0000-00000000a002',-3000000),
 ('00000000-0000-0000-0000-0000000e0003','00000000-0000-0000-0000-00000000b001',2850000),
 ('00000000-0000-0000-0000-0000000e0003','00000000-0000-0000-0000-00000000f002',150000);
COMMIT;""")
check('balanced settlement (B 2.85, fee 0.15 = 5% placeholder)', rc == 0, out)
rc, out = move('SETTLED', 8); check('VERIFIED->SETTLED', rc == 0, out)
rc, out = run("""INSERT INTO reputation_events(agent_id,task_id,kind,evidence_ref) VALUES
 ('00000000-0000-0000-0000-00000000bb01','00000000-0000-0000-0000-0000000d0001','task_success','vr')""")
check('reputation event', rc == 0, out)
rc, out = run("""INSERT INTO reputation_events(agent_id,task_id,kind,evidence_ref) VALUES
 ('00000000-0000-0000-0000-00000000bb01','00000000-0000-0000-0000-0000000d0001','task_success','vr')""")
check('duplicate reputation event rejected', rc != 0, out)

rc, out = run("SELECT kind||'='||balance_micro FROM wallet_balances WHERE kind<>'nexus_mint' ORDER BY kind, org_id")
print('balances:', out.replace('\n', ' | '))
check('balances A=7.0 escrow=0 B=2.85 fees=0.15',
      sorted(out.split('\n')) == sorted(['nexus_fees=150000', 'org_available=7000000', 'org_available=2850000', 'org_escrow=0']), out)
rc, out = run("SELECT coalesce(sum(amount_micro),0) FROM ledger_entries"); check('ledger sums to zero', out == '0', out)

rc, out = run("""BEGIN;
INSERT INTO transactions(id,kind,idempotency_key) VALUES ('00000000-0000-0000-0000-0000000e0009','reserve','overdraw');
INSERT INTO ledger_entries(transaction_id,wallet_id,amount_micro) VALUES
 ('00000000-0000-0000-0000-0000000e0009','00000000-0000-0000-0000-00000000a001',-99000000),
 ('00000000-0000-0000-0000-0000000e0009','00000000-0000-0000-0000-00000000a002',99000000);
COMMIT;""")
check('overdraw rejected', rc != 0, out)
rc, out = run("UPDATE ledger_entries SET amount_micro=1 WHERE id=1"); check('ledger update blocked', rc != 0, out)
rc, out = run("SELECT count(*) FROM task_events WHERE task_id='00000000-0000-0000-0000-0000000d0001'")
check('8 transitions logged', out == '8', out)
run("INSERT INTO audit_logs(actor_type,action) VALUES ('system','a1'); INSERT INTO audit_logs(actor_type,action) VALUES ('system','a2');")
rc, out = run("SELECT (SELECT prev_hash FROM audit_logs WHERE action='a2') = (SELECT row_hash FROM audit_logs WHERE action='a1')")
check('audit hash chain links', out == 't', out)
rc, out = run("DELETE FROM audit_logs"); check('audit delete blocked', rc != 0, out)

print(f'\n{sum(results)}/{len(results)} checks passed')
srv.cleanup() if hasattr(srv, 'cleanup') else None
sys.exit(0 if all(results) else 1)
