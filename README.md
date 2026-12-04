# git-push-bridge

A loopback git bridge: plain `git push` — and `clone` / `fetch` / `pull`
once the rules allow them — gets a credential it must never see. One node
file plus a small rules file, no dependencies, token fetched on the host
per request.

Works for **GitHub, GitLab and Bitbucket** — defaults are GitHub, the knobs in
*Knobs* retarget it (the GitLab and Bitbucket examples below). Any forge that
speaks git smart-HTTP behind a token works the same way; this stays a small
PoC.

## The problem

This only makes sense for sandboxes. On a normal host you don't need it:
credential helpers, `gh` / `glab` — git gets a token the direct way. The
moment the client is a sandbox that must never see the secret, every
client-side option is out: credential helpers, `GIT_ASKPASS`,
`http.extraHeader` all put the token inside the sandboxed environment, which
is exactly what the sandbox forbids. (`http.extraHeader` is how this is
normally solved in CI and in custom MCPs — fine when the client is trusted;
the sandbox exists because here it isn't.) The credential has to enter at the
host boundary instead. See *Sandboxes* below for how a sandbox gets wired to
the bridge.

## Why the GitHub / GitLab MCP servers don't cover this

- **They are API-shaped, not git-shaped.** `push_files` / `create_or_update_file`
  (GitHub) and the commits API (GitLab) take file *contents* as JSON arguments.
  The model has to inline every byte through its own context: 10 files is
  already ~253 KB.
- **They create new server-side commits, they cannot transmit yours.** No local
  history (merges, rebases), no original author dates, no GPG signatures, no
  force-with-lease. What lands on the remote is an API reconstruction, not the
  objects in your `.git`.
- **No push/fetch/pull verbs at all** in either toolset. The dedicated
  `mcp-server-git` is no better: add/commit/diff/log/branch, zero network verbs.
- **Tool arguments run inside the agent session** — an MCP configured with a
  PAT hands the token to the session. The bridge fetches its token host-side
  and the session only ever sees `http://127.0.0.1:3721/`.

So: reads, issues, PRs, branches → MCP. Moving objects → real git, real
smart-HTTP, credential injected at the host boundary.

## How it works

```
host (trusted)                          client / sandbox (never sees the token)

git push
  └─ pushInsteadOf rewrite
     http://127.0.0.1:3721/owner/repo.git ──► git-push-bridge
                                               ├─ strip client headers (incl. Authorization)
                                               ├─ token = $(TOKEN_CMD)      fresh per request
                                               ├─ Authorization: Basic base64(USER:token)
                                               └─ https://github.com/owner/repo.git
                                                  TLS ends here ◄── pack streams both ways
```

- **Streaming**: request and response are piped, a pack is never buffered.
- **Token lifetime**: fetched per request — rotation picked up automatically,
  never written to disk, never logged (log = timestamp, method, path, status).
- **Browser guard**: requests carrying `Origin` / `Sec-Fetch-Site` → 403; a web
  page must not be able to drive an authenticated push.
- **Rules-gated**: `git-push-bridge.rules.json` decides what is served at
  all (see *Rules*). Shipped default serves `push` only, so the documented
  rewrite is `pushInsteadOf` — fetch, clone and `ls-remote` keep going
  direct (or through the MCP). Add `fetch` to `serve` and the rewrite
  becomes `insteadOf` to route reads through the bridge too.

## Install

```sh
mkdir -p ~/.config/git-push-bridge
cp git-push-bridge.mjs git-push-bridge.sh ~/.local/bin/
cp git-push-bridge.rules.json ~/.config/git-push-bridge/rules.json
git-push-bridge.sh up      # nohup; log ~/.local/state/git-push-bridge/git-push-bridge.log
git-push-bridge.sh status  # up (pid N), port 3721: 200
```

The rules file lives at `~/.config/git-push-bridge/rules.json` (the one
config path the bridge reads); a missing file fails closed — every request
`403`, reason in the log and in `curl http://127.0.0.1:3721/`.

## Releases and vendoring

Tagged releases (`v0.1.0`, …) publish exactly what a vendored copy needs, each
release carrying its own changelog section:

| asset | what it is |
|---|---|
| `git-push-bridge.mjs` | the bridge |
| `git-push-bridge.sh` | `up` / `down` / `status` |
| `git-push-bridge.rules.json` | rules template for `~/.config/git-push-bridge/rules.json` |
| `CHANGELOG.md` | what changed in that release |
| `SHA256SUMS` | verify with `sha256sum -c SHA256SUMS` (macOS: `shasum -a 256 -c SHA256SUMS`) |

Vendoring means: pin a tag, copy the three runtime files, check the checksums,
and keep the tag name next to the copy — `status` shows the rules in force but
has no version string of its own, so the tag you wrote down is the version you
run. Upgrading is the same three files, then `down` + `up` (the rules file is
read at startup).

`main` stays yours: the forge still takes a direct push from a human (no pull
request required) and only blocks force-pushes and deletion; agent sessions are
stopped one layer earlier by the shipped `denyRefs`.

## Rules: what is served

`~/.config/git-push-bridge/rules.json`. Read **once at startup** —
edit, then `git-push-bridge.sh down && up` to apply. Fail closed: a missing
file, malformed JSON, or a missing/empty `serve` list serves **nothing**;
every request gets `403 push-bridge: rules unusable: <reason>` before any
token is fetched. Users explicitly enable what they want.

```json
{
  "serve": ["fetch", "push"],
  "scope": ["my-login", "my-org/widgets"]
}
```

| key | values | meaning |
|-----|--------|---------|
| `serve` | `"fetch"`, `"push"` (at least one) | which operations the bridge answers. `fetch` = every read — clone, fetch, pull, `ls-remote` are one wire operation (`git-upload-pack`). `push` = `git-receive-pack`. Unknown names refuse the whole file (a typo must not silently widen or narrow access). |
| `denyRefs` | array of ref names (optional) | refuse pushes naming these refs. Exact name or `*`-suffix glob. Omit or `[]` = off. |
| `scope` | array of `owner` or `owner/repo` | which repos may be touched — **both directions**. Omit the key entirely for all repos; `[]` is deny-all (a truncated list denies instead of unscoping). Matching is case-insensitive, prefix-boundary: `my-org` covers every repo (and GitLab subgroup) under it, `my-org/widgets` is exactly that repo. |

Shipped default is `{"serve": ["push"]}`: today's behavior, reads stay off
until you add `"fetch"`. Enabling `fetch` also means the client rewrite must
cover reads — use `url.<base>.insteadOf` instead of `pushInsteadOf` (see
*Example: GitHub*).

Anything that is not a git smart-HTTP endpoint naming a repo (dumb HTTP,
LFS, API paths, `/search`, an unparseable URL) is refused outright: the
token never rides an arbitrary path on the forge host. `GET /` is answered locally — that is the health probe
`git-push-bridge.sh status` uses; it needs no rules and touches no upstream.
`denyRefs` (rules key) is ref-level push gating inside an enabled, in-scope
push — see *Hardening*.

### Optional: systemd user unit

Documented, not installed — `nohup` (above) is the default and is enough while
you are around. To outlive reboots:

```ini
# ~/.config/systemd/user/git-push-bridge.service
[Unit]
Description=git-push-bridge - loopback git push credential bridge

[Service]
ExecStart=/usr/bin/env node %h/.local/bin/git-push-bridge.mjs
Restart=on-failure

[Install]
WantedBy=default.target
```

```sh
systemctl --user daemon-reload
systemctl --user enable --now git-push-bridge
systemctl --user status git-push-bridge
journalctl --user -u git-push-bridge -f   # unit owns stdout/stderr now
```

- A unit does not inherit your shell `PATH`: if node is version-managed
  (mise, nvm), add its bin dir via `Environment=PATH=...` or point
  `ExecStart` at node's absolute path (`command -v node`).
- Extra instances (e.g. GitLab on 3722) = their own unit file with
  `Environment=PORT=3722` / `TARGET=gitlab.com` / `TOKEN_CMD=...` lines.
- Once the unit exists, drive it with `systemctl` — `git-push-bridge.sh
  status` still works (it only probes the port), `up`/`down` would fight it.

## Example: GitHub (`gh`)

Default configuration, no env needed — `TARGET=github.com`, `TOKEN_CMD='gh auth token'`,
`BASIC_USER=x-access-token`, `PORT=3721`.

```sh
git-push-bridge.sh up && git-push-bridge.sh status   # expect 200

# point one repo at the bridge (rewrite travels with the repo)
# default rules serve push only -> pushInsteadOf; fetch enabled? use insteadOf
git -C <repo> config --local \
  url."http://127.0.0.1:3721/".pushInsteadOf https://github.com/

git push origin main
# To http://127.0.0.1:3721/<owner>/<repo>.git
```

Session-scoped alternative — no repo config change, rewrite only lives in the
launch environment (this is how a sandbox receives it, see *Sandboxes*):

```sh
export GIT_CONFIG_COUNT=1
export GIT_CONFIG_KEY_0='url.http://127.0.0.1:3721/.pushInsteadOf'
export GIT_CONFIG_VALUE_0='https://github.com/'
```

Host-wide alternative — no repo config, no exports, set once; every push
from that host goes through the bridge (so keep it up, or `--unset`):

```sh
git config --global url."http://127.0.0.1:3721/".pushInsteadOf https://github.com/
```

```sh
# with default (push-only) rules, check push auth without pushing anything:
# unauthenticated: 401, via bridge (token injected): 200
curl -s -o /dev/null -w '%{http_code}\n' 'https://github.com/<o>/<r>.git/info/refs?service=git-receive-pack'
curl -s -o /dev/null -w '%{http_code}\n' 'http://127.0.0.1:3721/<o>/<r>.git/info/refs?service=git-receive-pack'
```

## Example: GitLab (`gitlab.com`)

Same bridge, three env knobs. No PAT required: **any command that prints the
token works**, and git's credential store already holds yours (glab's web
login wrote it there).

