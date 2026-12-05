---
name: verify-mcp-gateway
description: "Drive and verify MCP Gateway end-to-end on macOS (Apple silicon): launch an isolated dev app bundle, control its menu-bar tray and application menus via Accessibility, exercise live Streamable HTTP MCP endpoints (2026-07-28 stateless and 2025-11-25 session-based) against real stdio servers, capture per-window screenshots and Vision OCR, and clean up safely without touching a running production MCP Gateway or Keychain. Use when proving UI, menu-bar, config hot-reload, logging, or MCP gateway behavior."
---

# Verify MCP Gateway

This skill drives a real, isolated `MCP Gateway-dev.app` instance on macOS (arm64) using `.agents/skills/verify-mcp-gateway/scripts/control-mcp-gateway`. It never touches the user's `~/Library/Application Support/MCP Gateway/`, never touches the macOS Keychain, and never collides with or terminates an installed `/Applications/MCP Gateway.app`.

Read [`features/README.md`](./features/README.md) before driving a feature, then follow the matching feature recipe under `features/`.

## Surfaces and boundaries

- **Primary runtime surface:** Streamable HTTP MCP listener (`http://127.0.0.1:<port>/mcp/<server>`) bridging local stdio MCP servers over stateless MCP `2026-07-28` and optional session-based MCP `2025-11-25` (`legacyProtocol: true`).
- **Primary desktop control surface:** macOS menu-bar icon (`AXExtrasMenuBar`) and application menu bar (`AXMenuBar`), targeted strictly by the isolated instance's `bun` child PID.
- **Visual window surface:** Native macOS `WKWebView` window (`MCP Gateway-dev.app`) captured by `CGWindowID` (`screencapture -l <wid> -x`) and read back via macOS Vision OCR (`VNRecognizeTextRequest`). Note: `screencapture` requires an unlocked macOS display (`screenLocked: false` in `doctor`), whereas Accessibility menu control, live HTTP MCP traffic, and Vision OCR on existing PNGs still work while locked.
- **Known platform boundary (Electrobun 2.0.6 WKWebView AX):** Electrobun's native `ContainerView` does not expose `WKWebView` DOM nodes to macOS `AXChildren`. Do not invent coordinate clicks to drive inner webview forms. Drive menu-bar actions, application menus, config hot-reload, live MCP HTTP traffic, and visual window verification through `control-mcp-gateway`; for interactive in-webview form, CodeMirror, or Logs-filter journeys, pair with the repo's full-stack E2E suite (`bun test tests/e2e`), which mounts the real `AppView` + `AppService` + `McpGatewayController` against live loopback HTTP and real stdio servers. Never report an in-webview interaction as driven on the macOS bundle when only the E2E suite ran it.

## Isolation

- Each run uses an explicit `--run-id <id>` (or `MCP_GATEWAY_VERIFY_RUN_ID`).
- Scratch state and isolated `HOME` live in `/tmp/mcp-gateway-verify/<run-id>/` (`HOME=/tmp/mcp-gateway-verify/<run-id>/home`), so Electrobun's `Utils.paths.config` resolves to `/tmp/mcp-gateway-verify/<run-id>/home/Library/Application Support/MCP Gateway/`.
- Seeded runs reserve an ephemeral free loopback port (`127.0.0.1:<port>`) so port `8765` (often held by `/Applications/MCP Gateway.app`) is never contested.
- Unsigned dev builds (`channel === 'dev'`) pass `undefined` for `KeyStore` and never access the macOS Keychain.
- **Do not toggle "Launch app at login"** during verification: `SMAppService.mainAppService` keys on bundle identifier `dev.srvr.mcpgateway`, which is shared with an installed `/Applications/MCP Gateway.app`.
- **Two builds cannot run concurrently in one checkout** because `bun run build` shares `.cache/`, `dist/`, and `build/`. Two *launched instances* can run side-by-side with distinct `--run-id` values once the dev bundle is built.

## Launch

1. Build the unsigned macOS development app once (requires Apple silicon macOS 14+, Bun, Xcode CLI tools):

```sh
bun run build
```

This produces `build/dev-macos-arm64/MCP Gateway-dev.app`.

2. Launch an isolated verification instance:

