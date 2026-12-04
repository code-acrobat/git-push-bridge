# AGENTS.md

Guidance for agents working on / installing this repository. User-facing
documentation is [README.md](./README.md) (motivation, GitLab example,
knobs, sandbox wiring); this file is the agent runbook. Both stand alone —
link across instead of copying text.

## Repo map

| path | what it is |
|------|------------|
| `git-push-bridge.mjs` | the bridge: node, zero dependencies, stdlib only |
| `git-push-bridge.rules.json` | what is served, for which repos — template; installs to `~/.config/git-push-bridge/rules.json`, read once at startup, fail closed |
| `git-push-bridge.sh` | `up` / `down` / `status`; `up` runs `~/.local/bin/git-push-bridge.mjs` |
| `CHANGELOG.md` | release notes source; the release workflow publishes the section matching the pushed tag |
| `README.md` | user-facing docs (Rules, GitLab, systemd, sandboxes live there) |

## Install — run this for "install the github bridge"

```sh
# 1. prereqs: node; gh logged in on the host (default TOKEN_CMD)
gh auth status

# 2. install + start + check (rules go to ~/.config, binaries to ~/.local/bin)
mkdir -p ~/.config/git-push-bridge
cp git-push-bridge.mjs git-push-bridge.sh ~/.local/bin/
cp git-push-bridge.rules.json ~/.config/git-push-bridge/rules.json
git-push-bridge.sh up
git-push-bridge.sh status        # expect: up (pid N), port 3721: 200

# 3. wire the session (shipped rules serve push only -> pushInsteadOf;
#    add "fetch" to serve? switch the key below to insteadOf, README "Rules")
export GIT_CONFIG_COUNT=1
export GIT_CONFIG_KEY_0='url.http://127.0.0.1:3721/.pushInsteadOf'
export GIT_CONFIG_VALUE_0='https://github.com/'
# (host-wide or repo-local variants: README "Example: GitHub")

# 4. verify auth without pushing anything
curl -s -o /dev/null -w '%{http_code}\n' \
  'http://127.0.0.1:3721/<owner>/<repo>.git/info/refs?service=git-receive-pack'
# expect 200 via the bridge (the direct https://github.com URL answers 401)
# 403 "rules unusable" / "serve: ..." / "scope: ..." = read curl http://127.0.0.1:3721/
# for the reason; health probe always answers 200 locally

# Nothing to register anywhere: this is not an MCP server, no config entry,
# no tools — the client stays plain git pointed at loopback by the rewrite.
```

- Target is a sandbox: two extra steps, described in README *Sandboxes* —
  grant outbound access to the bridge port, and pass the three `GIT_CONFIG_*`
  variables into the session through the sandbox's env allowlist. Never pass
  the token itself.
- GitLab or a second forge: separate instance on another port, see README
  *Example: GitLab*.
- Something wrong: `status` first (WSL drops closed loopback ports, so git
  *hangs* rather than failing); `502` = `TOKEN_CMD` failed → `gh auth status`.

## Invariants (do not regress)

- Both directions stream (`req.pipe` / `ures.pipe`) — a pack is never buffered.
- Token comes from `TOKEN_CMD` per request: never persisted, never logged,
  never handed to the client; the client's `Authorization` is stripped first.
- Browser guard (`Origin` / `Sec-Fetch-Site` → 403) stays.
- Rules fail closed and load **once at startup** (edit → `down` + `up`):
  missing file / malformed JSON / missing-or-empty `serve` / unknown op name
  = every request 403 with the reason, before any token lookup. `scope`
  absent = all repos; present (even `[]`) = active, `[]` = deny-all. Scope
  gates fetch **and** push (user decision 2026-12-03).
- The rewrite follows the rules: shipped `serve: ["push"]` documents
  `pushInsteadOf`; serving `fetch` documents `insteadOf` — never flip one
  without the other (README *Rules* owns the pairing).
- Only git smart-HTTP endpoints naming a repo are proxied (`parseSmart` →
  null = 403): dumb HTTP, LFS, API paths, an unparseable URL (`//` must
  refuse, not crash the process) and a missing repo segment are refused,
  the token never rides an arbitrary path. `GET /` is answered locally as the health probe (no upstream).
- Rules `denyRefs` gates only POST `.../git-receive-pack`, decides from the
  command section **before** any token lookup or upstream contact, and fails
  closed (oversized / unparsable = refuse). Shipped on: the template refuses
  `refs/heads/main` and `refs/heads/master`; it applies on top of an enabled,
  in-scope push.
- `pid()` in the control script stays anchored on argv[1] (unanchored
  matches shells running `node --check`).
- `HOST` defaults to `127.0.0.1`. A non-loopback bind exposes an
  unauthenticated listener: any change or doc that sets one must also state
  the required firewall / network restriction (README *Binding*).
  A non-loopback `HOST` without `AUTH_TOKEN` must refuse to start; the
  Bearer check answers 403 (never 401: git would prompt) and never logs the token.
- No dependencies; one rules JSON at `~/.config/git-push-bridge/rules.json`
  is the only config — env knobs are for `PORT` / `TARGET` / `TOKEN_CMD` /
  `BASIC_USER` / `RULES_FILE` / `HOST` / `AUTH_TOKEN` only.

## Verify before committing

```sh
node --check git-push-bridge.mjs
node git-push-bridge.mjs --selftest
bash -n git-push-bridge.sh
```

## House rules

- No new dependencies, no speculative structure — the `.mjs` plus its
  rules JSON doing the minimum is the point.
- Keep personal and machine-specific paths out of the repo; grep the diff
  before committing.
- Push only on explicit request.
- README owns user-facing facts, this file owns agent workflow — update
  the one that owns a changed fact and cross-reference the other.
