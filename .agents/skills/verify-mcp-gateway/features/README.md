# MCP Gateway verification map

This directory is the maintained source for verifying the user-facing behavior of MCP Gateway. Read this index before driving the app, then use the matching feature file as the recipe.

## Baseline preconditions

- Build the unsigned macOS development app (`bun run build`) so `build/dev-macos-arm64/MCP Gateway-dev.app` matches the current checkout.
- Launch an isolated run with a unique `--run-id` (for example `export MCP_GATEWAY_VERIFY_RUN_ID=verify-1`):
  `.agents/skills/verify-mcp-gateway/scripts/control-mcp-gateway launch --run-id "$MCP_GATEWAY_VERIFY_RUN_ID"`.
- Seeded launches allocate a free loopback port on `127.0.0.1`, set `HOME=/tmp/mcp-gateway-verify/$MCP_GATEWAY_VERIFY_RUN_ID/home`, create `mcp.json` (`0600`) with the local stdio server `echo`, and write `seen-version.json` (`schema_version: 1`) matching `package.json`. Use `--simulate-upgrade` to verify first launch after an update opens directly to the Updates tab instead of minimizing to tray.
- Run `.agents/skills/verify-mcp-gateway/scripts/control-mcp-gateway doctor --run-id "$MCP_GATEWAY_VERIFY_RUN_ID"` and require exit code `0`, isolated `homeDir`, `axTrusted: true`, and a live tray menu.
- Never drive an instance that was not started by this verification run, and never touch `~/Library/Application Support/MCP Gateway/` or `/Applications/MCP Gateway.app`.

## Driving conventions

- Start every recipe from the baseline state unless its `Preconditions:` say otherwise.
- Target controls by exact menu title/prefix, HTTP endpoint path, or `mcp.json` field — never by screen coordinates or tab order.
- Treat every command as literal. Keep quoted labels and flags unchanged.
- Use `.agents/skills/verify-mcp-gateway/scripts/control-mcp-gateway` for all live macOS app driving, HTTP MCP requests, screenshots, and Vision OCR.
- Use `bun test tests/e2e/<file>` only where Electrobun 2.0.6's native `ContainerView` blocks macOS Accessibility access to inner `WKWebView` controls, and label those results separately from live macOS bundle evidence.
- Restore seeded configuration or relaunch between destructive mutations. Never remove `/tmp/mcp-gateway-verify-proof/$MCP_GATEWAY_VERIFY_RUN_ID/` during cleanup.

## Proof and skip reporting

- Capture the user action and the resulting state, not only the final screenshot.
- Visual proof includes a per-window PNG (`control-mcp-gateway screenshot`) and its Vision OCR text (`control-mcp-gateway ocr`) with app identity (`MCP Gateway`) and feature state visible.
- HTTP/MCP proof includes the command, HTTP status, relevant headers (`WWW-Authenticate`, `Allow`, `Mcp-Session-Id`), and JSON-RPC body.
- Mutation proof includes a read-only second view of the stored state (`config show`, `tray list`, or a follow-up HTTP request).
- Never store unredacted bearer tokens in proof artifacts or logs.
- Record the feature ID and entry point used with every artifact.
- Report an unreachable path with the attempted command and the unmet precondition (such as signed-build Keychain or Electrobun WKWebView AX limitation). Do not report a skipped entry point as verified through a different path.

## Feature entry contract

Each feature file starts with an H1 title and one paragraph describing the user-visible behavior. It then uses exactly four H2 sections in this order.

1. `Sub-features` lists short IDs with one line for each behavior.
2. `How to get to it (user POV)` lists every user entry point.
3. `Driving it with control-mcp-gateway` starts with `Preconditions:` and uses labeled bullets that pair each user action with an exact command and observable result.
4. `Gotchas` lists traps that can waste or invalidate a verification run.

Keep implementation details out of the map. Name only user paths, stable handles, required state, commands, and observable proof.

## Features

- [Gateway lifecycle and menu-bar control](./gateway-lifecycle.md) covers starting and stopping the gateway, menu-bar status, copying the gateway URL, and closing/reopening the window.
- [Stdio MCP endpoints and protocol compatibility](./stdio-mcp-endpoints.md) covers stateless `2026-07-28` and session-based `2025-11-25` MCP calls against real stdio servers, tray server toggles, and full-stack server CRUD/testing.
- [Authentication and HTTP policy guards](./endpoint-security.md) covers global and per-server bearer tokens, perimeter-before-auth `Host`/`Origin`/method enforcement, disabled server key hiding, auth failure throttling and `DELETE` headroom, continuation leak and ReDoS guards, updater/build/keychain hardening, and signed-build Keychain gating.
- [Configuration, settings, updates, and live reload](./configuration-and-reload.md) covers first-run `0600` creation, Settings, dedicated Updates tab with release notes, post-update launch reveal, Authoritative configuration view, live hot-reload, and invalid-config blocking/recovery.
- [Diagnostic logs and window navigation](./diagnostic-logs.md) covers navigating to Logs, observing real in-memory controller/backend entries, verifying refused requests are omitted, and full-stack filter/clear checks.