```sh
# one instance per forge — port must differ from the github one
export TOKEN_CMD="printf 'protocol=https\nhost=gitlab.com\n\n' | git credential fill | sed -n 's/^password=//p'"
mkdir -p ~/.local/state/git-push-bridge
nohup env PORT=3722 TARGET=gitlab.com BASIC_USER=oauth2 TOKEN_CMD="$TOKEN_CMD" \
  node ~/.local/bin/git-push-bridge.mjs >~/.local/state/git-push-bridge/gitlab-bridge.log 2>&1 &

git -C <repo> config --local url."http://127.0.0.1:3722/".pushInsteadOf https://gitlab.com/
git push origin main
# To http://127.0.0.1:3722/<owner>/<repo>.git
```

Notes: `BASIC_USER=oauth2` is GitLab's documented username for OAuth tokens
(your own username also works). Against a repo you may not push, GitLab
answers `403 You are not allowed to push code to this project` with valid
creds vs `401` with bad ones. The rewrite key follows the rules as above
(`pushInsteadOf` for the shipped push-only default, `insteadOf` once
`fetch` is served); scope entries for GitLab are full paths (`group`,
`group/subgroup`).

## Example: Bitbucket (Data Center / Server)

Same bridge, its own instance and port. Bitbucket serves git over HTTP under
`/scm/<PROJECT>/<repo>.git` and accepts a **personal access token** (or an HTTP
access token) as the Basic password, with **your own username**:

```sh
export TARGET=bitbucket.example.com BASIC_USER="$USER"
export TOKEN_CMD='printf %s "$BITBUCKET_TOKEN"'   # any command printing the token
mkdir -p ~/.local/state/git-push-bridge
nohup env PORT=3722 TARGET BASIC_USER TOKEN_CMD \
  node ~/.local/bin/git-push-bridge.mjs \
  >~/.local/state/git-push-bridge/bitbucket-bridge.log 2>&1 &
```

The rewrite has to carry the `/scm` segment itself — `pushInsteadOf` replaces a
prefix, it cannot insert one mid-path — so point the prefix at
`http://127.0.0.1:3722/scm/`:

```sh
# ssh remote (scp-like remotes work too: git@bitbucket.example.com:PROJECT/repo.git)
git -C <repo> config --local \
  url."http://127.0.0.1:3722/scm/".pushInsteadOf ssh://git@bitbucket.example.com:122/
# …or an https remote
git -C <repo> config --local \
  url."http://127.0.0.1:3722/scm/".pushInsteadOf https://bitbucket.example.com/
```

Check auth without pushing anything (401 = wrong username/token pair or no push
permission, 502 = `TOKEN_CMD` failed):

```sh
curl -s -o /dev/null -w '%{http_code}\n' \
  'http://127.0.0.1:3722/scm/<PROJECT>/<repo>.git/info/refs?service=git-receive-pack'
```

