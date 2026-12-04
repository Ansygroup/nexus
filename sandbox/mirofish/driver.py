"""Headless driver for one short MiroFish-Offline run. Runs INSIDE the app container (no egress).
Stages: health -> ontology -> graph build -> simulation create -> prepare -> short OASIS run -> collect.
Every stage is timed and its raw response kept in /work/out/summary.json. Nothing is published."""
import glob, json, os, sqlite3, subprocess, sys, time, traceback
import requests

BASE = os.environ.get('MF_BASE', 'http://127.0.0.1:5001')
OUT = '/work/out'
SEED = '/work/seed-giando.txt'
ROUNDS = int(os.environ.get('MF_ROUNDS', '3'))
CAPS = {'health': 240, 'ontology': 1200, 'build': 2400, 'prepare': 2400, 'sim': 2400}
REQ = ("Simulate how Brooklyn diners and local food people react, over a few hours, to a concept website "
       "for Giando on the Water. Focus on whether the page makes them more or less likely to book a table, "
       "what they say about the AI-illustrated dishes, and what is missing from the page.")
os.makedirs(OUT, exist_ok=True)
T0 = time.time()
S = {'repo': 'nikmcfly/MiroFish-Offline', 'stages': [], 'errors': [], 'facts': {}}


def log(*a):
    print('[%6.1fs]' % (time.time() - T0), *a, flush=True)


def stage(name):
    return {'stage': name, 'start_s': round(time.time() - T0, 1)}


def done(st, ok, extra=None):
    st['end_s'] = round(time.time() - T0, 1)
    st['elapsed_s'] = round(st['end_s'] - st['start_s'], 1)
    st['ok'] = ok
    if extra:
        st.update(extra)
    S['stages'].append(st)
    log('STAGE', st['stage'], 'ok=%s' % ok, 'elapsed=%ss' % st['elapsed_s'])
    return st


def jget(path, cap=60):
    r = requests.get(BASE + path, timeout=cap)
    return r.status_code, (r.json() if r.text.strip().startswith('{') else {'raw': r.text[:500]})


def jpost(path, body, cap=120):
    r = requests.post(BASE + path, json=body, timeout=cap)
    return r.status_code, (r.json() if r.text.strip().startswith('{') else {'raw': r.text[:500]})


def poll_task(task_id, cap, label):
    end = time.time() + cap
    last = None
    while time.time() < end:
        _, d = jget('/api/graph/task/' + task_id)
        t = d.get('data', {})
        key = (t.get('status'), t.get('progress'))
        if key != last:
            log(label, 'status=%s progress=%s %s' % (t.get('status'), t.get('progress'), str(t.get('message'))[:110]))
            last = key
        if t.get('status') in ('completed', 'failed', 'error', 'cancelled'):
            return t
        time.sleep(5)
    raise RuntimeError('%s: no terminal status in %ss' % (label, cap))


# ---------- 1. health ----------
st = stage('health')
try:
    end = time.time() + CAPS['health']
    health = None
    while time.time() < end:
        try:
            code, body = jget('/health', 5)
            if code == 200:
                health = body
                break
        except Exception as e:
            health = {'last_error': str(e)[:120]}
        time.sleep(3)
    if health is None:
        raise RuntimeError('backend did not answer /health in %ss' % CAPS['health'])
    done(st, True, {'health': health})
except Exception as e:
    done(st, False, {'error': str(e)})
    S['errors'].append('health: ' + str(e))

# ---------- 2. ontology (upload seed) ----------
pid = None
if not S['errors']:
    st = stage('ontology')
    try:
        with open(SEED, 'rb') as fh:
            r = requests.post(BASE + '/api/graph/ontology/generate', timeout=CAPS['ontology'],
                              files={'files': ('seed-giando.txt', fh, 'text/plain')},
                              data={'simulation_requirement': REQ, 'project_name': 'Giando concept preview'})
        d = r.json() if r.text.strip().startswith('{') else {'raw': r.text[:400]}
        pid = (d.get('data') or {}).get('project_id')
        onto = (d.get('data') or {}).get('ontology') or {}
        done(st, bool(pid), {'http': r.status_code, 'project_id': pid,
                             'entity_types': [e.get('name') if isinstance(e, dict) else e for e in (onto.get('entity_types') or [])][:12],
                             'edge_types': [e.get('name') if isinstance(e, dict) else e for e in (onto.get('edge_types') or [])][:12],
                             'text_len': (d.get('data') or {}).get('total_text_length'),
                             'error': None if pid else str(d)[:400]})
        if not pid:
            S['errors'].append('ontology: no project_id: ' + str(d)[:300])
    except Exception as e:
        done(st, False, {'error': str(e)[:300]})
        S['errors'].append('ontology: ' + str(e)[:200])

# ---------- 3. graph build ----------
if pid and not S['errors']:
    st = stage('build')
    try:
        code, d = jpost('/api/graph/build', {'project_id': pid, 'chunk_size': 800, 'chunk_overlap': 100}, 120)
        task = (d.get('data') or {}).get('task_id')
        log('build task', task, 'http', code)
        t = poll_task(task, CAPS['build'], 'build') if task else {'status': 'no_task', 'raw': d}
        _, p = jget('/api/graph/project/' + pid)
        proj = p.get('data') or {}
        S['facts']['graph_id'] = proj.get('graph_id')
        S['facts']['project_status'] = proj.get('status')
        done(st, bool(proj.get('graph_id')), {'task_status': t.get('status'), 'task_result': str(t.get('result'))[:400],
                                              'graph_id': proj.get('graph_id'), 'project_status': proj.get('status')})
        if not proj.get('graph_id'):
            S['errors'].append('build: no graph_id (%s)' % t.get('status'))
    except Exception as e:
        done(st, False, {'error': str(e)[:300], 'tb': traceback.format_exc()[-500:]})
        S['errors'].append('build: ' + str(e)[:200])