```sh
# Seeded mode (default): reserves a free loopback port, creates 0600 mcp.json with
# the real stdio `echo` server and schema_version: 1 seen-version.json, waits for tray + window.
.agents/skills/verify-mcp-gateway/scripts/control-mcp-gateway launch --run-id verify-1

# Post-update first-launch mode: seeds an older seen-version.json (0.0.1) with launchAtLogin: true
# in isolated mcp.json and verifies the window opens directly to the Updates tab instead of minimizing to tray.
.agents/skills/verify-mcp-gateway/scripts/control-mcp-gateway launch --run-id verify-upgrade --simulate-upgrade

# Fresh first-run mode: leaves `MCP Gateway/` absent so the app initializes mcp.json itself.
.agents/skills/verify-mcp-gateway/scripts/control-mcp-gateway launch --run-id verify-fresh --fresh
```

Pass `--build` to `launch` if you want it to run `bun run build` first.

**Ready criteria (enforced by `launch` before returning):**
- Both `launcher` and its child `bun .../Resources/main.js` process are alive in their own process group (`pgid`).
- `mcp.json` exists inside `/tmp/mcp-gateway-verify/<run-id>/home/Library/Application Support/MCP Gateway/`.
- The isolated `bun` PID owns an active menu-bar icon (`AXExtrasMenuBar`).
- If `SMAppService` caused a menu-bar-only start (common when `/Applications/MCP Gateway.app` has login startup enabled), normal `seed`/`fresh` launches click `Open MCP Gateway` on the isolated PID's tray menu and wait for an on-screen `CGWindow` (`layer=0`, `onscreen=1`). In `--simulate-upgrade` mode, `launch` refuses any tray fallback and fails unless the app reveals its window automatically and updates `seen-version.json` to the installed version.

## Doctor

Run this read-only check before the first drive and whenever anything looks off:

```sh
.agents/skills/verify-mcp-gateway/scripts/control-mcp-gateway doctor --run-id verify-1
```

`doctor` verifies (without mutating app state):
- Run state points strictly inside `/tmp/mcp-gateway-verify/<run-id>/` (never `~`).
- Both `launcherPid` and `bunPid` are running from `build/dev-macos-arm64/MCP Gateway-dev.app`.
- `mcp.json` exists with mode `0600` and valid JSON.
- `AXIsProcessTrusted()` is `true`, reports `screenLocked` (`CGSSessionScreenIsLocked`), and confirms the isolated `bunPid` owns a live tray menu (`trayStatus`) and reports its `windowId`.
- If `trayStatus` reports `Gateway running`, an unauthenticated `POST` to `http://127.0.0.1:<port>/mcp/__doctor_probe__` returns HTTP `401`.

If `doctor` exits non-zero, do not drive the instance: fix the reported cause or run `cleanup` and relaunch.

## Drive

Every command takes `--run-id <id>` (or uses `MCP_GATEWAY_VERIFY_RUN_ID`) and prints structured JSON.

- **Menu-bar tray (PID-scoped `AXExtrasMenuBar`):**
  ```sh
  # List all tray items (status header, Start/Stop gateway, Copy URL, server toggles, Open, Quit)
  .agents/skills/verify-mcp-gateway/scripts/control-mcp-gateway tray list --run-id verify-1

  # Press a tray item by exact title or prefix (AX exposes server items as "<name> (<State>)")
  .agents/skills/verify-mcp-gateway/scripts/control-mcp-gateway tray click "Start gateway" --run-id verify-1
  .agents/skills/verify-mcp-gateway/scripts/control-mcp-gateway tray click "echo (Mounted)" --run-id verify-1
  .agents/skills/verify-mcp-gateway/scripts/control-mcp-gateway tray click "Stop gateway" --run-id verify-1
  ```

