"""Store, search, consolidate, check nothing is lost. Synthetic data only. Talks to a server on 127.0.0.1 inside the no-network container."""
import json, sys, time, urllib.request, urllib.error
B = 'http://127.0.0.1:8000'
def call(method, path, body=None):
    req = urllib.request.Request(B + path, method=method, data=None if body is None else json.dumps(body).encode(), headers={'Content-Type': 'application/json'})
    try:
        with urllib.request.urlopen(req, timeout=120) as r: return r.status, json.loads(r.read() or b'null')
    except urllib.error.HTTPError as e: return e.code, e.read().decode(errors='replace')[:600]
    except Exception as e: return None, repr(e)
for i in range(120):
    s, h = call('GET', '/api/health')
    if s == 200: break
    time.sleep(2)
print('HEALTH', s, str(h)[:300]); 
if s != 200: sys.exit(10)
N = 30
mem = {f'zq{i:02d}token': f'Synthetic fact number {i}: the project codename zq{i:02d}token uses the {["alpha","beta","gamma"][i%3]} protocol and was decided on day {i}.' for i in range(N)}
stored = 0
for tok, text in mem.items():
    s, r = call('POST', '/api/memories', {'content': text, 'tags': ['synthetic', 'probe']})
    if s in (200, 201): stored += 1
    elif stored == 0 and tok.endswith('00token'): print('STORE_FIRST', s, str(r)[:400])
print('STORED', stored, 'of', N)
def found(tok):
    s, r = call('POST', '/api/search', {'query': mem[tok], 'n_results': 5, 'limit': 5})
    return s == 200 and tok in json.dumps(r)
def count():
    s, r = call('GET', '/api/memories?page=1&page_size=100')
    return s, (r.get('total') if isinstance(r, dict) else None), (str(r)[:200] if s != 200 else '')
before = {t: found(t) for t in mem}
print('SEARCH_BEFORE', sum(before.values()), 'of', N, '| count', count())
s, st = call('GET', '/api/consolidation/status'); print('CONSOLIDATION_STATUS', s, str(st)[:400])
for hz in ('daily', 'weekly', 'monthly', 'quarterly', 'yearly'):
    s, r = call('POST', '/api/consolidation/trigger', {'time_horizon': hz, 'immediate': True})
    print('TRIGGER', hz, s, str(r)[:300])
s, st = call('GET', '/api/consolidation/status'); print('CONSOLIDATION_STATUS_AFTER', s, str(st)[:500])
after = {t: found(t) for t in mem}
print('SEARCH_AFTER', sum(after.values()), 'of', N, '| count', count())
lost = [t for t in mem if before[t] and not after[t]]
print('LOST_AFTER_CONSOLIDATION', lost)
ok = stored == N and sum(before.values()) == N and not lost
print('RESULT', 'PASS' if ok else 'FAIL'); sys.exit(0 if ok else 1)
