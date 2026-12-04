# MiroFish-Offline on a free GitHub runner (SHA 313fe64), 2026-12-04. Final: not practical.
- Runner: 4 CPU cores, 15 GB RAM, no GPU. App ran isolated (no egress); health endpoint OK in every attempt.
- Attempt 1: model pull killed (exit 137). Attempt 2: mcp 2.x broke camel-ai; fixed with mcp<2. Pull step was silently failing.
- Attempt 3 (qwen2.5:1.5b, run 47329290409): ontology returned invalid JSON after 285 s. 0 entities, 0 edges, 0 rounds.
- Attempt 4 (qwen2.5:3b, run 47333444537): ontology timed out at 901.8 s. 0 entities, 0 edges, 0 rounds.
- Conclusion: the simulation never got past ontology. Not tested further; no retries by owner decision.
