# Stdio MCP endpoints and protocol compatibility

Stdio MCP endpoints bridge configured local stdio executables onto `/mcp/<name>` over Streamable HTTP, supporting stateless MCP `2026-07-28` by default, optional session-based MCP `2025-11-25`, and live per-server enable/disable toggles.

## Sub-features

- `mcp-modern-call` lists and calls a real stdio server tool over stateless MCP `2026-07-28`, preserving `args` and `env`.
- `mcp-legacy-session` runs a full session-based MCP `2025-11-25` flow (`initialize`, `Mcp-Session-Id`, `notifications/initialized`, `tools/call`, `DELETE`) when `legacyProtocol` is enabled.
- `mcp-tray-toggle` disables and re-enables a server from the menu-bar icon, immediately returning `404` while disabled and `200` once re-enabled.
- `mcp-server-crud-and-test` adds, edits, tests (`Test connection`), copies client config for, and deletes a stdio server via the UI dialog.

## How to get to it (user POV)

- Send MCP `2026-07-28` or `2025-11-25` Streamable HTTP requests to `http://<host>:<port>/mcp/<name>` with the endpoint's bearer token.
- Toggle a server directly from the menu-bar icon item `<name> (Active)` / `<name> (Disabled)` (rendered with a status dot in macOS menus; Accessibility exposes `<name> (<State>)`).
- Open **Overview**, choose `Add server` (or `Server → Add server…` / `Cmd+N`), toggle a server switch, choose `Test connection for <name>`, `Copy client configuration`, `Edit server`, or `Delete <name>`.

## Driving it with control-mcp-gateway

Preconditions:

- Isolated seeded instance is running (`control-mcp-gateway doctor --run-id "$RUN_ID"` exits `0`) with server `echo` configured.
- Gateway is started (`control-mcp-gateway tray click "Start gateway" --run-id "$RUN_ID"`).

- **List tools over modern MCP 2026-07-28.** Query the active `echo` endpoint. Run `.agents/skills/verify-mcp-gateway/scripts/control-mcp-gateway mcp tools/list --server echo --run-id "$RUN_ID"`. Output reports `"ok": true`, `"status": 200`, and `payload.result.tools[0].name === "echo"`.
- **Call tool and verify stdio args and env.** Invoke `echo` with a verification string. Run `.agents/skills/verify-mcp-gateway/scripts/control-mcp-gateway mcp tools/call --server echo --tool echo --args '{"text":"hello-live"}' --run-id "$RUN_ID"`. Output reports `"status": 200` and the parsed text payload contains `"text":"hello-live"`, `"envTag":"run-<run-id>"`, and `"argv":["--seed-flag"]`.
- **Disable server from menu bar.** Toggle `echo` off via its tray item and wait ~1.5 seconds for the async endpoint removal and config write. Run `.agents/skills/verify-mcp-gateway/scripts/control-mcp-gateway tray click "echo (Active)" --run-id "$RUN_ID"`, wait `sleep 1.5`, then run `.agents/skills/verify-mcp-gateway/scripts/control-mcp-gateway mcp tools/list --server echo --run-id "$RUN_ID"` and `.agents/skills/verify-mcp-gateway/scripts/control-mcp-gateway config show --run-id "$RUN_ID"`. The HTTP call returns `"status": 404` while the gateway stays running, `mcp.json` shows `"disabled": true`, and `tray list` updates to `echo (Disabled)`.
- **Re-enable server from menu bar.** Toggle `echo` back on and wait ~1.5 seconds. Run `.agents/skills/verify-mcp-gateway/scripts/control-mcp-gateway tray click "echo (Disabled)" --run-id "$RUN_ID"`, wait `sleep 1.5`, then `.agents/skills/verify-mcp-gateway/scripts/control-mcp-gateway mcp tools/list --server echo --run-id "$RUN_ID"`. Status returns `200` and `tray list` shows `echo (Active)`.
- **Enable legacy session mode and run 2025-11-25 session.** Enable `legacyProtocol` on `echo` and exercise a stateful session. Run `.agents/skills/verify-mcp-gateway/scripts/control-mcp-gateway config set-server echo --legacy --run-id "$RUN_ID"`, wait 1 second for hot-reload, then run `.agents/skills/verify-mcp-gateway/scripts/control-mcp-gateway mcp tools/call --server echo --mode legacy --tool echo --args '{"text":"legacy-live"}' --run-id "$RUN_ID"`. Output reports `initializeStatus: 200`, `sessionIdPresent: true`, `notifyStatus: 202`, `callStatus: 200`, `deleteStatus: 200` (or `204`), and `payload.result.content[0].text` includes `"text":"legacy-live"`.
- **Open Add server dialog via menu bar.** Open the modal on the live window. Run `.agents/skills/verify-mcp-gateway/scripts/control-mcp-gateway menu click Server "Add server" --run-id "$RUN_ID"` and capture `.agents/skills/verify-mcp-gateway/scripts/control-mcp-gateway screenshot stdio-mcp-endpoints/add-server-modal.png --run-id "$RUN_ID"`. The screenshot and OCR confirm `Add a server`, `Server name`, `Command`, and `Apply to draft`.
- **Full-stack server CRUD & Test connection (E2E harness).** Because Electrobun 2.0.6 does not expose inner `WKWebView` form inputs to macOS Accessibility, run `bun test tests/e2e/onboarding-and-stdio-lifecycle.test.ts` to prove filling `ServerEditorView`, clicking `Test connection`, copying client config, and deleting a server against a live loopback HTTP listener.
- **Proof.** Save the JSON outputs of the modern `tools/call`, disabled `404`, re-enabled `200`, and legacy session calls alongside `stdio-mcp-endpoints/overview-active.png` and `stdio-mcp-endpoints/overview-active.ocr.txt` under `/tmp/mcp-gateway-verify-proof/$RUN_ID/stdio-mcp-endpoints/`.

## Gotchas

- macOS Accessibility exposes tray server items as `echo (Active)`, `echo (Disabled)`, and `echo (Stopped)` without the leading `●`/`○` bullet character; match by `echo (Active)` / `echo (Disabled)`.
- `echo (Active)` means the HTTP route is active, not that the stdio child already completed an MCP handshake; backends initialize lazily on client requests or `Test connection`.
- Toggling a server from the tray writes `mcp.json` and updates active endpoints asynchronously; wait ~1.5 seconds before checking `tray list` or `mcp tools/list`.
- By default (`legacyProtocol` unset), sending `initialize` returns HTTP `400` and `GET`/`DELETE` return `405`; enable `--legacy` before testing `2025-11-25`, and reset with `config set-server echo --no-legacy` afterward.
- Do not report `ServerEditorView` form submission or `Test connection` clicks as driven on `MCP Gateway-dev.app` when only `tests/e2e/onboarding-and-stdio-lifecycle.test.ts` executed them.