- **Application menu bar (PID-scoped `AXMenuBar`):**
  ```sh
  # Inspect top-level menus or items under a menu
  .agents/skills/verify-mcp-gateway/scripts/control-mcp-gateway menu list --run-id verify-1
  .agents/skills/verify-mcp-gateway/scripts/control-mcp-gateway menu list View --run-id verify-1

  # Navigate tabs or open dialogs via real app menu commands
  .agents/skills/verify-mcp-gateway/scripts/control-mcp-gateway menu click View Overview --run-id verify-1
  .agents/skills/verify-mcp-gateway/scripts/control-mcp-gateway menu click View Settings --run-id verify-1
  .agents/skills/verify-mcp-gateway/scripts/control-mcp-gateway menu click View Config --run-id verify-1
  .agents/skills/verify-mcp-gateway/scripts/control-mcp-gateway menu click View Logs --run-id verify-1
  .agents/skills/verify-mcp-gateway/scripts/control-mcp-gateway menu click View Updates --run-id verify-1
  .agents/skills/verify-mcp-gateway/scripts/control-mcp-gateway menu click Server "Add server" --run-id verify-1
  .agents/skills/verify-mcp-gateway/scripts/control-mcp-gateway menu click Window "Close Window" --run-id verify-1
  ```

- **Live Streamable HTTP MCP traffic:**
  ```sh
  # Stateless MCP 2026-07-28 (reads effective token from isolated mcp.json automatically)
  .agents/skills/verify-mcp-gateway/scripts/control-mcp-gateway mcp tools/list --server echo --run-id verify-1
  .agents/skills/verify-mcp-gateway/scripts/control-mcp-gateway mcp tools/call --server echo --tool echo --args '{"text":"ping"}' --run-id verify-1

  # Session-based MCP 2025-11-25 (initialize -> Mcp-Session-Id -> notifications/initialized -> call -> DELETE)
  .agents/skills/verify-mcp-gateway/scripts/control-mcp-gateway mcp tools/call --server echo --mode legacy --tool echo --args '{"text":"legacy-ok"}' --run-id verify-1

  # Negative security / guard probes
  .agents/skills/verify-mcp-gateway/scripts/control-mcp-gateway mcp tools/list --server echo --no-auth --run-id verify-1
  .agents/skills/verify-mcp-gateway/scripts/control-mcp-gateway mcp tools/list --server echo --use-global-token --run-id verify-1
  .agents/skills/verify-mcp-gateway/scripts/control-mcp-gateway mcp tools/list --server echo --origin "https://evil.example" --run-id verify-1
  .agents/skills/verify-mcp-gateway/scripts/control-mcp-gateway mcp raw --server echo --http-method POST --host-header "evil.example:9999" --run-id verify-1
  .agents/skills/verify-mcp-gateway/scripts/control-mcp-gateway mcp raw --server echo --http-method GET --run-id verify-1

  # Automated security regression suite (static + live probes against isolated dev app)
  bun run verify:security
  .agents/skills/verify-mcp-gateway/scripts/control-mcp-gateway security --run-id verify-1
  .agents/skills/verify-mcp-gateway/scripts/control-mcp-gateway security --run-id verify-1 --include-rate-limits
  ```

- **Isolated `mcp.json` inspection & hot-reload mutations (atomic `0600` writes):**
  ```sh
  # Show redacted config and file mode
  .agents/skills/verify-mcp-gateway/scripts/control-mcp-gateway config show --run-id verify-1

  # Toggle legacyProtocol / custom per-server token / disabled / remove on isolated mcp.json
  .agents/skills/verify-mcp-gateway/scripts/control-mcp-gateway config set-server echo --legacy --run-id verify-1
  .agents/skills/verify-mcp-gateway/scripts/control-mcp-gateway config set-server echo --custom-token --run-id verify-1
  .agents/skills/verify-mcp-gateway/scripts/control-mcp-gateway config write --json '{invalid' --run-id verify-1
  ```

- **Window screenshot & Vision OCR:**
  ```sh
  # Relative filenames save under /tmp/mcp-gateway-verify-proof/<run-id>/
  .agents/skills/verify-mcp-gateway/scripts/control-mcp-gateway screenshot overview-running.png --run-id verify-1
  .agents/skills/verify-mcp-gateway/scripts/control-mcp-gateway ocr overview-running.png --out overview-running.ocr.txt --run-id verify-1
  ```

- **Full-stack interactive UI harness (for inner-webview forms, CodeMirror, Logs filters):**
  ```sh
  bun test tests/e2e/onboarding-and-stdio-lifecycle.test.ts
  bun test tests/e2e/raw-config-and-settings-lifecycle.test.ts
  bun test tests/e2e/multi-server-and-keychain-migration.test.ts
  bun test tests/e2e/stdio-crash-protocol-and-http-guards.test.ts
  bun test tests/e2e/updater-logs-and-menus.test.ts
  ```

