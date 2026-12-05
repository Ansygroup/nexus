"""Aged-memory test. The API cannot backdate a memory, so this edits created_at/updated_at in the server's own SQLite file (test fixture only),
then triggers consolidation and compares the exact stored text of every memory before and after. Synthetic data only."""
import json, sqlite3, sys, time, urllib.request, urllib.error
B = 'http://127.0.0.1:8000'; DB = '/home/run/m.db'
def call(method, path, body=None):
    req = urllib.request.Request(B + path, method=method, data=None if body is None else json.dumps(body).encode(), headers={'Content-Type': 'application/json'})
    try:
        with urllib.request.urlopen(req, timeout=180) as r: return r.status, json.loads(r.read() or b'null')
    except urllib.error.HTTPError as e: return e.code, e.read().decode(errors='replace')[:500]
    except Exception as e: return None, repr(e)
for i in range(120):
    s, _ = call('GET', '/api/health')
    if s == 200: break
    time.sleep(2)
assert s == 200, 'server not healthy'
DAY = 86400; now = time.time()
groups = {
  'aged400': [f'Aged fact {i}: vendor code ag{i:02d}x400 renews on the {i+1}th and the contact is desk {i}.' for i in range(10)],
  'aged800': [f'Old fact {i}: archive label ol{i:02d}x800 belongs to team {chr(65+i)} and was closed in year {2020+i%3}.' for i in range(6)],
  'dupes':   ['The deployment password policy requires rotation every 90 days for service accounts (note dp1).',
              'Service accounts must have their deployment password rotated every 90 days, per policy (note dp2).',
              'Per the deployment password policy, rotate service account passwords every 90 days (note dp3).'],
  'temp':    [f'Temporary scratch note {i}: remember token tm{i:02d}x10 for the demo.' for i in range(4)],
  'fresh':   [f'Fresh fact {i}: current sprint tag fr{i:02d}x0 owner is person {i}.' for i in range(6)],
}
tags = {'temp': ['temporary'], 'dupes': ['policy']}
ages = {'aged400': 400, 'aged800': 800, 'dupes': 400, 'temp': 10, 'fresh': 0}
want = {}
for g, items in groups.items():
    for t in items:
        s, r = call('POST', '/api/memories', {'content': t, 'tags': ['synthetic', 'aged-probe'] + tags.get(g, [])})
        want[t] = g
        if s not in (200, 201): print('STORE_FAIL', g, s, str(r)[:200])
print('STORED', len(want))
def dump():
    out, page = {}, 1
    while True:
        s, r = call('GET', f'/api/memories?page={page}&page_size=100')
        if s != 200 or not isinstance(r, dict): print('LIST_FAIL', s, str(r)[:200]); break
        for m in r.get('memories', []): out[m.get('content')] = m
        if not r.get('has_more'): break
        page += 1
    return out
import glob
cands = [f for f in glob.glob('/home/run/**/*.db', recursive=True) + glob.glob('/home/run/**/*.sqlite*', recursive=True) if not f.endswith(('-wal', '-shm'))]
DB = None
for f in cands:
    try:
        c = sqlite3.connect(f)
        names = [r[0] for r in c.execute("select name from sqlite_master where type='table'")]
        print('DBFILE', f, names[:12])
        if 'memories' in names and DB is None: DB = f
        c.close()
    except Exception as e: print('DBFILE', f, repr(e)[:80])
assert DB, 'no sqlite file with a memories table'
con = sqlite3.connect(DB)
cols = [r[1] for r in con.execute('PRAGMA table_info(memories)')]
print('DB', DB, 'MEMORIES_COLUMNS', cols)
tcols = [c for c in cols if c in ('created_at', 'updated_at', 'last_accessed_at')]
for t, g in want.items():
    ts = now - ages[g] * DAY
    sets = ', '.join(f'{c}=?' for c in tcols) + (', created_at_iso=?' if 'created_at_iso' in cols else '') + (', updated_at_iso=?' if 'updated_at_iso' in cols else '')
    vals = [ts] * len(tcols) + ([time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime(ts))] if 'created_at_iso' in cols else []) + ([time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime(ts))] if 'updated_at_iso' in cols else [])
    con.execute(f'UPDATE memories SET {sets} WHERE content=?', vals + [t])
con.commit()
import os
print('MODE forgetting_enabled env =', os.environ.get('MCP_FORGETTING_ENABLED'), '| compression env =', os.environ.get('MCP_COMPRESSION_ENABLED'))
s_b, r_b = call('POST', '/api/backup/now'); print('BACKUP_NOW', s_b, str(r_b)[:300])
before = dump(); print('BEFORE', len(before), 'of', len(want), 'stored texts present')
for hz in ('daily', 'weekly', 'monthly', 'quarterly', 'yearly'):
    s, r = call('POST', '/api/consolidation/trigger', {'time_horizon': hz, 'immediate': True})
    print('TRIGGER', hz, s, str(r)[:260])
after = dump()
print('AFTER total rows', len(after))
res = {}
for g in groups:
    items = groups[g]
    kept_exact = sum(1 for t in items if t in after)
    res[g] = (kept_exact, len(items))
    gone = [t[:60] for t in items if t not in after]
    print('GROUP', g, 'exact text kept', kept_exact, 'of', len(items), '| missing:', gone)
con.close()
con = sqlite3.connect(DB)
try: print('ROWS_IN_DB', con.execute('SELECT count(*) FROM memories').fetchone(), 'compressed-tagged', con.execute("SELECT count(*) FROM memories WHERE tags LIKE '%compressed%'").fetchone())
except Exception as e: print('DB_QUERY_FAIL', repr(e)[:150])
import os, glob
home = os.path.expanduser('~/.mcp_memory_archive')
print('ARCHIVE_FILES', {d: len(glob.glob(f'{home}/{d}/*')) for d in ('daily', 'compressed', 'metadata')})
try:
    print('SOFT_DELETED', con.execute('SELECT count(*) FROM memories WHERE deleted_at IS NOT NULL').fetchone(), 'SUPERSEDED', con.execute('SELECT count(*) FROM memories WHERE superseded_by IS NOT NULL').fetchone())
    for g, items in groups.items():
        n = sum(con.execute('SELECT count(*) FROM memories WHERE content=? AND deleted_at IS NULL AND superseded_by IS NULL', (t,)).fetchone()[0] for t in items)
        print('LIVE_ROWS', g, n, 'of', len(items))
except Exception as e: print('SQL_FAIL', repr(e)[:150])
import subprocess
print('JSON_FILES_WRITTEN', subprocess.run("find /home/run /tmp -type f \\( -name '*.json' -o -name '*archive*' \\) -not -path '*/hf/*' 2>/dev/null | head -20", shell=True, capture_output=True, text=True).stdout.strip()[:800])
bk = sorted(glob.glob('/home/run/backups/*.db'), key=os.path.getmtime)
print('BACKUP_FILES', [os.path.basename(b) for b in bk])
if bk:
    try:
        bc = sqlite3.connect('file:%s?mode=ro' % bk[-1], uri=True)
        inb = sum(bc.execute('SELECT count(*) FROM memories WHERE content=?', (t,)).fetchone()[0] > 0 for t in want)
        print('BACKUP_HAS_ORIGINALS', inb, 'of', len(want), '(latest backup, taken before consolidation)' )
    except Exception as e: print('BACKUP_READ_FAIL', repr(e)[:150])
lost = sum(n - k for k, n in res.values())
print('RESULT', 'ALL_KEPT' if lost == 0 else f'LOST_{lost}_ORIGINAL_TEXTS')
sys.exit(0)
