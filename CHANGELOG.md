# Changelog

## 2027-01-01 — A.9 in-place update / image verified, collab off by default

- Replaced `feishu-bridge/` files in place with the A.9 package; kept local-only `pack.sh` and `sync-to-mac.sh`.
- Fixes: Feishu image download endpoint (`im/v1/messages/{message_id}/resources/{image_key}?type=image`),
  `req.method` check in `/images/` route, offline tombstones + unknown-slash guard + port-takeover refusal
  to stop misdelivery, pi-to-pi push failure falls back to pull queue.
- Verified phone-to-pi image delivery: bridge stores images in a configurable LAN directory
  (`PI_FEISHU_IMAGE_DIR`), serves `GET /images/<name>`, pi fetches and passes the local path to the model.
- `collab` is now **disabled by default** to avoid polluting conversations via misdelivery;
  enable explicitly with `/feishu-sync collab-on` (in-memory, resets on `/reload`).
- Updated `reg-test.mjs` version assertion from A.8 to A.9; sanitized dev paths/host identifiers and
  kept standard MIT license; excluded `LESSONS.md`.

## 2026-12-30 — A.8 in-place update / Pi-to-Pi collaboration

- Replaced the corresponding files in `feishu-bridge/` with the 2026-12-30 A.8 client package:
  goal-driven Pi-to-Pi collaboration (`/feishu-sync collab`, `collab-followup`, `collab-done`,
  `collab-cancel`, `collab-status`), documented in `feishu-bridge/COLLAB.md` and `USAGE.md`.
- Signature-based trust model (Round B / A.8): bridge identity key with TOFU, `reg-v1` signed registration,
  `pi2p-v1` sender signatures, no token in UDP discovery responses, bridge-signed remote inject.
- Sanitized the public tree: removed internal dev paths, host identifiers, internal bug list and audit
  lessons; excluded `LESSONS.md` from the public package; unified license to standard MIT.

## 2026-12-29 — public release

- License: standard MIT (SPDX: `MIT`), no additional terms; root and skill-level LICENSE files match.
- Docs: state test scope up front — personal LAN, Windows/macOS/Linux clients, bridge on macOS; multi-account scenarios not deeply tested.
- Docs: explain Feishu app / appSecret creation (`--login`, long-connection subscription, publishing) and the alias + no-@ voice command workflow; fix outdated permission/event list in PREREQUISITES.md.

- Bridge HTTP authentication is on by default: a random token is generated on first start,
  malformed token files fail closed, and no silent downgrade to "no auth".
- All clients (CLI, Pi extension, remote agent) send `Authorization: Bearer` via
  `PI_BRIDGE_TOKEN`; workspace hints are enforced on workspace-scoped endpoints.
- Inject endpoint requires `PI_FEISHU_INJECT_TOKEN`; inject URLs are validated against
  link-local/metadata addresses and a configurable port range.
- Alias endpoints require authentication; config-page user updates are restricted to self;
  login attempts are rate-limited; user creation uses a field allowlist.
- First-start credentials (bridge token and config-page password) are random and printed once;
  `PI_FEISHU_BOOTSTRAP_PASSWORD` supports automated deployment.
- SDK version pinned; runtime cache path and capability detection are configurable.
- Added real HTTP negative tests wired into selftest and `pack.sh --verify`, plus a
  sensitive-string scan gate.
- Removed internal hostnames, paths, identity details and runtime artifacts from the
  distributed tree; neutralized archive metadata.
- Documentation: added `SECURITY.md`, root README with a runnable quick start, and MIT license metadata.

Earlier iterations are not tracked in this public history.
