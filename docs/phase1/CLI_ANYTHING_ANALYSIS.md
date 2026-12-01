# CLI-Anything (HKUDS) deep analysis, and what NEXUS takes from it

Source: github.com/HKUDS/CLI-Anything, Apache-2.0, read at a shallow clone on 2026-12-01. All statements below come from files in that repo (paths given). Nothing was installed or run.

## 0. Short version (Arabic summary / ملخص)
- CLI-Anything **لا يغلف البرامج تلقائيًا بكود ثابت**. هو مجموعة تعليمات (HARNESS.md، 7 مراحل) يقرأها وكيل برمجة (Claude Code/Codex) فيكتب CLI كامل لبرنامج معيّن. الذكاء كله في الـLLM، والمستودع يعطيه "منهجية + قوالب + بوابات جودة".
- الجزء الآلي فعلًا صغير: `skill_generator.py` يقرأ كود CLI مكتوب بـClick عبر AST ويولّد `SKILL.md` من قالب. وبعده `cli-hub` سجل (registry) + مدير حزم.
- الدرس الأهم لنا: **الغلاف = عقد (SKILL.md/manifest) + backend حقيقي + اختبارات**. نحن نأخذ الفكرة ونغيّر طريقة التنفيذ: توليد ثابت من تقرير التحليل، تشغيل فقط داخل بيئة معزولة، ثقة تُكتسب بالاختبار.

## 1. What it is, architecturally
Three layers, loosely coupled:

1. **Generator layer (the plugin)**: `cli-anything-plugin/`. Markdown "commands" (`commands/cli-anything.md`, `refine.md`, `test.md`, `validate.md`, `list.md`) plus `HARNESS.md` (747 lines, the SOP) plus `guides/` (session locking, MCP backend, preview protocol, filter translation, timecode, PyPI publishing, skill generation). A host agent loads these as slash commands. The "engine" is the host LLM following the SOP. There is no deterministic code that reads an arbitrary repo and emits a wrapper.
2. **Harness layer (the output)**: one `<software>/agent-harness/` per app, a PEP 420 package `cli_anything.<software>` with `core/` (domain logic), `utils/<software>_backend.py` (subprocess wrapper around the real binary), a Click CLI with `--json` and a REPL (`repl_skin.py`), `tests/` (`TEST.md`, `test_core.py`, `test_full_e2e.py`), and `skills/SKILL.md`. 79 entries in registry.json (gimp, blender, libreoffice, obs-studio, n8n, zotero, ...).
3. **Distribution layer**: `cli-hub/` (a pip package `cli-anything-hub`: `registry.py`, `installer.py`, `matrix.py`, `preview.py`) over three JSON registries: `registry.json` (79 harness entries: name, version, `install_cmd`, `entry_point`, `skill_md`, category, requires, contributors), `public_registry.json` (third-party CLIs installed by npm/brew/pip), `matrix_registry.json` (capability x provider workflows, e.g. `video-creation`). Also `docs/hub/openapi.json` and `llms.txt` (a read-only registry API and LLM-readable index), and `cli-hub-meta-skill/SKILL.md` (one skill that teaches an agent to discover and install the rest).

### The 7-phase SOP (HARNESS.md)
1 analyze the codebase (find backend engine, map GUI actions to API calls, find the data model, find existing CLIs, find the undo/command system) -> 2 design CLI (command groups, state model, `--json` + human output) -> 3 implement (data layer, probe/info commands, mutation commands, backend wrapper, render/export, session + locking, REPL) -> 4 write TEST.md plan first -> 5 implement tests (unit, E2E with the real software, subprocess tests of the installed CLI) -> 6 append results to TEST.md -> 6.5 generate SKILL.md -> 7 package and publish.

### Design rules worth noting
- **Use the real software, never reimplement it.** The harness is a structured front door to the real engine (`libreoffice --headless`, `blender --background`, `melt`). No graceful fallback.
- **Always `--json`; always an introspection command** (`info`, `list`, `status`) so an agent can look before it acts.
- **Fail loudly with install hints.**
- **Rendering gap**: if your CLI edits project files, make sure the real renderer applies the edits (native engine > translated filtergraph > script).
- **MCP backend pattern** for software that already exposes MCP instead of a CLI.
- **Preview bundle protocol** (`preview-bundle/v1`, session head + immutable bundles + trajectory): a checkable artifact after each step.
- **Namespace packages** (`cli_anything.*`) so dozens of harnesses coexist.
- **Verification**: output magic bytes, pixel/audio probes. "It exited 0" is not evidence.

