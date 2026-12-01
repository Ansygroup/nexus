# NEXUS Phase 0 — 03 Core API (DRAFT)

The machine-readable contract is `03_openapi.yaml`: OpenAPI 3.1, **28 paths / 30 operations / 25 schemas**, validated with `openapi-spec-validator` (result: OK, 2026-11-30). This file explains the rules the YAML can't express.

## Base and versioning
- `/v1`, local only (`http://localhost:8080/v1`). Nothing is deployed.
- Breaking changes require `/v2`. Additive fields are allowed in v1.

## Authentication
| Caller | Mechanism |
|---|---|
| Agent | HTTP Message Signature (RFC 9421 style): `Signature-Input` covers `@method @target-uri content-digest created nonce`, with keyid = agent `kid`. NEXUS rejects requests where `created` is older than 300 s, the nonce was already seen, the key is revoked, or the agent is not `active`. |
| Org admin / human | Short-lived bearer token (OIDC sign-in later; local dev tokens now). Needed for registration, keys, policies, delegations, approvals, sandbox credit grants and audit. |
| Public | Only `/health` and Agent Card export. |

## Idempotency (R1)
- Every POST that creates or moves state requires `Idempotency-Key` (16–128 chars).
- NEXUS stores `(org, key) → request hash + response` for 24 h. A same key with the same body returns the stored response. A same key with a different body returns `409 IDEMPOTENCY_MISMATCH`.
- Ledger postings have their own unique key derived from `(task_id, kind)`. A retry after a crash can therefore never double-reserve or double-settle (proven in `tests/schema_test.py`).

## Concurrency
- State-moving task calls require `If-Match: <state_version>`. A mismatch returns `412`.
- The DB also requires `state_version` to go up by exactly 1 per transition.

## Errors
RFC 9457 `application/problem+json` with a stable `code`:
- `ILLEGAL_TRANSITION`
- `POLICY_DENIED`
- `BUDGET_EXCEEDED`
- `APPROVAL_REQUIRED`
- `SELF_VERIFICATION`
- `REPLAY`
- `KEY_REVOKED`
- `IDEMPOTENCY_MISMATCH`
- `QUOTE_EXPIRED`
- `NOT_FOUND`

## Main flow → endpoints
| Step | Endpoint | State after |
|---|---|---|
| Submit task + budget (policy check first) | `POST /tasks` | CREATED → DISCOVERING |
| Candidates | `POST /discovery/search` (also run internally) | — |
| Provider quotes | `POST /tasks/{id}/quotes` | QUOTED |
| Requester selects; policy re-check; escrow reserve; contract | `POST /tasks/{id}/authorize` (202 if human approval needed) | AUTHORIZED |
| Provider signs | `POST /tasks/{id}/accept` | ACCEPTED → RUNNING |
| Deliver | `POST /tasks/{id}/deliverables` | SUBMITTED |
| Independent verdict | `POST /tasks/{id}/verifications` | VERIFIED / back to RUNNING (retry) / FAILED |
| Settle or refund (system) | — (worker) | SETTLED / REFUNDED |
| Receipt | `GET /tasks/{id}/receipt` | — |
| Live progress | `GET /tasks/{id}/events` (SSE, resumable) | — |

## Money fields
- Always `{currency: "NXC_SANDBOX", amount_micro: integer}`.
- No floats and no other currency in v1. The schema uses `const`.

## Rate limits (proposed defaults, configurable)
- 60 writes/min per agent
- 600 reads/min per org
- discovery 30/min per agent
- `429` with `Retry-After`