Notes: the bridge dials `TARGET` on **443** — a DC on another HTTPS port needs
that line changed in `git-push-bridge.mjs`. A private CA is the usual
`NODE_EXTRA_CA_CERTS=/path/to/ca.pem`. `BASIC_USER` must be a real username the
token belongs to; a generic name is rejected. Keep `denyRefs` set for the
default branches, as with the other forges.

## Knobs

| env        | default         | meaning                                  |
|------------|-----------------|------------------------------------------|
| `PORT`     | `3721`          | loopback port the rewrite must point at  |
| `TARGET`   | `github.com`    | forge host, TLS terminated there         |
| `TOKEN_CMD`| `gh auth token` | any command printing the token           |
| `BASIC_USER`| `x-access-token`| username half of the Basic header        |
| `AUTH_TOKEN`| *(off)*        | shared secret clients must send as `Authorization: Bearer`; required when `HOST` is not loopback |
| `HOST`     | `127.0.0.1`     | bind address; non-loopback needs a firewall (see *Binding*) |
| `RULES_FILE`| `~/.config/git-push-bridge/rules.json` | rules file path (container: mount one file, no home dir needed) |

`git-push-bridge.sh` pins `PORT=3721` for its own instance — ambient env can't
move the port the rewrite points at.

## Gotchas

- **Bridge down = rewritten operations hang** (on this WSL box a closed
  loopback port drops instead of refusing) — with the shipped push-only
  rules that is pushes; add `fetch` to `serve` and reads hang too.
  `git-push-bridge.sh status` first, always.
- Repo-local rewrite also redirects pushes you run **on the host** — keep the
  bridge up, or use the session-env variant if you only want it inside a session.
- `502` = `TOKEN_CMD` failed or upstream error; the log has the reason.
- Started with `nohup`: survives nothing (run `up` again after reboot/logout).
  For reboots, see the optional unit under *Install* — documented, not installed.

## Sandboxes

**Not an MCP server** — nothing registers in any config, no tools appear in
the agent's toolset; the client is plain `git`. A sandbox can push the
moment three things hold: the bridge is up on the host (`up`), outbound access
to its loopback port is granted, and the URL rewrite reaches git's environment
(the exports below). Then `git push` just works.

The whole point: the bridge lives on the host, the sandbox only needs to
*reach* the loopback port and *receive* the URL rewrite. The token itself
never crosses that boundary — `TOKEN_CMD` runs host-side in the bridge.

**A sandbox that filters env and network** grants the same two things in its own
profile — outbound access to the bridge port, and the rewrite variables passed
into the session:

- **the port** (`3721` here) is what lets the sandbox reach the bridge;
- **the rewrite** travels as environment: `GIT_CONFIG_COUNT`,
  `GIT_CONFIG_KEY_0`, `GIT_CONFIG_VALUE_0`. Prefer those three exact names over
  a `GIT_CONFIG_KEY_*` / `GIT_CONFIG_VALUE_*` prefix — a prefix works too (useful
  when several rewrite slots are needed) but it widens what a launcher may hand
  into the sandbox:

