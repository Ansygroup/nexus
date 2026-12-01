"""Shared helpers for the NEXUS e2e fixtures. Offline, stdlib only. Nothing here runs fixture code except where a
test says so explicitly (and then only the tiny benign fixtures, never unsafe-project)."""
import hashlib, json, os, pathlib, re, shutil, subprocess, tempfile

HERE = pathlib.Path(__file__).resolve().parent
FIXTURES = HERE / "fixtures"
LOCK = HERE / "fixtures.lock.json"
REPO_ROOT = HERE.parent.parent
NAMES = ["node-cli", "python-cli", "rust-cli", "openapi-service", "mcp-server", "container-service", "unsafe-project"]
OWNER = "nexus-fixtures"
GIT_ENV = {"GIT_AUTHOR_NAME": "fixture", "GIT_AUTHOR_EMAIL": "fixture@invalid", "GIT_COMMITTER_NAME": "fixture",
           "GIT_COMMITTER_EMAIL": "fixture@invalid", "GIT_AUTHOR_DATE": "2026-01-01T00:00:00+00:00",
           "GIT_COMMITTER_DATE": "2026-01-01T00:00:00+00:00", "GIT_CONFIG_GLOBAL": "/dev/null", "GIT_CONFIG_SYSTEM": "/dev/null"}

def real_rel(rel):
    return "/".join(".github" if p == "_dot_github" else ".env" if p == "_dot_env" else p for p in rel.split("/"))

def materialize(name, dest):
    """Copy fixtures/<name> to dest, mapping the _dot_ placeholders (so the parent repo's .gitignore cannot hide them)."""
    src = FIXTURES / name
    for f in sorted(p for p in src.rglob("*") if p.is_file()):
        out = pathlib.Path(dest) / real_rel(f.relative_to(src).as_posix())
        out.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(f, out)
        os.chmod(out, 0o755 if f.name in ("wc.js",) else 0o644)

def git(cwd, *args):
    env = {**os.environ, **GIT_ENV}
    return subprocess.run(["git", *args], cwd=cwd, env=env, check=True, capture_output=True, text=True).stdout.strip()

def build_repo(name, dest):
    """Deterministic one-commit git repo for a fixture. Same content -> same SHA on any machine."""
    materialize(name, dest)
    git(dest, "init", "-q", "-b", "main")
    git(dest, "add", "-f", "-A")
    git(dest, "commit", "-q", "-m", f"fixture {name}")
    return git(dest, "rev-parse", "HEAD"), git(dest, "rev-parse", "HEAD^{tree}")

def compute_all():
    out = {}
    with tempfile.TemporaryDirectory() as td:
        for n in NAMES:
            d = pathlib.Path(td) / n
            d.mkdir()
            sha, tree = build_repo(n, d)
            out[n] = {"commit_sha": sha, "tree_sha": tree}
    return out

def load_lock():
    return json.loads(LOCK.read_text())

def analyzer_fixture_dir(name, dest, tree_override=None, extra_raw=None):
    """Write an offline GitHub-API mapping for services/analyzer (FIXTURE_DIR mode) from a fixture repo.
    Returns (full_name, commit_sha). tree_override: extra tree entries (path,type) with no raw content, for hostile-tree tests."""
    dest = pathlib.Path(dest); dest.mkdir(parents=True, exist_ok=True)
    work = pathlib.Path(tempfile.mkdtemp())
    try:
        sha, tree_sha = build_repo(name, work)
        full = f"{OWNER}/{name}"
        def key(url): return re.sub(r"[^A-Za-z0-9._-]+", "_", url)
        api, raw = "https://api.github.com", "https://raw.githubusercontent.com"
        def put(url, text): (dest / key(url)).write_text(text)
        put(f"{api}/repos/{full}", json.dumps({"id": 1, "full_name": full, "html_url": f"https://github.com/{full}", "private": False,
            "archived": False, "default_branch": "main", "pushed_at": "2026-01-01T00:00:00Z", "stargazers_count": 0,
            "license": {"spdx_id": {"unsafe-project": "GPL-3.0"}.get(name, "MIT")}}))
        put(f"{api}/repos/{full}/commits/main", json.dumps({"sha": sha, "commit": {"tree": {"sha": tree_sha}}}))
        entries = []
        for line in git(work, "ls-tree", "-r", "-l", "HEAD").splitlines():
            meta, path = line.split("\t", 1); mode, typ, oid, size = meta.split()
            entries.append({"path": path, "type": typ, "sha": oid, "size": int(size) if size != "-" else 0})
            put(f"{raw}/{full}/{sha}/{path}", (work / path).read_text(errors="replace"))
        for p, t in (tree_override or []):
            entries.append({"path": p, "type": t, "sha": "0" * 40, "size": 1})
        put(f"{api}/repos/{full}/git/trees/{tree_sha}?recursive=1", json.dumps({"sha": tree_sha, "tree": entries, "truncated": False}))
        return full, sha
    finally:
        shutil.rmtree(work, ignore_errors=True)
