# Configuration, settings, and live reload

MCP Gateway stores all gateway settings and server definitions in a single `0600` `mcp.json` file, initializes it automatically on first run, watches it for live external changes, and stops the listener with a blocking repair state whenever the file becomes invalid.

## Sub-features

- `config-fresh-init` creates `mcp.json` with mode `0600`, loopback host `127.0.0.1`, port `8765`, and a generated 64-character hex global token when no config directory exists yet.
- `config-views-navigation` opens **Gateway settings** and the **Authoritative configuration** editor from the application menu bar.
- `config-live-hot-reload` picks up atomic `0600` changes to `mcp.json` while the gateway is running and mounts or unmounts endpoints without restarting the app.
- `config-invalid-blocker-and-recovery` stops the listener and shows the configuration-unavailable repair banner when `mcp.json` is corrupted, then clears the error when valid JSON is restored.
- `config-editor-and-conflict-flow` edits structured settings and raw JSON/JSONC in the UI, including stale-revision protection when the file changes externally.

## How to get to it (user POV)

- First launch with an empty `Application Support/MCP Gateway/` directory automatically creates `mcp.json` and opens **Overview** showing `No servers configured`.
- Open **Settings** via the sidebar **Settings** button, `View → Settings` (`Cmd+2`), or `MCP Gateway → Settings…` (`Cmd+,`).
- Open **Config** (the authoritative configuration editor) via the sidebar **Config** button or `View → Config` (`Cmd+3`).
- Edit `mcp.json` directly on disk (or via **Show Configuration in Finder** under `Help`) to trigger live reload.

## Driving it with control-mcp-gateway

Preconditions:

- For `config-fresh-init`, launch a dedicated fresh instance: `.agents/skills/verify-mcp-gateway/scripts/control-mcp-gateway launch --run-id "$FRESH_RUN_ID" --fresh`.
- For all other sub-features, use a running seeded instance (`control-mcp-gateway doctor --run-id "$RUN_ID"` exits `0`) with the gateway started (`tray click "Start gateway"`).

- **Verify fresh first-run initialization.** Inspect the freshly initialized `mcp.json` and window. Run `.agents/skills/verify-mcp-gateway/scripts/control-mcp-gateway config show --run-id "$FRESH_RUN_ID"` and `.agents/skills/verify-mcp-gateway/scripts/control-mcp-gateway screenshot configuration-and-reload/fresh-overview.png --run-id "$FRESH_RUN_ID"`. `config show` reports `"mode": "0600"`, `"host": "127.0.0.1"`, `"port": 8765`, `"token": "[REDACTED]"`, and `"mcpServers": {}`; screenshot/OCR shows `No servers configured`. Clean up `$FRESH_RUN_ID` afterward.
- **Open Settings and Authoritative configuration views.** Navigate via the app menu bar. Run `.agents/skills/verify-mcp-gateway/scripts/control-mcp-gateway menu click View Settings --run-id "$RUN_ID"` and capture `configuration-and-reload/settings.png` + OCR (confirming `Gateway settings`, `Gateway preferences`, `Global bearer token` masked). Then run `.agents/skills/verify-mcp-gateway/scripts/control-mcp-gateway menu click View Config --run-id "$RUN_ID"` and capture `configuration-and-reload/raw-config.png` + OCR (confirming `Configuration file` and `Save mcp.json`).
- **Hot-reload a newly added server while running.** Add a second stdio server `beta` to isolated `mcp.json`. Run `.agents/skills/verify-mcp-gateway/scripts/control-mcp-gateway config set-server beta --run-id "$RUN_ID"`, wait 1 second, then run `.agents/skills/verify-mcp-gateway/scripts/control-mcp-gateway tray list --run-id "$RUN_ID"` and `.agents/skills/verify-mcp-gateway/scripts/control-mcp-gateway mcp tools/call --server beta --tool echo --args '{"text":"hot-reloaded"}' --run-id "$RUN_ID"`. `tray list` includes `beta (Mounted)` and the MCP call returns `"status": 200` with `"envTag":"server-beta"`. Remove it afterward with `config set-server beta --remove --run-id "$RUN_ID"`.
- **Corrupt `mcp.json` and verify blocker state.** Save a clean copy of the isolated config path first (for example `cp "/tmp/mcp-gateway-verify/$RUN_ID/home/Library/Application Support/MCP Gateway/mcp.json" "/tmp/mcp-gateway-verify/$RUN_ID/mcp.backup.json"`), then write invalid JSON: `.agents/skills/verify-mcp-gateway/scripts/control-mcp-gateway config write --json '{invalid' --run-id "$RUN_ID"`. Wait 1.5 seconds, navigate to Overview (`menu click View Overview`), run `tray list`, and capture `configuration-and-reload/config-error.png` + OCR. `tray list` shows `Gateway stopped`, `Overview` displays `Configuration unavailable:` / `Repair configuration to continue`, and HTTP requests to `/mcp/echo` are refused.
- **Repair `mcp.json` and verify recovery.** Restore the backup file atomically: `.agents/skills/verify-mcp-gateway/scripts/control-mcp-gateway config write --file "/tmp/mcp-gateway-verify/$RUN_ID/mcp.backup.json" --run-id "$RUN_ID"`, wait 1.5 seconds, then run `.agents/skills/verify-mcp-gateway/scripts/control-mcp-gateway doctor --run-id "$RUN_ID"` and capture `configuration-and-reload/recovered-overview.png` + OCR. `doctor` exits `0`, the error banner clears, and `tray click "Start gateway"` restarts listening.
- **Full-stack structured Settings, CodeMirror raw editor, and stale-conflict checks (E2E harness).** Run `bun test tests/e2e/raw-config-and-settings-lifecycle.test.ts` to verify interactive form edits, Format/Reset/Save in the raw editor, JSONC comment rejection when saving strict `mcp.json`, and stale-revision refusal.
- **Proof.** Save screenshots + OCR for Settings, Authoritative configuration, corrupt-config blocker, and recovered Overview, plus the hot-reload `beta` `tools/call` output and `config show` `"mode": "0600"` output under `/tmp/mcp-gateway-verify-proof/$RUN_ID/configuration-and-reload/`.

## Gotchas

- Never click or toggle **Launch app at login** during verification; `SMAppService.mainAppService` shares bundle ID `dev.srvr.mcpgateway` with `/Applications/MCP Gateway.app`.
- Do not start the gateway during `--fresh` mode if `/Applications/MCP Gateway.app` is already listening on `127.0.0.1:8765`; `--fresh` initializes port `8765` by default and will hit an address-in-use bind error if you try to start it alongside the production app.
- Keep **Authoritative configuration** screenshots free of real secrets: isolated runs only contain disposable per-run tokens, never copy a production `mcp.json` into a verification run.
- Always keep the backup copy inside `/tmp/mcp-gateway-verify/$RUN_ID/` (not inside `/tmp/mcp-gateway-verify-proof/$RUN_ID/`) because `mcp.backup.json` contains raw tokens and should be removed by `cleanup`.
