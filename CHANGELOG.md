# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses
[semantic versioning](https://semver.org/spec/v2.0.0.html): a `0.x` release may
change the rules file shape in a breaking way.

## [Unreleased]

## [0.1.2] - 2026-12-04

### Fixed

- Requests for a repo URL without `.git` are forwarded with `.git`. GitLab
  answers the bare form with a 301 that git follows straight to the forge,
  bypassing the bridge, so `git clone https://gitlab.com/g/r` failed with
  "Access denied" while `.../r.git` worked.

## [0.1.1] - 2026-12-04

### Fixed

- Repo paths containing `%` are refused, so a percent-encoded `..%2F` cannot
  cross a `scope` boundary if the forge decodes it before routing.

## [0.1.0] - 2026-12-04

First labelled release; the behaviour below is what earlier untagged revisions
converged on.

### Added

- Rules file at `~/.config/git-push-bridge/rules.json` (`RULES_FILE`): `serve`
  picks fetch and/or push, `scope` limits the repositories, `denyRefs` refuses
  refs. Read once at startup and fail closed — a missing or malformed file
  serves nothing, with the reason on every request and on `GET /`.
- Health probe `GET /` answers locally and reports the loaded rules, so
  `status` shows what the running instance actually serves.
- Client auth (`AUTH_TOKEN`, Bearer) and a non-loopback bind (`HOST`) that
  refuses to start without it; requests answer 403, never 401.
- Releases with checksums, CI on every push and pull request, and this
  changelog.

### Changed

- Only git smart-HTTP endpoints naming a repository are proxied; dumb HTTP,
  LFS, API paths and unparseable URLs are refused before any token lookup.
- `denyRefs` moved out of the environment into the rules file; the shipped
  template serves push only and refuses `refs/heads/main` and
  `refs/heads/master`, so an agent session cannot move a default branch while
  a direct human push is unaffected.
- The rewrite follows `serve`: `pushInsteadOf` while only push is served,
  `insteadOf` once fetch is served.
