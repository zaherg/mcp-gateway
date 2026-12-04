# Authentication and HTTP policy guards

Every `/mcp/<name>` endpoint enforces bearer token authentication (either the global key or a server-specific key that rejects the global key), rejects cross-origin browser requests and invalid `Host` headers, enforces allowed HTTP methods, and gates macOS Keychain secret storage on signed builds.

## Sub-features

- `auth-global-bearer` rejects unauthenticated or wrong-token requests with HTTP `401` and `WWW-Authenticate: Bearer`, and accepts the global bearer token for servers without a custom key.
- `auth-server-token-isolation` accepts a server's custom token and rejects the global bearer token with HTTP `401` once a per-server token is configured.
- `http-host-origin-method-guards` enforces `Host`, `Origin`, and peer checks (`403`) before bearer token verification (`401`) so excluded origins or peers never see a `401`-vs-`403` token oracle, and rejects `GET` on modern stateless endpoints with HTTP `405` and `Allow: POST`.
- `disabled-server-key-hidden` treats disabled servers with exclusive per-server keys as absent during auth selection so global-token probes return `404` and old per-server keys return `401`.
- `rate-limit-and-dos-guards` throttles failed auth attempts at 60/min (`429`), reserves `DELETE` concurrency and rate headroom under load, caps active sockets per peer IP, bounds retained continuation processes per mount, discards completed continuations immediately, and keeps log redaction linear-time on 32 KiB payloads.
- `updater-toolchain-keychain-hardening` enforces strict Apple Developer ID `codesign -R`, fail-closed v2 manifest redirects and prepared-record verification, stripped Apple secrets in toolchain environments, pinned `.hutch/dependencies.lock` digests, Hardened Runtime entitlement allowlisting (`disable-library-validation: false`), and `ThisDeviceOnly` Keychain items with zeroed FFI buffers.
- `keychain-signed-gating` migrates keys into macOS Keychain on signed release builds and leaves Keychain untouched on unsigned development builds.

## How to get to it (user POV)

- Configure the **Global bearer token** in **Settings → Gateway preferences** (or `gateway.token` in `mcp.json`).
- Configure a per-server key in **Overview → Edit server → Authentication → Use this server's key** (or `mcpServers.<name>.token` in `mcp.json`).
- Send Streamable HTTP requests with `Authorization: Bearer <token>` to `http://<host>:<port>/mcp/<name>`.
- On signed release builds, review or migrate file-stored keys via the **Review keys** banner.

## Driving it with control-mcp-gateway

Preconditions:

- Isolated seeded instance is running (`control-mcp-gateway doctor --run-id "$RUN_ID"` exits `0`) with server `echo` using the global token and `legacyProtocol` unset.
- Gateway is started (`control-mcp-gateway tray click "Start gateway" --run-id "$RUN_ID"`).

