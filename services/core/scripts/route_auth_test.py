#!/usr/bin/env python3
"""Every HTTP route is either behind auth, or in the list below of routes allowed to be public, with a reason.

Why this exists (main's decision, 2026-12-10): no public API endpoint is published until the surface behind it is
authenticated. The core has no router-wide auth layer - each handler authenticates itself - so nothing about the
shape of the router says whether a route is open. Reading it has to be done in the code, and then it has to stay
true when someone adds a route.

So this check reads the router, finds the handler behind every route, and asks whether the handler's body calls one
of the auth entry points. A handler that does not is public. Public is allowed only when it is written below with a
reason that a reviewer can check against the handler. The list is not documentation: an entry that stops matching
the code fails this check, in both directions -
  * a public route with no entry fails, so a new open route cannot ship unnoticed;
  * an entry whose route is now authed, or whose route no longer exists, fails, so the list cannot rot.
"""
import pathlib, re, sys

HERE = pathlib.Path(__file__).resolve().parent
SRC = HERE.parent / "src"
ROUTER_FILES = [SRC / "main.rs", SRC / "containers.rs"]

# A handler that calls one of these is behind auth. They are the only ways in: `require_admin` (admin token and
# scope), `bearer_org` / `bearer_key` (account keys), `auth::agent` / `any_caller` (agent signature), `is_root`
# (the local root token, dev only).
AUTH_CALLS = [
    "require_admin(", "bearer_org(", "bearer_key(", "auth::agent(", "any_caller(", "is_root(",
]

# Routes allowed to answer without a credential. The key is "METHOD /path" exactly as the router writes it.
# Every entry needs a reason, and the reason has to be something the handler actually does.
PUBLIC_ALLOWED = {
    "GET /.well-known/agent-card.json":
        "A2A well-known: a peer has to be able to read and verify the card before it has any credential. The "
        "document is signed by the receipt key and carries its public JWK.",
    "GET /v1/health":
        "Liveness. Returns a constant; reads no tenant data.",
    "GET /v1/nexus/key":
        "The receipt signing key, public half. A verifier needs it before it can hold a credential, and it is "
        "already published in docs/agent-card.json.",
    "GET /v1/nexus/keys":
        "The receipt key set with its attestations, for the same reason: rotation has to be verifiable by a party "
        "that is not signed in.",
    "POST /v1/auth/signup":
        "The first credential cannot require a credential. Creates one org and one user, rate-limited.",
    "POST /v1/auth/login":
        "Same: this is where a credential comes from. Rate-limited.",
    "GET /v1/agents/{agent_id}":
        "Public discovery profile (handle, name, status, public keys, endpoints, trust). It is what an unauthenticated "
        "peer reads before deciding to contract. NOTE: it also returns org_id, which is a tenant identifier; that is "
        "reported to the owner rather than fixed here.",
    "GET /v1/agents/{agent_id}/reputation":
        "Public reputation, the evidence behind the discovery profile. Aggregates only; no task bodies.",
    "GET /v1/agents/{agent_id}/capabilities":
        "Public capability listing, so a peer can see what an agent offers before it contracts. The POST on the same "
        "path is authed (it publishes).",
    "POST /v1/payments/webhooks/simulated":
        "Provider webhook, authenticated by the provider's signature rather than a bearer token. The simulated "
        "provider's verify_webhook is called on every request and the sandbox rejects all of them, so this route "
        "answers 401 to everything today.",
    "GET /v1/payments/status":
        "The settlement configuration: provider name, whether real payments are locked, the caps and the fee. No "
        "credential, no tenant data, and no code path here can change the lock. Public today; if it should not be, "
        "putting it behind auth is a one-line change plus the callers in the sim suite.",
    "POST /v1/webhooks/github":
        "GitHub webhook, authenticated by X-Hub-Signature-256 HMAC over the body against "
        "NEXUS_GITHUB_WEBHOOK_SECRET; answers 503 when the secret is unset, and 401 when the signature does not match.",
}


