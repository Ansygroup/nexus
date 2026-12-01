"""T-A2A-1 (fixture part): validate NEXUS's own example A2A Agent Card against the required fields
of a2a.proto (package lf.a2a.v1, fetched by Ansy 2026-11-30, excerpt in third_party/).
JSON names are proto3 lowerCamelCase. Stdlib only; no network. Run: python3 tests/a2a_card_test.py
Also maps the card to the NEXUS internal shape (05 §6) and checks the mapped fields round-trip."""
import json, pathlib, re, sys

HERE = pathlib.Path(__file__).parent
card = json.loads((HERE / 'fixtures/agent_card_site-analysis-b.json').read_text())
results = []
def check(name, ok):
    results.append(ok); print('PASS' if ok else 'FAIL', name)

def nonempty_str(v): return isinstance(v, str) and v.strip() != ''
def nonempty_list(v): return isinstance(v, list) and len(v) > 0

# AgentCard required (field_behavior = REQUIRED in the proto)
for f in ['name', 'description', 'version']:
    check(f'AgentCard.{f} required non-empty string', nonempty_str(card.get(f)))
for f in ['supportedInterfaces', 'defaultInputModes', 'defaultOutputModes', 'skills']:
    check(f'AgentCard.{f} required non-empty list', nonempty_list(card.get(f)))
check('AgentCard.capabilities required object', isinstance(card.get('capabilities'), dict))
check('no top-level url (v1.0 moved endpoints to supportedInterfaces)', 'url' not in card)

# AgentInterface: url, protocolBinding, protocolVersion required; tenant optional
core_bindings = {'JSONRPC', 'GRPC', 'HTTP+JSON'}
for i, itf in enumerate(card['supportedInterfaces']):
    check(f'interface[{i}] url/protocolBinding/protocolVersion present',
          all(nonempty_str(itf.get(k)) for k in ['url', 'protocolBinding', 'protocolVersion']))
    check(f'interface[{i}] binding is a core binding', itf['protocolBinding'] in core_bindings)
    check(f'interface[{i}] url is https', itf['url'].startswith('https://'))
    check(f'interface[{i}] protocolVersion like "1.0"', re.fullmatch(r'\d+\.\d+', itf['protocolVersion']) is not None)

# AgentProvider: both required when present
p = card.get('provider')
check('provider has url + organization when present', p is None or (nonempty_str(p.get('url')) and nonempty_str(p.get('organization'))))

# AgentSkill: id, name, description, tags required
ids = set()
for i, s in enumerate(card['skills']):
    check(f'skill[{i}] id/name/description non-empty', all(nonempty_str(s.get(k)) for k in ['id', 'name', 'description']))
    check(f'skill[{i}] tags non-empty list', nonempty_list(s.get('tags')))
    ids.add(s['id'])
check('skill ids unique', len(ids) == len(card['skills']))

# Media types
mt = re.compile(r'^[a-z]+/[a-z0-9.+-]+$')
check('default modes are media types', all(mt.match(m) for m in card['defaultInputModes'] + card['defaultOutputModes']))

# Extensions: uri present; NEXUS extension must not be required
exts = card['capabilities'].get('extensions', [])
check('extensions have uri', all(nonempty_str(e.get('uri')) for e in exts))
check('NEXUS extension required=false', all(e.get('required') is False for e in exts if e['uri'].startswith('urn:nexus:')))

# securitySchemes: each value has exactly one scheme variant (proto oneof)
variants = {'apiKeySecurityScheme', 'httpAuthSecurityScheme', 'oauth2SecurityScheme', 'openIdConnectSecurityScheme', 'mtlsSecurityScheme'}
ss = card.get('securitySchemes', {})
check('each securityScheme has exactly one variant', all(len(set(v) & variants) == 1 and len(v) == 1 for v in ss.values()))
check('securityRequirements reference declared schemes',
      all(k in ss for r in card.get('securityRequirements', []) for k in r.get('schemes', {})))

# Guardrails for NEXUS fixtures
check('fixture uses only example.invalid hosts (fictional)', all('.example.invalid' in i['url'] for i in card['supportedInterfaces']))
check('no private key material anywhere', '"d"' not in json.dumps(card) and 'PRIVATE' not in json.dumps(card).upper())

# Map to NEXUS internal shape (05 §6) and back
def to_nexus(c):
    off = next((e['params'] for e in c['capabilities'].get('extensions', []) if e['uri'] == 'urn:nexus:ext:offer:v0'), {})
    return {'name': c['name'], 'description': c['description'], 'version': c['version'],
            'org': c.get('provider', {}).get('organization'),
            'endpoints': [{'protocol': 'a2a', 'url': i['url'], 'binding': i['protocolBinding'], 'version': i['protocolVersion']} for i in c['supportedInterfaces']],
            'capabilities': [{'key': s['id'], 'name': s['name'], 'description': s['description'], 'tags': s['tags']} for s in c['skills']],
            'offer': off, 'agent_card': c, 'status': 'pending_verification'}
def to_a2a(n):
    c = dict(n['agent_card'])
    c.update({'name': n['name'], 'description': n['description'], 'version': n['version'],
              'supportedInterfaces': [{'url': e['url'], 'protocolBinding': e['binding'], 'protocolVersion': e['version']} for e in n['endpoints']],
              'skills': [dict(next(s for s in n['agent_card']['skills'] if s['id'] == k['key']), id=k['key'], name=k['name'], description=k['description'], tags=k['tags']) for k in n['capabilities']]})
    return c
n = to_nexus(card)
check('import creates draft pending_verification', n['status'] == 'pending_verification')
check('offer currency NXC_SANDBOX', n['offer'].get('currency') == 'NXC_SANDBOX')
check('export -> re-import round-trips mapped fields', to_nexus(to_a2a(n)) == n)

print(f'\n{sum(results)}/{len(results)} checks passed')
sys.exit(0 if all(results) else 1)