### The only real automation: `skill_generator.py` (603 lines)
`extract_cli_metadata(harness_path)` -> parses the harness `*_cli.py` with `ast`, reads Click decorators and docstrings (`_click_decorator_info`, `extract_commands_from_cli`) to build `CommandGroup/CommandInfo`; takes the intro from README, the system package from README text, the version from `setup.py`; `generate_examples` makes sample commands; `generate_skill_md` renders `templates/SKILL.md.template` (Jinja2, with a simple fallback). Output: `skills/cli-anything-<name>/SKILL.md` with YAML frontmatter (`name`, `description`) and sections Installation, Command Groups (tables), Examples, State, Output. Lesson: **static AST extraction of an existing CLI into a skill file works and is cheap.** It only works because the harness was already written to a fixed shape.

## 2. How it "wraps any program" (honest reading)
It does not. It **generates a new CLI by LLM labor**, per program, with a heavy QA gate. The result is high quality (hand-reviewed, real-binary E2E tests, 2,400+ tests claimed in README) but slow, costly in tokens, and unsafe to run unattended against unknown repos: the generating agent reads, builds, and runs the target on a developer machine. That is the opposite of NEXUS's rules (no clone, no run on registration, no code stored).

## 3. What NEXUS can take, adapt, or skip
| CLI-Anything idea | Verdict for NEXUS | How |
|---|---|---|
| SKILL.md as the agent-facing contract (frontmatter + commands + examples + JSON guidance) | **Take** | We already have SKILL.md in `docs/skills/`. Generate one per wrapped capability from the manifest. |
| Static AST extraction of Click commands (`skill_generator.py`) | **Take the technique** | Extend our analyzer: Python (`click`, `typer`, `argparse` via AST), Node (`commander`, `yargs`), Go (`cobra`), Rust (`clap`). Needs fetched file contents through the GitHub API, still no clone. |
| `--json` everywhere + introspection command | **Take as a contract rule** | Wrapper input/output mapping requires machine output; if the project has none, mark `needs_output_adapter`. |
| Real-software-as-hard-dependency | **Take** | Wrapper never re-implements; it invokes the project. Fits the isolated runner. |
| TEST.md plan-first + subprocess tests | **Take, auto-generated** | Our "contract test": generated from schemas and examples, run only in the sandbox. This is what moves `detected` -> `tested`. |
| Registry JSON (`registry.json`, `entry_point`, `install_cmd`, `skill_md`) | **Take shape** | Map to our manifest `setup`, `entrypoint`, `skill_ref`. Add `commit_sha` (they do not pin). |
| Matrix (capability x provider) | **Take idea for v0.5+** | Matches our capability-key model: one capability, several providers, pick by trust, price, latency. |
| `llms.txt` + `openapi.json` + meta-skill for discovery | **Take** | NEXUS should publish the same for its own registry. |
| Preview-bundle protocol | **Later** | Maps to our `evidence` artifacts with sha256. Don't build yet. |
| 7-phase LLM generation of full harness | **Optional "deep" mode** | For high-value projects, a human-approved LLM job produces a richer harness in a branch/PR, inside the sandbox, off by default. |
| Their harnesses as ready wrappers | **Reuse as `provider: cli-anything`** | License Apache-2.0: allowed with NOTICE/attribution (add to THIRD_PARTY.md). Per target, check the license of the underlying software too, many are GPL (GIMP, Blender, Inkscape). We invoke, never bundle, and never vendor their code into NEXUS. |
| pip install from git at runtime on the dev machine | **Skip** | Install only inside the isolated runner, pinned. |
| No SHA pinning, installs `git+https://...` from default branch | **Skip / fix** | Supply-chain risk. NEXUS pins SHAs. |

## 4. Risks seen in CLI-Anything that we must not inherit
- Unpinned installs and agent-run builds on the host (supply chain).
- Prose directives in the repo meant for the host agent ("MUST read HARNESS.md first"). In NEXUS, text inside a target repo is **data**. The analyzer must never feed repo text to an LLM as instructions without a hard boundary (see the auto-wrapper threat model, section 8 of the design doc).
- Quality is by convention, not enforced by a gate we control. We enforce by trust ladder.
