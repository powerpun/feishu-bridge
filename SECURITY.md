# Security policy & model

> **Status: alpha / self-hosted.** Tested only on a personal LAN across Windows, macOS and Linux,
> with the bridge deployed on macOS; multi-account scenarios have not been deeply tested.
> It has not been end-to-end validated against a production Feishu workspace, a real Pi host,
> or multi-bridge / large-scale deployments. Do not expose ports 8799 (bridge HTTP),
> 8798 (UDP discovery) or 8899 (inject endpoint) to the public Internet.

## Trust model

| Layer | Mechanism |
|---|---|
| Bridge HTTP | `Authorization: Bearer <token>` on all endpoints except `/health` and `/who`. Tokens live in `.secrets/bridge-tokens.json` (mode 600), never in the repo. |
| Workspace authorization | Tokens map to a workspace: `{"<token>": "<workspace>"}`. Endpoints that carry a workspace (`/register`, `/pull`, `/inject`, `/ack`, `/alias-save`, `/alias-restore`) enforce that mapping. The token generated on first start maps to `'*'` (initial admin token, all workspaces) — edit the file to issue per-workspace tokens. |
| Inject endpoint | Requires `PI_FEISHU_INJECT_TOKEN`; without it the endpoint returns 503, and wrong/missing token returns 403. |
| Config page | Random one-time password printed on first start; scrypt password hashes; appSecret encrypted with AES-256-GCM. `PUT /api/users` only allows editing your own user. |
| Dependencies | SDK version is pinned (`@larksuiteoapi/node-sdk@1.78.0`); no `@latest` at runtime. |

Clients (including the Pi extension and `remote-agent.mjs`) read `PI_BRIDGE_TOKEN`. Copy the token
from the bridge first-start log into the environment of each client.

## Secrets handling

- `.gitignore` excludes `.secrets/`, `.state/`, `.pi/`, logs and `deliver/`.
- If a credential ever lands in git history, rotate it — deleting the file is not enough;
  GitHub secret scanning inspects the full history of public repositories.
- Report a vulnerability by opening an issue in this repository. For anything sensitive,
  ask the maintainer for a private channel first rather than posting details publicly.

## 2026-12-30 A.8 client package

The [`feishu-bridge-client/`](feishu-bridge-client/) update moves identity from a shared LAN Bearer token to signatures:
bridge identity public key pinned via TOFU (first-use trust, mismatch refuses delivery), `reg-v1` signed
registration with endpoint public-key binding, and `pi2p-v1` sender signatures for pi-to-pi messages.
UDP discovery responses no longer broadcast a token; remote `/inject` requires a bridge signature.
See the "安全边界与已知取舍" section in [feishu-bridge-client/README.md](feishu-bridge-client/README.md)
for the current trust model and residual risks (TOFU first-contact MITM, duplicate-name endpoint ambiguity).
The older [`feishu-bridge/`](feishu-bridge/) tree remains the previous Bearer-based release for archive.

## Verification

`bash feishu-bridge/tools/selftest.sh` and `bash feishu-bridge/pack.sh --verify` run
`feishu-bridge/tools/negative-test.mjs`: real HTTP assertions for missing/invalid tokens (401/403),
cross-workspace access (403), valid access (200), wildcard admin token behaviour, and a
sensitive-string scan. Any failure makes `--verify` exit non-zero.

## Known limitations (not fixed yet)

- Lease/ACK does not bind a lease to a specific message and queue; a valid token can ACK another queue's in-flight message.
- Session-level routing and the three inconsistent queue keys / one-sided queue limits.
- Collision detection for aliases and duplicated workspace names reports a warning but does not reject registration.
- `up.sh` references a missing agent-up.sh; `--login` path mismatch; missing `logs/`;
  the uninstall helper prints success on a Python error; one dev test returns 0 on failure.