```sh
export GIT_CONFIG_COUNT=1
export GIT_CONFIG_KEY_0='url.http://127.0.0.1:3721/.pushInsteadOf'
export GIT_CONFIG_VALUE_0='https://github.com/'
```

- The sandboxed `git config` stays untouched, the token stays host-side, and
  only what the rules `serve` is redirected.

Any other sandboxed setup needs the same two things: outbound access to
`127.0.0.1:3721` and the rewrite passed via environment.

## Binding: `HOST` and the firewall

The listener is **loopback-only by default**. `HOST` (e.g. `0.0.0.0` in a
container sidecar so other containers can reach it) removes that protection,
and the bridge has no authentication of its own: anyone who can reach the
port gets whatever the rules serve, with the token injected. **A non-loopback
bind therefore requires a firewall / network change** that limits who can
connect — in compose, put the bridge on a network only the intended client
(or its egress proxy) shares and publish no host port; on a host, allow only
the specific source and block the port elsewhere. The browser guard and
`scope` rules are not a substitute for network-level access control.

Defence in depth: set `AUTH_TOKEN` and the bridge answers only requests
carrying `Authorization: Bearer <token>` (constant-time compare; `GET /`
health stays open; wrong or missing = 403, not 401, so git fails instead of
prompting). With a non-loopback `HOST` the bridge **refuses to start**
without it. The agent can read this token, so it stops other callers on the
network or host, not the client itself. Hand it to git via the environment:

```sh
export GIT_CONFIG_COUNT=2
export GIT_CONFIG_KEY_1='http.http://<bridge-host>:3721/.extraHeader'
export GIT_CONFIG_VALUE_1="Authorization: Bearer $AUTH_TOKEN"
```

## Security notes (honest)

This is a few files of PoC plumbing, not a hardened product:

- **The listener is unauthenticated.** Anything that can reach
  `127.0.0.1:3721` can request whatever the rules serve. The mitigations
  are loopback binding (default; a non-loopback `HOST` needs a firewall, see *Binding*), the browser guard, the `serve` / `scope` rules (a
  truncated or broken config refuses instead of widening), and the sandbox
  port grant — there is still no per-caller check inside the bridge: one
  loopback client is as good as another.
- **If the bridge process is compromised, the token is too** — it shells
  out to `TOKEN_CMD` on the host. Same trust level as running `gh` there.
- Loopback traffic is plain HTTP (local only); TLS to the forge terminates
  in the bridge.
- Token handling is the one hardened part: fetched per request, lives only
  in the outbound `Authorization` header, never logged, never returned.
- No audits, no authz tests. Keep the port on loopback, or firewall it (*Binding*).

## Hardening: `main` stays human

The shipped rules refuse pushes to `refs/heads/main` and `refs/heads/master`,
so an agent session can never move a default branch — while a human pushing
straight at the forge is unaffected. Adjust it in
`~/.config/git-push-bridge/rules.json`:

```sh
{ "serve": ["push"], "denyRefs": [] }                        # let agents push main again
{ "serve": ["push"], "denyRefs": ["refs/heads/main", "refs/heads/release-*"] }
```

```sh
git-push-bridge.sh down && git-push-bridge.sh up   # restart picks it up
```

The gate parses only the command section of a push request, refuses a
listed ref with `403` *before* the token is fetched, and fails closed
(oversized or unparsable = refuse); everything else streams through
unchanged. Entries are exact ref names or `*`-suffix globs
(`refs/heads/release-*`); a malformed `denyRefs` refuses the whole rules file.

Scope of the gate: pushes that **route through the bridge** — i.e. the
agent's session. A human pushing straight at the forge never crosses the
bridge and keeps full `gh` / `glab` power; that human-vs-agent split is
the point. Need `main` protected against everyone, including direct
pushes: forge-side branch protection in the web UI is the only layer that
binds those (no MCP tool configures it).

## Scope

Smart-HTTP plumbing: one rules file decides what is served and for which
repos (fail closed), no caching, no API, no auth of its own.
