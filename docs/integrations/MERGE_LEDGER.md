# Merge ledger (integration/nexus-platform)

Base: `nexus/v03-analyzer` @ 2a4123b (already contains muse/phase0-docs, nexus/ci-workflow, nexus/v02-registry). Method: `git merge --no-ff` of each remaining branch, after checking for file overlap. No force-push, no history rewrite, no branch deleted, `main` untouched (still the initial commit 7cc95ed).

| Source branch | Unique commits vs base | Files integrated | Excluded | Conflicts | Tests run after merge | Decision |
|---|---|---|---|---|---|---|
| nexus/v02-design | 2 | docs/phase1/V02_REGISTRY_DESIGN.md | none | none | CI on integration branch (see below) | integrated |
| nexus/v03-dogfood | 1 | services/analyzer/results/dogfood-2026-12-01/*.json (14 static reports) | none | none | analyzer job (draft validation) | integrated as regression fixtures |
| nexus/sandbox-runner | 4 | sandbox/ (runner.py, policy_test.py, negative_test.py, images.allowlist, README), docs/phase1/ADR-021, docs/registry.md, .gitignore | `__pycache__/*.pyc` removed from the patch | none | policy_test 26/26 locally; negative_test NOT run (no Docker) | integrated, runs stay gated |
| nexus/auto-wrapper-design | 1 | docs/phase1/AUTO_WRAPPER_DESIGN.md, CLI_ANYTHING_ANALYSIS.md | none | none | docs only | integrated |
| muse/phase0-docs, nexus/ci-workflow, nexus/v02-registry, nexus/v03-analyzer | 0 (ancestors of base) | already present | | | | no action |

Remaining work: CI result for the merged tip is recorded in the final report, not here. docs/business-model.md was deliberately kept out of the public repo (owner decision).

## 2026-12-01 10:06 additions
| Source | Content | Decision |
|---|---|---|
| e2e agent patch (local branch nexus/e2e-fixtures, 45 files under tests/e2e) | 7 pinned fixtures, 33 adversarial tests, lifecycle E2E (offline tier) | Applied with `git am` on integration; adapted to the new staging-only runner (tests set NEXUS_SANDBOX_STAGING). 3 of its 5 recorded gaps are now fixed (hostile project gets no wrapper, pipe-to-shell and injection phrases flagged, argv must be a list) and their expectedFailure markers were turned into regular tests. Still open: schema alone allows open network/secrets (Rust gate only), container-service and mcp.json detection. Live tier (Rust+Postgres) not run. **Re-checked against the code 2026-12-07, two of the three are closed:** `services/analyzer/analyze.mjs:88,105,124` now detects docker-compose files, a Dockerfile (containerized / `kinds_hint: container`) and an `mcp.json`/`server.json` config, and `.github/workflows/ci.yml:153` runs the lifecycle E2E "offline + live tier vs running core". **Still open, and it is the one that matters:** the schema still permits `network: "open"` and up to 10 secret names (`services/core/contracts/capability-manifest.schema.json:151-176`); only the Rust gate denies them (`services/core/src/capabilities.rs:167,302`, `POLICY_NETWORK_DENIED` / `POLICY_SECRETS_DENIED`). |
| gateway (services/gateway) | registry, trust ladder, invoke, MCP stdio server, Actions runtime | Original work on integration; 17 offline unit tests + real E2E 13/13 (docs/evidence/) |

## 2026-12-01 11:22 additions
| Source | Content | Decision |
|---|---|---|
| PR #7 planner | services/gateway/planner.mjs, MCP run_plan, 12 offline tests | Merged (fast-forward) into integration after green CI |
| PR #8 second capability | manifest.draft, workflow dispatch by capability, real 2-step plan E2E 9/9 (docs/evidence/plan-2step-e2e-2026-12-01.json) | Merged |
| PR #9 Rust bridge | services/gateway/rust_registry.mjs (one-way mirror), sim/gateway_bridge.mjs 7/7 in CI | Merged. Limits: gateway keeps run evidence; Rust does not consume it (its own evidence level stays unchanged). Mirror is one-way and file-backed gateway is still the runtime path. |

## 2026-12-01 14:30 additions (PRs #13-#16 on main)
| Source | Content | Decision |
|---|---|---|
| PR #13 analyzer v1.1 | analyzer emits manifest v1.1 (CI commands as data in setup); 16 drafts regenerated offline, 12 validate | Merged (7bfcf7b), CI green |
| PR #14 ripgrep capability | DispatchRuntime, text.search manifest, third-party-run workflow; ripgrep 14.1.1 pinned sha built and run sandboxed on Actions; real E2E 7/7 (docs/evidence/ripgrep-capability-*.json) | Merged (e148229), CI green |
| PR #15 evidence to core | gateway pushes tested evidence (test_run) to the Rust core via sandbox evidence/level endpoints; bridge 13/13 in CI. Limit: `executed` not pushed (core has no import endpoint yet) | Merged (3b9465f), CI green |
| PR #16 planner retry + autoplan | bounded retries on runtime failures only; deterministic goal planning by required-field matching; planner tests 20/20; real autoplan E2E 11/11 on Actions (docs/evidence/) | Merged (b73de6c), CI green |

## 2026-12-01 15:30 additions (PRs #17-#23 on main)
| Source | Content | Decision |
|---|---|---|
| PR #17 manifest.validate capability | third real capability (no network), CI + real E2E evidence (docs/evidence/manifest-validate-e2e-2026-12-01.json) | Merged, CI green (runs 46647324927/46647771852) |
| PR #18 live tier in CI | Rust+Postgres live E2E tier runs on Actions: 41 pass / 0 fail / 23 skip, live_tier=ran | Merged, CI green (run 46648412687) |
| PR #19 signed evidence import | core /evidence/import: Ed25519 envelope + pinned-SHA check + Actions-run-URL check + approved-adapter gate; plain /evidence refuses level=executed; 12/12 + disabled 1/1 | Merged, CI green (run 46651380226) |
| PR #20 signed push wiring | gateway RustRegistry.pushExecuted signs and imports; runner private key only via env NEXUS_RUNNER_PRIV_JWK generated inside CI, never in files/logs; evidence import 15/15 incl T-EVIMP-11/12/13 | Merged, CI green (run 46652625135) |
| PR #21 python entry detection | analyzer detects Python entrypoints | Merged, CI green (run 46654181063) |
| PR #22 MCP server evidence | MCP server evidence wiring | Merged, CI green (run 46655582341) |
| PR #23 planner shape matching | producer selection requires field compatibility (type + pattern + min/max); constraint-unique shape fallback; ambiguous shape match refused, never guesses; planner tests 20 -> 23 | Merged (b994909), CI green (run 46656621939) |

## 2026-12-01 17:50 additions (PRs #25-#30 on main)
| Source | Content | Decision |
|---|---|---|
| PR #25 analyzer io v1.1 | analyzer reads project io (inputs/outputs) into manifests v1.1 | Merged (946e4c6), CI green |
| PR #26 deps.audit capability | 5th real capability: dependency audit of the gateway itself (71 deps), no network at invoke; live E2E 11/11 on Actions (docs/evidence/deps-audit-e2e-2026-12-01.json) | Merged (ba28783), CI green (run 46667126948) |
| PR #27 real 3-capability chain | planner chains repo.analyze -> manifest.draft -> manifest.validate with real data flow; E2E 11/11 (docs/evidence/plan3-e2e-2026-12-01.json) | Merged (fc44974), CI green (run 46669326399) |
| PR #28 GET list endpoints | gateway list endpoints for capabilities/runs; gateway suite 79/79 | Merged (806785a), CI green (run 46677047531) |
| PR #29 A2A Agent Card DB | Agent Card import/export to the registry DB per docs/phase0/05 §6; suite 85/85, T-A2A-1 x6 checks | Merged (21ea050), CI green (run 46680416074, 3 rounds: Option.ok, organizations FK, MIGRATIONS size) |
| PR #30 MCP adapter | real stdio JSON-RPC client + adapter: external MCP server tools become capabilities (claimed->tested->executed via real tools/call); schema sanitization to the enforced subset, dropped keywords recorded; pinned by sha1(command+args+serverInfo); tested vs our own reference server 13/13, no mocks/network/third-party code | Merged (b6e3465), CI green (run 46682590702) |

## 2026-12-01 18:10 additions (PRs #31-#35 on main)
| Source | Content | Decision |
|---|---|---|
| PR #31 ledger update | MERGE_LEDGER rows for PRs #25-#30 | Merged (0c79c1e), docs only, CI green |
| PR #32 OpenAPI adapter | real HTTP adapter: OpenAPI 3.x operations become capabilities (claimed->tested->executed via real fetch); path/query/body wiring, real timeouts, HTTP>=400 and connection errors are clean failures; schema sanitization like MCP; tested vs our own fixture service 15/15 (localhost, no mocks) | Merged (00908bd), CI green (run 46683572282) |
| PR #33 ES256 runner keys | core verifies imported evidence with Ed25519 OR ECDSA P-256 (ES256) trusted-runner keys (JWK kty/crv); multiple configured keys = cross-algorithm rotation window; gateway signs by JWK kty (JWS ES256 = SHA-256 + IEEE-P1363); agent credentials stay Ed25519-only; Rust 37/37 incl. fixed cross-impl vector produced by Node.js; gateway signing tests 6/6. Cargo.lock regenerated via a temporary branch workflow, removed before merge | Merged (f0a5ff4), CI green (run 46685230013) |
| PR #34 ES256 live tier | live evidence-import tier (real server + Postgres) runs with BOTH Ed25519 and ES256 runner keys configured: T-EVIMP-14 ES256 import accepted, T-EVIMP-15 Ed25519 verifies alongside, T-EVIMP-16 unconfigured P-256 refused; sim signing kty-aware; keys generated in CI, env-only; suite 18/18 | Merged (c7b942c), CI green (run 46686173207) |
| PR #35 validator fuzz + crash fix | deterministic-seeded fuzz of lib/validate.mjs (44k cases): zero crashes, deterministic, unsupported keywords always reported, satisfiers pass / wrong types fail. REAL BUG fixed: validate() stack-overflowed on ~20k-deep nested manifests; now refuses depth >100 as a clean validation error | Merged (ca1be81), CI green (run 46686841174) |

## 2026-12-01 18:30 additions (PRs #37-#39 on main)
| Source | Content | Decision |
|---|---|---|
| PR #37 M3 approvals | approvals table (migration 0007): agent-added isolated adapters require human approval (202 pending, root GET /v1/approvals + POST /v1/approvals/{id}/decision); adapter CHECK ('github_actions','container','gpu','local'); T-APPR-1..11+SETUP 13/13 | Merged (c49da43), CI green (run 46688611668) |
| PR #38 M3 reputation endpoint | GET /v1/agents/{id}/reputation over reputation_events; T-REP-1..7 7/7 | Merged (b306e91), CI green (run 46689222785) |
| PR #39 M3 dispute evidence | dispute_evidence table (migration 0008) + disputes.evidence_deadline_at (72h): both parties submit (201), non-party 403, root reads trail newest-first, dispute read party-or-root only, evidence refused after resolution (409 DISPUTE_CLOSED) and past deadline (409 EVIDENCE_CLOSED); M2-DSP-EV1..4 in lifecycle e2e (89/89) | Merged (d08d98f), CI green (run 46690367381) |

## 2026-12-01 20:30 additions (PRs #40-#44 on main)
| Source | Content | Decision |
|---|---|---|
| PR #40 ledger docs | MERGE_LEDGER rows for PRs #36-#39 | Merged (f745149), docs only |
| PR #41 M3 appeals + arbitration | dispute_appeals table (migration 0009): one appeal per party per dispute, evidence deadline reset, root arbitration decision (uphold/reverse) with signed outcome; M2-APL-1..9 in lifecycle e2e (98/98) | Merged (45a39e3), CI green (run 46691839911) |
| PR #42 analyzer v0.4 | analyzer extracts entry_points + http_routes (Express/Fastify/Axum/Actix patterns) + parses lockfiles (package-lock, Cargo.lock) for pinned deps; 18/18 offline engine tests | Merged (9a2eba5), CI green (run 46707914641) |
| PR #43 6th real capability api.surface | api.surface capability executed end-to-end on Actions against our own repo (Ansygroup/nexus@45a39e3): 11/11 real checks, evidence docs/evidence/api-surface-e2e-2026-12-01.json; 6 real capabilities total | Merged (c70232f), CI green (run 46710196147) |
| PR #44 M4 load tier + 2 real concurrency fixes | sim tier: 12 concurrent full lifecycles (each settled exactly once), 8-way Idempotency-Key storm (one task, identical replies), health after load. Found and fixed 2 REAL defects: (1) pool hold-and-wait - verify_agent_payload and registry::discover requested a second pool connection inside open transactions -> 30s timeouts + 500s under 12-way concurrency (pool=10); fixed by making verify generic over sqlx::Executor (tx passed at all 6 call sites) and moving discover before the tx; same load went 61s/3 failures -> 1.3s/0 failures. (2) audit-chain inversion - audit_logs id assigned via column DEFAULT before the advisory lock, so id order diverged from commit order under concurrency (10 broken rows); migration 0010 assigns id inside the trigger under pg_advisory_xact_lock(4242): id order == chain order == commit order. Suite 101/101 | Merged (57a088f), CI green (run 46715366848) |
