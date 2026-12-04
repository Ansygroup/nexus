# ADR-036: Unlisted projects — registering a repository whose capabilities must not be published

Status: Accepted (owner decision 2026-12-04, via the main agent: "اعمل v0.2 يتعلم يسجّل مشروع private، مع قاعدة
واضحة: capability الريبو الخاص تتسجل لكنها تفضل غير مدرجة في الفهرس العام، والتقرير يقول إنها private ومش منشورة").
Triggered by a real failure, not a hypothetical.

## Problem

v0.2 could not register the owner's own repository. `POST /v1/projects/github` accepted `visibility: "public"`
only, and analysis refuses a public listing when the manifest's licence is not permissive
(`LICENSE_NOT_PUBLISHABLE`). The NEXUS repository carries no `LICENSE` file, so its manifest is honestly
`UNLICENSED`: registering it public was refused, registering it private was refused
(`VISIBILITY_NOT_SUPPORTED`), and the capability's evidence run could not get past its first step
(run 47271025549).

Both refusals were correct. The missing thing was a state, not a looser rule: a project that is registered,
analysed and evidenced, whose capabilities stay visible to its own org and never enter the public catalogue.

## Decision

1. `POST /v1/projects/github` accepts `visibility: "public" | "private"`. `private` means **unlisted**, not
   "the repository is hosted privately" — a GitHub-private repository is still refused (`REPO_NOT_PUBLIC`),
   because this build reads public metadata only. Any other value is `400 BAD_FIELD`.
2. The registration response carries `visibility`, `listed` and `published` (both false when unlisted) and a
   note that says the project is unlisted and its capabilities never enter the public catalogue.
3. The licence gate does not move: a manifest whose licence is not permissive still cannot be listed publicly
   (`LICENSE_NOT_PUBLISHABLE`).
4. An unlisted project cannot produce a listed capability. Analysing it with `visibility: "public"` is refused
   `422 PROJECT_UNLISTED`; the project's own visibility decides, so a registration flag cannot bypass the
   licence gate.
5. Capability visibility already scopes the catalogue query (`org_id = caller OR visibility = 'public'`), so an
   unlisted project's capabilities are invisible to every other org without a second mechanism.

## Evidence

`services/core/sim/registry_e2e.mjs`, against a live core in fake-GitHub mode:
- `T-REG-6` — the copyleft fixture registers unlisted: 201, `visibility: private`, `listed: false`,
  `published: false`, note says unlisted.
- `T-REG-7` — the project row stores `repo_visibility = private`.
- `T-REG-8` — analysing it with `visibility: "public"` is `422 PROJECT_UNLISTED`.
- `T-REG-9` — its capabilities exist for its own org and are absent from another org's catalogue.
- `T-REG-10` — the same copyleft repository registered public by another org still cannot be listed publicly
  (`LICENSE_NOT_PUBLISHABLE`): the gate did not move.
- `T-REG-5` — refused registrations still store nothing.

Fixture added: `services/core/fixtures/github/brackenhill/gpl-tools.json` (public, GPL-3.0) — the case the old
code could not express.

## Consequences

- The owner's repository can be registered, analysed and evidenced without pretending to a licence it does not
  have, and nothing about it is published.
- A future "make this project public" action must be a separate, explicit act that re-checks the licence at
  that moment; it is not a field on registration.
- `repo.analyze`'s evidence run can proceed against `Ansygroup/nexus` registered unlisted.
