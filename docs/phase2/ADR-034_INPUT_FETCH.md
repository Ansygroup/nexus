# ADR-034: input from a link — the fetch gate

Status: accepted (2026-12-03). Follows ADR-032 (job surface) and ADR-033 (goal routing).

## Problem
After ADR-033 a person can send a task and NEXUS picks the capability. They still had to hand-write the input
JSON. The product sentence is "a task goes in", not "a task plus a correctly shaped payload goes in": someone
writing "count the words in https://example.com/post" expects the page to be used, not a schema error.

## Decision
When the caller supplies no input and the task contains an `http(s)` link, the job surface fetches that link
(`services/gateway/input_fetch.mjs`), reduces it to text, places it in the capability's own required string
field, and records what it did:

```json
"input_source": { "kind": "url", "requested_url": "...", "final_url": "...", "content_type": "text/html",
                  "bytes": 48213, "chars": 3940, "field": "text", "hops": 1 }
```

Input the caller did supply is never touched or topped up. If the capability's schema has no required string
field to receive the text, the job fails `422 INPUT_UNMAPPABLE` naming the schema's required fields, because
guessing a field name is how a wrong value ends up in the wrong place.

## The gate
This is the only code path in the platform that reaches a URL a user supplied, so the rules are refusals, not
best efforts. Every one of them is unit-tested with an injected resolver and fetch, so no test needs the network.

| Rule | Refusal |
| --- | --- |
| Only `http`/`https` | `URL_SCHEME_BLOCKED` |
| Only ports 80 and 443 | `URL_PORT_BLOCKED` |
| No credentials in the URL | `URL_CREDENTIALS_BLOCKED` |
| Hostname resolved here; every answer must be public | `ADDRESS_BLOCKED` |
| `localhost`, `*.localhost`, `*.local`, `*.internal` refused by name | `HOST_BLOCKED` |
| Loopback, private, link-local, CGNAT, multicast, reserved, IPv6 ULA/link-local, `169.254.169.254` | `ADDRESS_BLOCKED` |
| Redirects followed by hand, max 3, every hop re-checked | `TOO_MANY_REDIRECTS`, or the hop's own code |
| Body cap (2 MB default, `NEXUS_FETCH_MAX_BYTES`) | `BODY_TOO_LARGE` |
| Total timeout (8 s default, `NEXUS_FETCH_TIMEOUT_MS`) | `FETCH_TIMEOUT` |
| Text-like content types only | `CONTENT_TYPE_BLOCKED` |
| Markup stripped before it can reach a pipeline | (sanitize, then cap at 20 000 chars) |

An oversized body is refused, never truncated: half a document presented as the document is a wrong answer that
looks right. Script, style, iframe, object and embed blocks are removed whole, then tags, then entities are
decoded, then control characters and runs of whitespace are collapsed.

## DNS rebinding: closed by pinning the connection
The attack is one step: a name that answers with a public address for the check and a private one for the
connection. Validating the name and then fetching the name leaves that door open, so the fetch does not connect
by name at all (`nodeRequest` in `input_fetch.mjs`):

1. The name is resolved once, here, and every answer must be public.
2. One validated address is pinned, and the socket is opened to **that address** through a custom `lookup` on the
   request, which returns the pinned address and never consults DNS.
3. The `Host` header and TLS SNI still carry the original name, so the site serves the right virtual host and
   certificate checks still run against the name.
4. Each redirect hop repeats all four steps for the new URL.

There is no second resolution, so there is no window between the check and the connection. Node asks `lookup`
with `{ all: true }` under happy-eyeballs; the answer is shaped accordingly, which is why the real-socket test
below exercises the same path the platform runs.

## Evidence
- `services/gateway/tests/input_fetch_test.mjs` — 26 tests: scheme/port/credential/host refusals, the address
  classifier across all ranges above, a hostname resolving private, redirect to metadata refused without a
  second call, a redirect chain followed and counted, body cap enforced while streaming, declared length
  refused before reading, binary type refused, timeout, HTTP error, redirect loop, sanitizer output and cap,
  URL extraction from a sentence, the address-retry cases (a refused address moves on in order; all addresses
  failing is one failure that names what was tried; a certificate error is not retried elsewhere), and the
  rebinding cases: a resolver that answers public first and loopback
  second is consulted **once** and the request goes to the public address; a resolver that answers loopback
  first is refused before any request; each redirect hop is pinned on its own. One test runs a real HTTP server
  on loopback and calls the transport with a pinned address and a name that does not resolve at all: the socket
  reaches the server and the `Host` header still carries the real name.
- `services/core/sim/goal_route_e2e.mjs` — the gate is wired into the surface: a task pointing at
  `169.254.169.254` and one pointing at loopback on a non-web port both come back `422` with the gate's code,
  with no execution created.

## Limits
1. One link per task, the first one found. No crawling, no sitemaps.
2. Text extraction only. PDFs, images and video are refused by content type rather than half-parsed.
3. The field mapping is a heuristic over the capability's schema (a required string field, preferring names
   like `text`, `content`, `body`, `markdown`, `html`, `input`).
4. ~~No caching and no per-host rate limiting yet; a caller can make the surface fetch the same URL repeatedly.~~
   **Closed 2026-12-07.** Both live in `input_fetch.mjs` and are on by default:
   - Per host, a sliding window: `NEXUS_FETCH_PER_HOST_PER_MIN` (default 10 per 60 s), one token per hop, taken
     before any socket opens, refused `HOST_RATE_LIMITED` with `retry_after_s`. `0` turns the bucket off, the
     same convention the core's limiter uses. The map is bounded (`NEXUS_FETCH_LIMITER_MAX_KEYS`, default 5000),
     dropping the oldest-touched host rather than growing.
   - A text cache keyed by the URL the caller asked for: `NEXUS_FETCH_CACHE_TTL_MS` (default 60 s) and
     `NEXUS_FETCH_CACHE_MAX` (default 200, oldest-first eviction). Only successes are stored, never a refusal,
     because the site may be up a minute later and a cached refusal would hide that. A hit skips the network and
     the limiter, since it makes no request, and says so: the result carries `cached: true` and the job's
     `input_source.cached` records it, so a reader can tell a fresh fetch from a remembered one.
   - Both are **per process**, the same constraint ADR-038 records for the core's limiter: two instances keep two
     windows and two caches. The re-review trigger is ADR-038's: more than one replica, or the first paying
     customer, and this has to become shared.
5. A hop tries up to four validated addresses, in the order the resolver returned them, and only a failure to
   reach an address (refused, unreachable, reset, timed out) moves on to the next. Pinning stops a new
   resolution; it does not stop using another address that was checked in the same breath, so one dead address
   does not read as "the site is down". Every address tried was validated first, and the record carries how many
   were tried.
6. The per-host window and the cache were added 2026-12-07 and are proven in the same suite: one host stops at
   its limit while another host in the same window still fetches, a drained window allows the host again, the
   same URL twice is one request, an expired entry refetches, a refusal is never cached, and the cache stays
   under its cap. Removing the two lines that implement them makes three of those tests fail, which is how the
   suite is known to measure the feature and not the file.
