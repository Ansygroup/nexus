# ADR-046: AgentVerse OS inside NEXUS - what was measured, what blocks it

Status: proposed (2026-12-06). Measurement only; nothing deployed, no spend, G-LEGAL unchanged.

## Idea
One server, a desktop in the browser, one isolated container per project, VS Code and agents inside it,
reports to the owner over the ADR-045 channel. ADR-043 (org isolation) and ADR-044 (per-project workspace)
already give the isolation and workspace pieces on the core side.

## Measured (sandbox: 1 CPU, 1993 MB RAM, no root)
- Docker: not available. `docker`, `dockerd`, `podman` are absent and there is no /var/run/docker.sock. So
  the per-project container itself was NOT measured.
- code-server 4.149.0 (coder/code-server release) runs without Docker. Download 264.7 MB, unpacked 725 MB.
- One instance: /healthz answered 200 after 0.4 s. Idle RSS 204 MB with no browser connected.
- Three instances in parallel: all up after 2.0 s, idle RSS 462 MB total.
- Three projects, one code-server process each (own port, user-data-dir and project folder), local run:
  startup to /healthz 200: 0.92 s, 0.41 s, 0.41 s. Idle 153-154 MB and 0.3 s CPU each. With three headless
  Chrome pages loading the workbench: peak 258-260 MB each, 778 MB total, 1.3-1.4 s CPU each (4.2 s total
  over 13.4 s wall). An earlier run of three instances with three pages peaked at 1003 MB total.
- Rendering proof: a Chrome DevTools session waited for `.monaco-workbench` in the DOM, then took a
  screenshot: the workbench is drawn (Explorer showing the project's README.md, Welcome editor, status
  bar). An earlier virtual-time screenshot was blank, which only showed that method was wrong.
- Not isolation: all processes run as one user on one kernel. Cross-project file access was not tested.

## Limit
A real per-project container needs a host with a Docker daemon. This sandbox is not one. Free hosts with
Docker, from the vendors' own pages (checked 2026-12-06):
- GitHub Codespaces: free plan includes 120 core-hours and 15 GB storage per month
  (docs.github.com/en/billing/reference/product-usage-included). A 2-core machine is about 60 hours a month.
  Compute is metered as a money amount, and usage past it is charged unless a spending limit is set to 0.
- Oracle Always Free and Google Cloud e2-micro need a billing account or card. Not usable without the owner.

## Decision
Proposed first step: run code-server per project as a plain process under the existing sandbox runner
(no container) to prove the browser IDE flow, measured the same way. No container isolation claim until a
Docker host exists. Real isolation and any hosting stay owner decisions.