## Evidence

- **Location:** `/tmp/mcp-gateway-verify-proof/<run-id>/` (strictly separate from scratch `/tmp/mcp-gateway-verify/<run-id>/` and never inside `.cache/`, `build/`, or release `artifacts/v*`).
- **Proof standards:**
  - Exercise the real user path (tray menu, app menu, real `mcp.json`, real HTTP requests to `127.0.0.1:<port>`), never internal setters or test-only endpoints.
  - Capture the action and the resulting state, not only the final screenshot (e.g., tray state before and after, HTTP status + JSON-RPC response, window screenshot + Vision OCR text).
  - Verify side effects alongside visible UI: `mcp.json` mode `0600` and contents, actual TCP bind/refusal on the configured port, clipboard contents when testing Copy URL, and real stdio backend stdout/env/argv round-trip.
  - Never record unredacted bearer tokens in proof logs or screenshots (`config show` redacts tokens by default; keep **Global bearer token** masked in Settings screenshots).
  - Record the feature ID and entry point used with every artifact.

## Cleanup

Always tear down after both passing and failed runs:

```sh
.agents/skills/verify-mcp-gateway/scripts/control-mcp-gateway cleanup --run-id verify-1
```

What `cleanup` does:
- Sends `SIGTERM` (then `SIGKILL` after 5s if needed) **only** to the recorded process group `-pgid` from `/tmp/mcp-gateway-verify/<run-id>/state.json`. Never kills by process name (`MCP Gateway`).
- Deletes `/tmp/mcp-gateway-verify/<run-id>/` (the disposable `HOME`, `mcp.json`, and `state.json`).
- **Preserves** `/tmp/mcp-gateway-verify-proof/<run-id>/`. Confirm proof files still exist there after `cleanup`.

**Repo session hygiene (AGENTS.md Rule 4):** Before ending a session after building `MCP Gateway-dev.app`, delete everything inside `.cache/` and `build/` while keeping both directories and the `.gitignore` file directly inside each.

## Helpers

All helpers live under `.agents/skills/verify-mcp-gateway/scripts/`:

- [`scripts/control-mcp-gateway`](./scripts/control-mcp-gateway) (executable Bun CLI) — `launch`, `doctor`, `tray`, `menu`, `screenshot`, `ocr`, `config`, `mcp`, `security`, `cleanup`.
- [`scripts/ax-bridge.swift`](./scripts/ax-bridge.swift) — macOS Accessibility (`AXUIElement`), `CGWindowListCopyWindowInfo`, screen-lock detection, and CPU-backed `ImageIO`/`Vision` OCR helper compiled on demand by `control-mcp-gateway` into `/tmp/mcp-gateway-verify-bin/ax-bridge-<hash>`.
- [`scripts/echo-mcp-server.ts`](./scripts/echo-mcp-server.ts) (executable Bun stdio MCP server) — speaks both MCP `2026-07-28` (`server/discover`) and `2025-11-25` (`initialize`), exposing an `echo` tool that returns `{ text, envTag, argv }`, optionally emits stderr (`emitStderr`) or non-JSON stdout (`emitNonJson`), and supports `input_required` continuations (`continueMode: "mint" | "finish"`).

## Feature map

- [`features/README.md`](./features/README.md) — index, baseline preconditions, driving conventions, and proof contract.
- [`features/gateway-lifecycle.md`](./features/gateway-lifecycle.md) — start/stop gateway, tray status, copy endpoint URL, window close/reopen.
- [`features/stdio-mcp-endpoints.md`](./features/stdio-mcp-endpoints.md) — stateless `2026-07-28`, legacy `2025-11-25` sessions, tray server toggle, full-stack server CRUD & Test connection.
- [`features/endpoint-security.md`](./features/endpoint-security.md) — global and per-server bearer auth, Host/Origin/method guards, Keychain gating.
- [`features/configuration-and-reload.md`](./features/configuration-and-reload.md) — fresh `0600` init, Settings, dedicated Updates tab with always-visible release notes, post-update launch reveal, Authoritative configuration view, live hot-reload, corrupt-config blocker and recovery.
- [`features/diagnostic-logs.md`](./features/diagnostic-logs.md) — Logs tab navigation, in-memory controller/backend entries, non-logging of `401`/`403`, and E2E log filter/clear coverage.
