# quartz-site — draft card

Quartz (jackyzha0/quartz), MIT, pinned at `b7583817fe77d09b83bc3c0bfc5a3882c1bd798a`, from the scout run of
2026-12-05 (topic: "content generator markdown", 13,671 stars).

Status: **claimed, not tested.** The scout's static analysis found one wrappable entry point (`cli.run`). The
manifest declares `site.build`, the shape a wrapper would take: a Markdown document in, a static page out, no
network, scratch filesystem. `entry.mjs` validates its input and refuses with `DRAFT_CARD`; the pinned project is
never installed or executed, and running it needs the owner's approval for this exact commit (ADR-021).

Evidence level stays `claimed` until a wrapper exists and a sandbox run produces measured output.