- **Reject missing bearer token (`401`).** Call the mounted endpoint without credentials. Run `.agents/skills/verify-mcp-gateway/scripts/control-mcp-gateway mcp tools/list --server echo --no-auth --run-id "$RUN_ID"`. Output reports `"status": 401` and `"wwwAuthenticate": "Bearer"`.
- **Reject wrong bearer token (`401`).** Call the mounted endpoint with an invalid secret. Run `.agents/skills/verify-mcp-gateway/scripts/control-mcp-gateway mcp tools/list --server echo --token "wrong-token-value-12345678901234567890" --run-id "$RUN_ID"`. Output reports `"status": 401` and `"wwwAuthenticate": "Bearer"`.
- **Assign a per-server token and prove global token isolation.** Configure a custom token on `echo` and wait 1 second for hot-reload. Run `.agents/skills/verify-mcp-gateway/scripts/control-mcp-gateway config set-server echo --custom-token --run-id "$RUN_ID"`, then run `.agents/skills/verify-mcp-gateway/scripts/control-mcp-gateway mcp tools/list --server echo --use-global-token --run-id "$RUN_ID"` followed by `.agents/skills/verify-mcp-gateway/scripts/control-mcp-gateway mcp tools/list --server echo --run-id "$RUN_ID"`. The `--use-global-token` call returns `"status": 401` (`"wwwAuthenticate": "Bearer"`) while the server-key call returns `"status": 200`.
- **Reject disallowed `Origin` (`403`) even with missing/wrong credentials.** Send a cross-origin request with an invalid bearer token. Run `.agents/skills/verify-mcp-gateway/scripts/control-mcp-gateway mcp tools/list --server echo --token "wrong-token" --origin "https://evil.example" --run-id "$RUN_ID"`. Output reports `"status": 403` (never `401`).
- **Reject mismatched `Host` header (`403`) even with missing/wrong credentials.** Send a request whose `Host` header does not match the bound address and port. Run `.agents/skills/verify-mcp-gateway/scripts/control-mcp-gateway mcp raw --server echo --http-method POST --no-auth --host-header "evil.example:9999" --run-id "$RUN_ID"`. Output reports `"status": 403` (never `401`).
- **Reject `GET` on a modern stateless endpoint (`405`).** Send `GET` to `/mcp/echo` while `legacyProtocol` is disabled. Run `.agents/skills/verify-mcp-gateway/scripts/control-mcp-gateway mcp raw --server echo --http-method GET --run-id "$RUN_ID"`. Output reports `"status": 405` and `"allow": "POST"`.
- **Restore global token on `echo`.** Clean up the custom token before subsequent journeys. Run `.agents/skills/verify-mcp-gateway/scripts/control-mcp-gateway config set-server echo --global-token --run-id "$RUN_ID"`.
- **Run the automated security regression gate (static + live probes).** Execute `.agents/skills/verify-mcp-gateway/scripts/control-mcp-gateway security --run-id "$RUN_ID"` (or `bun run verify:security` for static/unit checks without launching the app). This verifies perimeter-before-auth `403`, disabled exclusive-key hiding (`404`/`401`), legacy 32 KiB ReDoS immunity, completed continuation discard and 4-child LRU eviction, pinned `.hutch/dependencies.lock` digests, stripped Apple build secrets, `disable-library-validation: false`, `ThisDeviceOnly` Keychain hardening, and real macOS `codesign` ad-hoc injection rejection. Pass `--include-rate-limits` at the end of a run to also exercise the 60/min auth-failure `429` throttle.
- **Full-stack Keychain migration and HTTP guard matrix (E2E harness).** Unsigned dev builds disable macOS Keychain access by design; run `bun test tests/e2e/multi-server-and-keychain-migration.test.ts` and `bun test tests/e2e/stdio-crash-protocol-and-http-guards.test.ts` to exercise Keychain review/migration and additional HTTP guards (`400`, `405`, `413`, `415`, `429`).
- **Proof.** Save the sanitized JSON responses (confirming no bearer secret appears in output) for `control-mcp-gateway security`, unauthenticated `401`, custom-token isolation (`401` vs `200`), bad `Origin` `403`, bad `Host` `403`, and `GET` `405` (`Allow: POST`) under `/tmp/mcp-gateway-verify-proof/$RUN_ID/endpoint-security/`.

## Gotchas

- Never pass `--unredacted` to `config show` or log raw bearer tokens into proof artifacts.
- `MCP Gateway-dev.app` is unsigned (`channel === 'dev'`), so real macOS Keychain storage is intentionally disabled and cannot be verified against live macOS Keychain in dev builds; report `keychain-signed-gating` on the unsigned bundle as `verified-unreachable` (requires signed release build) and cite the E2E suite separately.
- If `echo` still has `legacyProtocol: true` from an earlier run, `GET /mcp/echo` will not return the modern-only `405` with `Allow: POST`; reset with `config set-server echo --no-legacy` first.
- `401` and `403` refusals are rejected before backend dispatch and intentionally do not appear in **Logs**.
