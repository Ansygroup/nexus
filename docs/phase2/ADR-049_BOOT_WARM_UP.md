# ADR-049: the boot pays the daemon's first contact with an image

Status: accepted (2026-12-08). Trigger: a measured cold start (2026-12-08, run `48014431107`, one fresh runner)
put 1,822 ms of a 2,556 ms pre-output path into a single `docker create`, while the next create of the same image
on the same daemon cost 35-200 ms.

## Before
The core started with nothing warmed. A user's first container run paid whatever the daemon had not yet done with
the image: 626 ms of pull, 1,822 ms of first create, 82 ms to the first byte, 26 ms of program - 2,556 ms before
anything appeared. The daemon's own state decided that number, and the request carried it.

## Decision
At boot, when the container runtime is enabled (`NEXUS_SANDBOX_ENABLE=1`) and warm-up is not disabled
(`NEXUS_WARM_IMAGES=0`), the core creates one throwaway container per digest already approved in
`sandbox/images.allowlist`, never starts it, and removes it. It runs on its own thread so the boot never waits,
touches one digest once so a second boot does nothing extra, removes the container on every path including a
failed create, and reports each outcome as a single `WARMUP` line without ever failing the boot. Only digests the
allowlist already approved are touched, and nothing is started, so the runner's gates still govern every real run.

## What this does and does not do
It guarantees that the daemon has met the image before a user's request arrives. It does **not** save 1,822 ms per
request: in the measured run the warm-up itself cost 114 ms, because by boot time the daemon had already finished
unpacking, so part of the cold cost was being absorbed by the seconds between the pull and the first request. Five
full runs after the warm-up measured 549 ms dispatch / 365 ms container / 187 ms core+gateway (medians, n=5), and
none of them paid the cold first-create.

## Consequences
1. A deploy that never warms (warm-up disabled, or a digest not in the allowlist) keeps the old cold behaviour;
   that is a visible line in the boot log, not a silent difference.
2. The boot does one `docker create` per allowlisted digest. With a long allowlist that is bounded work on one
   thread, never on the request path.
3. A leftover `nexus-warmup-*` container would be a bug: it is removed on every path, and CI asks docker for the
   count after boot (`WARMUP_LEFTOVERS count=0 names=none`, run `48015902327`).