# ---------- 4. simulation create + prepare ----------
sid = None
if S['facts'].get('graph_id') and not S['errors']:
    st = stage('create')
    try:
        code, d = jpost('/api/simulation/create', {'project_id': pid, 'graph_id': S['facts']['graph_id'],
                                                  'enable_twitter': True, 'enable_reddit': False}, 120)
        sid = (d.get('data') or {}).get('simulation_id')
        done(st, bool(sid), {'http': code, 'simulation_id': sid, 'raw': None if sid else str(d)[:400]})
        if not sid:
            S['errors'].append('create: ' + str(d)[:300])
    except Exception as e:
        done(st, False, {'error': str(e)[:300]})
        S['errors'].append('create: ' + str(e)[:200])

if sid:
    st = stage('prepare')
    try:
        code, d = jpost('/api/simulation/prepare', {'simulation_id': sid, 'parallel_profile_count': 2}, 180)
        task = (d.get('data') or {}).get('task_id')
        log('prepare task', task, 'http', code, str(d)[:200])
        prep = None
        end = time.time() + CAPS['prepare']
        last = None
        while time.time() < end:
            _, ps = jpost('/api/simulation/prepare/status', {'task_id': task, 'simulation_id': sid}, 60)
            pd = ps.get('data') or {}
            key = (pd.get('status'), pd.get('progress'))
            if key != last:
                log('prepare status=%s progress=%s %s' % (pd.get('status'), pd.get('progress'), str(pd.get('message'))[:110]))
                last = key
            if pd.get('status') in ('ready', 'completed', 'failed', 'error'):
                prep = pd
                break
            time.sleep(8)
        if prep is None:
            raise RuntimeError('prepare: no terminal status in %ss' % CAPS['prepare'])
        info = prep.get('prepare_info') or {}
        done(st, prep.get('status') in ('ready', 'completed'), {'status': prep.get('status'), 'prepare_info': str(info)[:600]})
        S['facts']['prepare_info'] = str(info)[:800]
        if prep.get('status') not in ('ready', 'completed'):
            S['errors'].append('prepare: ' + str(prep.get('message'))[:200])
    except Exception as e:
        done(st, False, {'error': str(e)[:300], 'tb': traceback.format_exc()[-500:]})
        S['errors'].append('prepare: ' + str(e)[:200])

# ---------- 5. short OASIS run ----------
if sid and not S['errors']:
    st = stage('sim')
    try:
        sims = sorted(glob.glob('/app/backend/uploads/simulations/*'), key=os.path.getmtime)
        simdir = None
        for d in reversed(sims):
            if os.path.exists(os.path.join(d, 'simulation_config.json')):
                simdir = d
                break
        if not simdir:
            raise RuntimeError('no simulation_config.json under uploads/simulations')
        cfg_path = os.path.join(simdir, 'simulation_config.json')
        cfg = json.load(open(cfg_path))
        S['facts']['config_keys'] = sorted(cfg.keys())
        S['facts']['config_before'] = {k: cfg.get(k) for k in ('max_rounds', 'num_rounds', 'minutes_per_round', 'num_agents') if k in cfg}
        if 'max_rounds' in cfg:
            cfg['max_rounds'] = ROUNDS
        elif 'num_rounds' in cfg:
            cfg['num_rounds'] = ROUNDS
        json.dump(cfg, open(cfg_path, 'w'), ensure_ascii=False, indent=1)
        log('config patched to', ROUNDS, 'rounds at', cfg_path)
        logpath = os.path.join(OUT, 'sim.log')
        with open(logpath, 'w') as lf:
            p = subprocess.run([sys.executable, 'scripts/run_twitter_simulation.py', '--config', cfg_path, '--no-wait'],
                               cwd='/app/backend', stdout=lf, stderr=subprocess.STDOUT, timeout=CAPS['sim'])
        tail = open(logpath, errors='replace').read()[-1500:]
        # count what the simulation produced
        counts = {}
        for db in glob.glob(os.path.join(simdir, '**', '*.db'), recursive=True):
            try:
                con = sqlite3.connect(db)
                for (t,) in con.execute("select name from sqlite_master where type='table'"):
                    try:
                        counts['%s.%s' % (os.path.basename(db), t)] = con.execute('select count(*) from "%s"' % t).fetchone()[0]
                    except Exception:
                        pass
                con.close()
            except Exception as e:
                counts['db_error'] = str(e)[:100]
        S['facts']['sim_dir'] = simdir
        S['facts']['db_counts'] = counts
        S['facts']['files'] = sorted(os.path.basename(f) for f in glob.glob(os.path.join(simdir, '*')))[:20]
        done(st, p.returncode == 0, {'returncode': p.returncode, 'tail': tail})
        if p.returncode != 0:
            S['errors'].append('sim: exit %s' % p.returncode)
    except Exception as e:
        done(st, False, {'error': str(e)[:300], 'tb': traceback.format_exc()[-500:]})
        S['errors'].append('sim: ' + str(e)[:200])

S['total_s'] = round(time.time() - T0, 1)
S['ok'] = not S['errors']
json.dump(S, open(os.path.join(OUT, 'summary.json'), 'w'), indent=1, ensure_ascii=False)
log('SUMMARY', json.dumps({'ok': S['ok'], 'total_s': S['total_s'], 'errors': S['errors']}, ensure_ascii=False))
sys.exit(0 if S['ok'] else 1)
