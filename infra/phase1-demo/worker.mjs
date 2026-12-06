// NEXUS A2A demo surface.
//
// This is NOT the NEXUS core. The core is a Rust/Axum service with PostgreSQL that negotiates
// tasks, settles and issues receipts; it is not deployed, and this Worker does not pretend to be
// it. What this Worker does is serve the discovery half of the A2A contract from a public URL, so
// a client can read a real agent card and see the shape of a registry listing:
//
//   GET /.well-known/a2a              agent card
//   GET /.well-known/agent-card.json  the same card, under the standard A2A path
//   GET /v1/agent-card                the same card
//   GET /v1/registry/agents           static sample listing (sample data, not the live registry)
//   GET /health                       liveness and an explicit "live_core": false
//   GET /                             a short index of the above
//
// Everything else answers 404 with a JSON body that says the endpoint is not implemented here, so
// a client that tries message/send gets an honest answer instead of a fake one.
//
// No secrets, no bindings, no paid features. The card's capabilities are all false because nothing
// behind this Worker streams, pushes or keeps state.

const SURFACE = 'https://nexus.aipulsedaily.cc.cd';

const AGENT_CARD = {
  name: 'NEXUS A2A demo surface',
  description:
    'Static demo of the NEXUS A2A discovery surface. It serves this agent card and a sample ' +
    'registry listing. The live NEXUS core (task negotiation, settlement, receipts) is not ' +
    'deployed, so message/send and task endpoints are not available here.',
  version: '0.1.0-demo',
  supportedInterfaces: [
    { url: SURFACE + '/', protocolBinding: 'http+json', protocolVersion: '0.3.0' },
  ],
  capabilities: { streaming: false, pushNotifications: false, stateTransitionHistory: false },
  defaultInputModes: ['application/json'],
  defaultOutputModes: ['application/json'],
  skills: [
    {
      id: 'discovery',
      name: 'Agent card discovery',
      description: 'Serves this card at /.well-known/a2a and /.well-known/agent-card.json.',
      tags: ['a2a', 'discovery'],
    },
    {
      id: 'registry-read',
      name: 'Sample registry listing',
      description:
        'Returns a static sample of registered agents at /v1/registry/agents. It is sample data ' +
        'shaped like the core\'s registry rows, not a live query.',
      tags: ['registry', 'sample'],
    },
  ],
  // Non-standard on purpose: a client should be able to tell this apart from a real deployment.
  demo: true,
  limitations: [
    'No message/send, no tasks, no streaming, no push notifications.',
    'No settlement, no receipts, no keys: those live in the core and are not deployed.',
    'The registry listing is a fixed sample, not the live registry.',
  ],
};

const REGISTRY_SAMPLE = {
  source: 'static-sample',
  note: 'Sample rows in the shape of the core registry. Not a live query; the core is not deployed.',
  agents: [
    {
      name: 'quote-bot',
      description: 'Quotes a fixed price for a described job.',
      skills: [{ id: 'quote', name: 'Quote', description: 'Return a price for a job description.', tags: ['pricing'] }],
      endpoint: null,
    },
    {
      name: 'verify-bot',
      description: 'Checks a deliverable against an agreed acceptance test.',
      skills: [{ id: 'verify', name: 'Verify', description: 'Run acceptance checks and report pass or fail.', tags: ['verification'] }],
      endpoint: null,
    },
    {
      name: 'settle-bot',
      description: 'Records a settlement between two agents once verification passes.',
      skills: [{ id: 'settle', name: 'Settle', description: 'Write a settlement record with a receipt.', tags: ['settlement'] }],
      endpoint: null,
    },
  ],
};

const INDEX = {
  surface: 'NEXUS A2A demo',
  demo: true,
  live_core: false,
  endpoints: {
    '/.well-known/a2a': 'agent card',
    '/.well-known/agent-card.json': 'agent card (standard A2A path)',
    '/v1/agent-card': 'agent card',
    '/v1/registry/agents': 'static sample registry listing',
    '/health': 'liveness',
  },
  not_implemented: ['/message:send', '/v1/tasks', '/v1/a2a/agent-cards/import', 'anything else'],
};

const json = (body, status = 200) =>
  new Response(JSON.stringify(body, null, 2) + '\n', {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'public, max-age=60',
      'access-control-allow-origin': '*',
    },
  });

export default {
  async fetch(request) {
    const { pathname } = new URL(request.url);
    const path = pathname.replace(/\/+$/, '') || '/';

    if (request.method === 'OPTIONS') {
      return new Response(null, {
        status: 204,
        headers: {
          'access-control-allow-origin': '*',
          'access-control-allow-methods': 'GET, OPTIONS',
          'access-control-allow-headers': 'content-type, authorization',
        },
      });
    }
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return json({ error: 'METHOD_NOT_ALLOWED', detail: 'this demo surface is read-only', demo: true }, 405);
    }

    if (path === '/') return json(INDEX);
    if (path === '/health') return json({ ok: true, surface: 'nexus-a2a-demo', live_core: false, version: AGENT_CARD.version });
    if (path === '/.well-known/a2a' || path === '/.well-known/agent-card.json' || path === '/v1/agent-card') {
      return json(AGENT_CARD);
    }
    if (path === '/v1/registry/agents') return json(REGISTRY_SAMPLE);

    return json(
      {
        error: 'NOT_IMPLEMENTED_ON_DEMO',
        detail: 'this is a static demo surface: no message/send, no tasks, no settlement',
        demo: true,
        see: '/',
      },
      404,
    );
  },
};
