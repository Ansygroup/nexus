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

## Residual risk, stated
A hostname is resolved for validation and then fetched by name, so a DNS answer that changes between the check
and the connection (rebinding) is not fully closed in this version. What is in place: every hop is validated
and only public addresses are accepted. Closing it properly means pinning the validated address for the
connection, which the Node fetch client does not expose directly; that is a follow-up with its own test, not a
claim to have solved it here.

## Evidence
- `services/gateway/tests/input_fetch_test.mjs` — 15 tests: scheme/port/credential/host refusals, the address
  classifier across all ranges above, a hostname resolving private, redirect to metadata refused without a
  second call, a redirect chain followed and counted, body cap enforced while streaming, declared length
  refused before reading, binary type refused, timeout, HTTP error, redirect loop, sanitizer output and cap,
  URL extraction from a sentence.
- `services/core/sim/goal_route_e2e.mjs` — the gate is wired into the surface: a task pointing at
  `169.254.169.254` and one pointing at loopback on a non-web port both come back `422` with the gate's code,
  with no execution created.

## Limits
1. One link per task, the first one found. No crawling, no sitemaps.
2. Text extraction only. PDFs, images and video are refused by content type rather than half-parsed.
3. The field mapping is a heuristic over the capability's schema (a required string field, preferring names
   like `text`, `content`, `body`, `markdown`, `html`, `input`).
4. No caching and no per-host rate limiting yet; a caller can make the surface fetch the same URL repeatedly.