def handler_body(mod: str, fn: str):
    path = SRC / f"{mod}.rs"
    if not path.exists():
        return None, f"{mod}.rs does not exist"
    text = path.read_text()
    m = re.search(rf"\n(?:pub )?(?:async )?fn {re.escape(fn)}\s*[<(]", text)
    if not m:
        return None, f"fn {fn} is not in {mod}.rs"
    i = text.find("{", m.end())
    if i < 0:
        return None, f"fn {fn} in {mod}.rs has no body"
    depth = 0
    for j in range(i, len(text)):
        if text[j] == "{":
            depth += 1
        elif text[j] == "}":
            depth -= 1
            if depth == 0:
                return text[i:j + 1], None
    return None, f"fn {fn} in {mod}.rs has unbalanced braces"


def routes():
    """(METHOD, path, handler) for every route in every router file."""
    out, errors = [], []
    for f in ROUTER_FILES:
        text = f.read_text()
        # module aliases: `mod x;`, `use crate::m as a;`, `use m as a;`
        alias = {m: m for m in re.findall(r"^mod ([a-z_0-9]+);", text, re.M)}
        alias.update({a: m for m, a in re.findall(r"use (?:crate::)?([a-z_0-9]+) as ([a-z_0-9]+);", text)})
        for m in re.finditer(r'\.route\(\s*"([^"]+)"\s*,', text):
            path = m.group(1)
            rest = text[m.end():]
            nxt = rest.find(".route(")
            expr = rest[:nxt] if nxt >= 0 else rest[:600]
            found = re.findall(r"\b(get|post|put|patch|delete|options)\(\s*([a-z_0-9:]+)\s*\)", expr)
            if not found:
                errors.append(f'{f.name}: route "{path}" has no method/handler this check can read')
                continue
            for method, handler in found:
                if "::" in handler:
                    a, fn = handler.split("::", 1)
                    mod = alias.get(a, a)
                else:
                    mod, fn = f.stem, handler
                out.append((method.upper(), path, f"{mod}::{fn}"))
    return out, errors


def main():
    rs, errors = routes()
    if not rs:
        print("FAIL no routes found: this check cannot prove anything about a router it cannot read")
        for e in errors:
            print("FAIL " + e)
        print("RESULT 0/1 passed, 1 failed")
        return 1

    problems = list(errors)
    public = []
    for method, path, handler in rs:
        mod, fn = handler.split("::", 1)
        body, err = handler_body(mod, fn)
        if err:
            problems.append(f"{method} {path} -> {handler}: {err}")
            continue
        if any(call in body for call in AUTH_CALLS):
            continue
        public.append((f"{method} {path}", handler))

    seen = set()
    for key, handler in public:
        seen.add(key)
        if key not in PUBLIC_ALLOWED:
            problems.append(
                f'{key} is public ({handler} calls none of {", ".join(c.rstrip("(") for c in AUTH_CALLS)}) and is '
                f'not in PUBLIC_ALLOWED - write its reason there or put it behind auth'
            )
    for key in sorted(PUBLIC_ALLOWED):
        if key not in seen:
            problems.append(
                f'PUBLIC_ALLOWED lists "{key}" but no route matches it as a public route: the route is authed now, '
                f'or it is gone. Remove the entry or restore the route'
            )

    print(f"{len(rs)} routes in {', '.join(f.name for f in ROUTER_FILES)}; {len(rs) - len(public)} behind auth, "
          f"{len(public)} public")
    for key, handler in sorted(public):
        print(f"  public  {key:58} {handler}")
    if problems:
        for p in problems:
            print("FAIL " + p)
        print(f"RESULT 0/1 passed, 1 failed")
        return 1
    print(f"PASS every public route has a written reason in PUBLIC_ALLOWED, and every entry there matches a public route")
    print("RESULT 1/1 passed, 0 failed")
    return 0


if __name__ == "__main__":
    sys.exit(main())
