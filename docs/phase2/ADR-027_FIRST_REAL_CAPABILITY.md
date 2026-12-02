# ADR-027: First real owner capability on the container path (text.blog_analyze)

Status: Accepted (owner via main agent, 2026-12-02: "then the first real owner capability on the
container path. Free options, no real payments"). Builds on ADR-025/ADR-026.

## Decision

`text.blog_analyze`: analyzes an Arabic or English blog draft for the owner's blog network — words,
characters, unique words, reading time at 180 wpm, top 5 content tokens (length >= 3, common
Arabic/English stopwords excluded). The program is NEXUS-owned inline python in the manifest's
entrypoint argv: no third-party code, no network (the sandbox forbids it), no cost beyond runner
minutes. It lives in `capabilities/blog-analyze/` and ships through the same trust ladder as every
capability: analysis -> claimed, signed executed evidence from a direct sandboxed run -> executed,
then dispatchable on the container adapter.

## Why this one

- Real value for the owner's actual work (draft checks for the blog network), not a demo.
- Pure compute on the input: the ADR-021 sandbox (`network: none`, read-only, non-root) is the whole
  story; no secrets, no fetching, nothing leaves the runner.
- Deterministic output, so the E2E asserts exact numbers on a fixed Arabic sample (P2-32).

## Consequences

- The docker-runtime-evidence workflow now renders and analyzes two manifests (fixtures + this one)
  merged per run; fixtures and the real capability climb the same ladder in one proof.
- Honest limits unchanged from ADR-025/026 (60s ceiling, input.json contract, pull-based status).
  Richer analysis (per-language models, embeddings) would need a bigger image and network at build
  time: a future owner decision, not started.
