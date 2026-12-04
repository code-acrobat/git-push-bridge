#!/usr/bin/env node
// git smart-HTTP -> loopback bridge. The client only ever sees
// http://127.0.0.1:<PORT>/ (url.*.pushInsteadOf / insteadOf); the token is
// fetched on the host per request and injected here, so it never reaches the
// client. What is answered at all comes from $RULES_FILE (default ~/.config/git-push-bridge/rules.json):
// `serve` picks operations, `scope` picks repos, and the file is fail closed -
// no usable rules = every request 403 before any token lookup (README "Rules").
// Defaults = GitHub via `gh`; GitLab: TARGET=gitlab.com BASIC_USER=oauth2; Bitbucket DC: see README
// and a TOKEN_CMD that prints the token (see README.md).
// rules `denyRefs` (e.g. ["refs/heads/main"]) refuses pushes naming those refs
// with 403 before any token lookup or upstream contact (agents route through
// here, humans don't — see README "Hardening").
// ponytail: plain nohup start; promote to a systemd user unit if it must survive reboots.
import http from "node:http"
import https from "node:https"
import { execSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { homedir } from "node:os"
import { createHash, timingSafeEqual } from "node:crypto"

const PORT = Number(process.env.PORT || 3721)
const HOST = process.env.HOST || "127.0.0.1" // anything else exposes an unauthenticated listener: firewall it (README "Binding")
const TARGET = process.env.TARGET || "github.com"
const AUTH_TOKEN = process.env.AUTH_TOKEN || "" // shared secret the client must present as a Bearer; empty = no client auth
const TOKEN_CMD = process.env.TOKEN_CMD || "gh auth token"
const BASIC_USER = process.env.BASIC_USER || "x-access-token"
const MAX_CMDS = 1 << 20 // command sections are tiny; 1 MB of one is an attack, not a push
const HOP = new Set([
  "connection",
  "keep-alive",
  "transfer-encoding",
  "upgrade",
  "proxy-authorization",
  "proxy-connection",
])

// Non-loopback bind without client auth = open credential relay: refuse to start.
function bindError(host, authToken) {
  return authToken || /^(127(\.\d{1,3}){3}|::1|localhost)$/.test(host)
    ? null
    : `HOST=${host} is not loopback: set AUTH_TOKEN (README "Binding")`
}

// Constant-time Bearer check (digests, so length never leaks). No token configured = open.
function bearerOk(header, authToken) {
  if (!authToken) return true
  const m = /^Bearer (.+)$/.exec(header || "")
  if (!m) return false
  const h = (s) => createHash("sha256").update(s).digest()
  return timingSafeEqual(h(m[1]), h(authToken))
}

const token = () => execSync(TOKEN_CMD, { encoding: "utf8" }).trim()

// exact ref names or `*`-suffix globs; empty list = never matches
function makeDenier(pats) {
  return (ref) => pats.some((p) => (p.endsWith("*") ? ref.startsWith(p.slice(0, -1)) : ref === p))
}

// Rules file: which operations are served, for which repos. Read once at
// start (edit the file, then down + up). Anything unusable = every request
// 403 with the reason, before any token lookup - users explicitly enable
// what they want, nothing is served by interpretation.
function parseRules(cfg) {
  if (!cfg || typeof cfg !== "object" || Array.isArray(cfg)) throw new Error("not a JSON object")
  if (!Array.isArray(cfg.serve) || !cfg.serve.length)
    throw new Error('missing or empty "serve" (need "fetch" or "push")')
  for (const s of cfg.serve)
    if (s !== "fetch" && s !== "push")
      throw new Error(`unknown serve entry ${JSON.stringify(s)} (need "fetch" or "push")`)
  const serve = new Set(cfg.serve)
  let scope = () => true
  let desc = "scope all repos"
  if (cfg.scope !== undefined) {
    if (!Array.isArray(cfg.scope))
      throw new Error('"scope" must be an array of "owner" or "owner/repo" strings')
    for (const e of cfg.scope)
      if (typeof e !== "string" || !e.trim())
        throw new Error(`bad scope entry ${JSON.stringify(e)} (need "owner" or "owner/repo")`)
    const entries = cfg.scope.map((e) => e.trim().toLowerCase())
    // present even empty = active; an empty list matches nothing (deny-all)
    scope = (repo) => {
      const p = repo.toLowerCase()
      return entries.some((e) => p === e || p.startsWith(e + "/"))
    }
    desc = `scope ${entries.join(",") || "deny-all"}`
  }
  let deny = null
  if (cfg.denyRefs !== undefined) {
    if (!Array.isArray(cfg.denyRefs))
      throw new Error('"denyRefs" must be an array of ref names (exact or "refs/heads/x*")')
    for (const e of cfg.denyRefs)
      if (typeof e !== "string" || !e.trim())
        throw new Error(`bad denyRefs entry ${JSON.stringify(e)} (need a ref name)`)
    if (cfg.denyRefs.length) {
      deny = makeDenier(cfg.denyRefs.map((e) => e.trim()))
      desc += `, denyRefs ${cfg.denyRefs.join(",")}`
    }
  }
  return { serve, scope, deny, desc }
}

// Canonical path+query, or null when the URL does not parse. parseSmart and
// the upstream request must see this same string.
function normalize(url) {
  try {
    const u = new URL(url, "http://x")
    return u.pathname + u.search
  } catch {
    return null
  }
}

// GitLab answers `/o/r/info/refs` with a 301 to `/o/r.git/info/refs`; git then
// follows it straight to the forge, past the bridge and without the token.
// Forward the `.git` form so the redirect never happens.
function withGitSuffix(url) {
  return url.replace(/^([^?]*?)(\.git)?(\/(?:info\/refs|git-upload-pack|git-receive-pack))(?=\?|$)/, "$1.git$3")
}

// A git smart-HTTP request: {op, repo} for a fetch/push endpoint naming a
// repo, null otherwise (dumb HTTP, LFS, API paths, no repo segment, or a
// URL the parser rejects - e.g. `//`, which would otherwise throw and kill
// the process). Null is refused, never forwarded - the token must not ride
// arbitrary paths on the forge host.
function parseSmart(url) {
  let u
  try {
    u = new URL(url, "http://x")
  } catch {
    return null
  }
  const p = u.pathname
  let op = null
  if (p.endsWith("/info/refs")) {
    const svc = u.searchParams.get("service")
    op = svc === "git-upload-pack" ? "fetch" : svc === "git-receive-pack" ? "push" : null
  } else if (p.endsWith("/git-upload-pack")) op = "fetch"
  else if (p.endsWith("/git-receive-pack")) op = "push"
  if (!op) return null
  // /owner/repo.git/info/refs... -> owner/repo (nested GitLab paths keep
  // their full depth; .git is optional). Strip the service suffix off the
  // raw pathname first: after a leading-slash strip `/info/refs` would no
  // longer match and would be mistaken for a repo named `info/refs`.
  let repo = p
  for (const s of ["/info/refs", "/git-upload-pack", "/git-receive-pack"])
    if (repo.endsWith(s)) repo = repo.slice(0, -s.length)
  repo = repo.replace(/^\/+/, "").replace(/\.git$/, "").toLowerCase()
  return repo && !repo.includes("%") ? { op, repo } : null
}

const RULES_FILE = process.env.RULES_FILE || join(homedir(), ".config", "git-push-bridge", "rules.json")
let serve = new Set()
let scopeAllow = () => false
let denyRef = null // set when the rules list denyRefs
let rulesDesc = ""
let rulesError = null
try {
  const r = parseRules(JSON.parse(readFileSync(RULES_FILE, "utf8")))
  serve = r.serve
  scopeAllow = r.scope
  denyRef = r.deny
  rulesDesc = `serve ${[...serve].join("+")}, ${r.desc}`
} catch (e) {
  rulesError = e.code === "ENOENT" ? `missing ${RULES_FILE}` : e.message
  rulesDesc = `serve NONE: ${rulesError}`
}

// Push command section: pkt-lines up to the flush-pkt. Returns the ref names,
// null while more bytes are needed, false if malformed (caller fails closed).
// v0 form `<old> SP <new> SP <refname>` — real git terminates the refname
// with NUL + capability list (`refs/heads/main\x00report-status`), cut at the
// NUL before matching or denyRefs exact matches silently miss (fail-open).
// `refname=` also parsed.
function parseCommands(buf) {
  const refs = []
  let i = 0
  while (i + 4 <= buf.length) {
    const head = buf.toString("ascii", i, i + 4)
    if (!/^[0-9a-f]{4}$/i.test(head)) return false
    const len = parseInt(head, 16)
    if (len === 0) return refs // flush-pkt: end of the command section
    if (len === 1) { i += 4; continue } // delimiter-pkt
    if (len < 4) return false
    const end = i + len
    if (end > buf.length) return null // incomplete pkt-line, wait for more
    // git puts the capability list after a NUL on the same line: keep the command only.
    const line = buf.toString("utf8", i + 4, end).split("\0")[0].replace(/\n$/, "")
    if (line.startsWith("refname=")) refs.push(line.slice(8).trim())
    else {
      const f = line.split(" ")
      if (f.length >= 3 && f[2].startsWith("refs/")) refs.push(f[2])
    }
    i = end
  }
  return null
}

function refuse(req, res, why) {
  console.log(`${new Date().toISOString()} DENIED ${req.url} (${why})`)
  if (!res.headersSent) res.writeHead(403, { "content-type": "text/plain" })
  res.end(`push-bridge: ${why}\n`)
  req.resume() // drain whatever else the client keeps sending
}

// Read only the command section, decide, then either refuse (nothing leaves
// this process) or hand the buffered prefix + the rest of the stream to forward().
function gate(req, res, next) {
  let buf = Buffer.alloc(0)
  let settled = false
  const settle = () => {
    settled = true
    req.removeListener("data", onData)
    req.removeListener("end", onEnd)
  }
  const reject = (why) => {
    settle()
    refuse(req, res, why)
  }
  const onData = (chunk) => {
    if (settled) return
    buf = Buffer.concat([buf, chunk])
    if (buf.length > MAX_CMDS) return reject(`command section over ${MAX_CMDS} bytes`)
    const refs = parseCommands(buf)
    if (refs === null) return // need more bytes
    settle()
    if (refs === false) return reject("unparseable command section")
    const hit = refs.find(denyRef)
    if (hit) return reject(`denyRefs matched ${hit}`)
    next(buf)
  }
  const onEnd = () => {
    if (!settled) reject("no command section")
  }
  req.on("data", onData)
  req.on("end", onEnd)
}

function forward(req, res, prefix) {
  const headers = {}
  for (const [k, v] of Object.entries(req.headers)) {
    const key = k.toLowerCase()
    if (key === "host" || key === "authorization" || HOP.has(key)) continue
    headers[k] = v
  }
  try {
    headers.authorization = `Basic ${Buffer.from(`${BASIC_USER}:${token()}`).toString("base64")}`
  } catch (e) {
    res.writeHead(502, { "content-type": "text/plain" })
    res.end(`token lookup failed: ${e.message}`)
    return
  }
  headers["user-agent"] = "push-bridge"

  const up = https.request(
    { hostname: TARGET, port: 443, path: req.url, method: req.method, headers },
    (ures) => {
      const rh = {}
      for (const [k, v] of Object.entries(ures.headers)) {
        if (!HOP.has(k.toLowerCase())) rh[k] = v
      }
      console.log(`${new Date().toISOString()} ${req.method} ${req.url} -> ${ures.statusCode}`)
      res.writeHead(ures.statusCode ?? 502, rh)
      ures.pipe(res) // pack data; never buffer
    },
  )
  up.on("error", (e) => {
    if (!res.headersSent) res.writeHead(502, { "content-type": "text/plain" })
    res.end(String(e))
  })
  if (prefix && prefix.length) up.write(prefix) // command section already read by gate()
  req.pipe(up) // streams the pack; never buffer
  if (req.readableEnded) up.end() // tiny body fully read before pipe attached
}

if (process.argv.includes("--selftest")) {
  const pkt = (s) => Buffer.from((s.length + 4).toString(16).padStart(4, "0") + s)
  const flush = Buffer.from("0000")
  const oid1 = "0".repeat(40)
  const oid2 = "1".repeat(40)
  const eq = (got, want, msg) => {
    if (JSON.stringify(got) !== JSON.stringify(want)) {
      console.error(`FAIL ${msg}: got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`)
      process.exit(1)
    }
  }
  eq(parseCommands(Buffer.concat([pkt(`${oid1} ${oid2} refs/heads/main\n`), flush])),
    ["refs/heads/main"], "v0 create")
  // real git wire form: refname terminated by NUL (+ capability list), no \n
  eq(parseCommands(Buffer.concat([
      pkt(`${oid1} ${oid2} refs/heads/main\0`),
      flush])),
    ["refs/heads/main"], "v0 NUL-terminated refname (real git)")
  eq(parseCommands(Buffer.concat([
      pkt(`${oid1} ${oid2} refs/heads/main\0report-status side-band-64k\n`),
      flush])),
    ["refs/heads/main"], "v0 NUL + capability list stripped")
  eq(parseCommands(pkt(`${oid1} ${oid2} refs/heads/main report-status-v2\n`)), null,
    "incomplete until flush")
  eq(parseCommands(Buffer.concat([
      pkt(`${oid1} ${oid2} refs/heads/a\n`),
      pkt(`${oid1} ${oid2} refs/heads/main\n`),
      flush])),
    ["refs/heads/a", "refs/heads/main"], "two updates")
  eq(parseCommands(Buffer.concat([pkt("refname=refs/heads/main\n"), flush])),
    ["refs/heads/main"], "refname= form")
  eq(parseCommands(Buffer.concat([pkt("refname=refs/heads/main\u0000 report-status\n"), flush])),
    ["refs/heads/main"], "refname= with a capability list")
  eq(parseCommands(Buffer.from("zzzz")), false, "malformed header")
  eq(parseCommands(pkt("garbage\n")), null, "non-pkt garbage without flush")
  const d = makeDenier(["refs/heads/main", "refs/heads/release-*"])
  eq([d("refs/heads/main"), d("refs/heads/main2"), d("refs/heads/release-1"), d("refs/heads/feature")],
    [true, false, true, false], "denier exact + glob")
  eq(makeDenier([])("refs/heads/main"), false, "empty list = off")
  // rules: fail closed on anything unusable
  const rr = (cfg) => { try { return parseRules(cfg) } catch (e) { return e } }
  eq(rr(null) instanceof Error, true, "null rules fail closed")
  eq(rr({}) instanceof Error, true, "missing serve fails closed")
  eq(rr({ serve: [] }) instanceof Error, true, "empty serve fails closed")
  eq(rr({ serve: "push" }) instanceof Error, true, "non-array serve fails closed")
  eq(rr({ serve: ["clone"] }) instanceof Error, true, "unknown op fails closed")
  eq(rr({ serve: ["push"], scope: "acme" }) instanceof Error, true, "non-array scope fails closed")
  eq(rr({ serve: ["push"], scope: [42] }) instanceof Error, true, "non-string scope entry fails closed")
  const ok = parseRules({ serve: ["fetch", "push"] })
  eq([...ok.serve].sort(), ["fetch", "push"], "both ops served")
  eq(ok.scope("acme/lib"), true, "no scope key = all repos")
  const scoped = parseRules({ serve: ["push"], scope: ["Acme", "acme/widgets"] })
  eq([scoped.scope("acme/lib"), scoped.scope("acme/widgets"), scoped.scope("ACME/WIDGETS"),
      scoped.scope("evil/lib"), scoped.scope("acme2/lib")],
    [true, true, true, false, false], "scope owner + repo, case-insensitive, no prefix bleed")
  const nested = parseRules({ serve: ["fetch"], scope: ["group/sub"] })
  eq([nested.scope("group/sub/repo"), nested.scope("group/other")], [true, false], "nested group scope")
  const none = parseRules({ serve: ["push"], scope: [] })
  eq(none.scope("acme/lib"), false, "empty scope = deny-all")
  eq(rr({ serve: ["push"], denyRefs: "refs/heads/main" }) instanceof Error, true, "non-array denyRefs fails closed")
  eq(rr({ serve: ["push"], denyRefs: [""] }) instanceof Error, true, "blank denyRefs entry fails closed")
  eq(parseRules({ serve: ["push"] }).deny, null, "no denyRefs = gate off")
  eq(parseRules({ serve: ["push"], denyRefs: [] }).deny, null, "empty denyRefs = gate off")
  eq(parseRules({ serve: ["push"], denyRefs: ["refs/heads/main"] }).deny("refs/heads/main"), true, "denyRefs from rules")
  // classification: only git smart-HTTP endpoints naming a repo are served
  eq(parseSmart("/o/r.git/info/refs?service=git-upload-pack"), { op: "fetch", repo: "o/r" }, "fetch advertisement")
  eq(parseSmart("/o/r.git/info/refs?service=git-receive-pack"), { op: "push", repo: "o/r" }, "push advertisement")
  eq(parseSmart("/o/r.git/git-upload-pack"), { op: "fetch", repo: "o/r" }, "fetch pack POST")
  eq(parseSmart("/o/r.git/git-receive-pack"), { op: "push", repo: "o/r" }, "push pack POST")
  eq(parseSmart("/o/r.git/info/refs"), null, "dumb info/refs refused")
  eq(parseSmart("/o/r.git/HEAD"), null, "dumb HEAD refused")
  eq(parseSmart("/o/r.git/info/lfs/objects/batch"), null, "LFS refused")
  eq(parseSmart("/search?q=x"), null, "arbitrary path refused")
  eq(parseSmart("/"), null, "root is not an endpoint (health answers it first)")
  eq(parseSmart("//"), null, "invalid URL refused, not a crash")
  eq(parseSmart("http://"), null, "empty-host absolute URL refused")
  eq(parseSmart("/info/refs?service=git-upload-pack"), null, "no repo segment refused")
  eq(parseSmart("/Owner/Repo.git/info/refs?service=git-upload-pack"), { op: "fetch", repo: "owner/repo" }, "repo path from URL")
  eq(parseSmart("/g/sub/r.git/git-upload-pack"), { op: "fetch", repo: "g/sub/r" }, "nested repo path")
  eq(parseSmart("/r/git-upload-pack"), { op: "fetch", repo: "r" }, ".git optional")
  eq(parseSmart("/acme/..%2Fother/r.git/git-upload-pack"), null, "percent-encoded repo path refused")
  eq(withGitSuffix("/o/r/info/refs?service=git-upload-pack"), "/o/r.git/info/refs?service=git-upload-pack", ".git added to advertisement")
  eq(withGitSuffix("/g/sub/r/git-receive-pack"), "/g/sub/r.git/git-receive-pack", ".git added to pack POST")
  eq(withGitSuffix("/o/r.git/git-upload-pack"), "/o/r.git/git-upload-pack", ".git form untouched")
  eq(normalize("/evil/..\\acme/r.git/git-upload-pack"), "/acme/r.git/git-upload-pack", "backslash normalized")
  eq(normalize("/acme/x/%2e%2e/r.git/git-upload-pack?a=1"), "/acme/r.git/git-upload-pack?a=1", "dot segment + query")
  eq(normalize("//"), null, "unparseable URL")
  eq([bearerOk(undefined, ""), bearerOk("Bearer x", "s3cret"), bearerOk("Bearer s3cret", "s3cret"),
      bearerOk(undefined, "s3cret"), bearerOk("Basic s3cret", "s3cret")],
    [true, false, true, false, false], "bearer: open without token, exact match with")
  eq([bindError("127.0.0.1", ""), bindError("::1", ""), bindError("0.0.0.0", "") !== null,
      bindError("0.0.0.0", "t"), bindError("10.0.0.5", "") !== null, bindError("127.evil.example.com", "") !== null],
    [null, null, true, null, true, true], "non-loopback bind needs AUTH_TOKEN")
  console.log("selftest ok")
  process.exit(0)
}

const badBind = bindError(HOST, AUTH_TOKEN)
if (badBind) {
  console.error(`push-bridge: ${badBind}`)
  process.exit(1)
}

http.createServer((req, res) => {
  // Browsers are not clients here: block requests carrying fetch metadata.
  // (An unauthenticated web page must not be able to drive an authenticated push.)
  if (req.headers.origin || req.headers["sec-fetch-site"]) {
    res.writeHead(403, { "content-type": "text/plain" })
    res.end("browser requests are not allowed")
    return
  }
  // Health probe answered locally: `status` needs no rules, no upstream, no token.
  if (req.method === "GET" && req.url.split("?")[0] === "/") {
    res.writeHead(200, { "content-type": "text/plain" })
    res.end(`push-bridge ok (${rulesDesc})\n`)
    return
  }
  // 403, not 401: a 401 would make git prompt for credentials instead of failing.
  if (!bearerOk(req.headers.authorization, AUTH_TOKEN)) return refuse(req, res, "missing or wrong bearer token")
  if (rulesError) return refuse(req, res, `rules unusable: ${rulesError}`)
  // forward exactly what was validated: the parser normalizes `\` and dot segments, the forge may not
  const norm = normalize(req.url)
  if (!norm) return refuse(req, res, "not a git smart-HTTP endpoint")
  req.url = norm
  const g = parseSmart(req.url)
  if (!g) return refuse(req, res, "not a git smart-HTTP endpoint")
  if (!serve.has(g.op)) return refuse(req, res, `serve: ${g.op} not enabled`)
  if (!scopeAllow(g.repo)) return refuse(req, res, `scope: ${g.repo} outside rules`)
  req.url = withGitSuffix(req.url)
  if (denyRef && g.op === "push" && req.method === "POST") {
    gate(req, res, (buf) => forward(req, res, buf))
    return
  }
  forward(req, res)
}).listen(PORT, HOST, () => {
  console.log(`push-bridge on ${HOST}:${PORT} -> https://${TARGET}/ ${rulesDesc}${AUTH_TOKEN ? ", client auth on" : ""}`)
})
