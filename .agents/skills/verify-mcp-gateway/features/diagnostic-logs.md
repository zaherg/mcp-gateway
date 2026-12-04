# Diagnostic logs and window navigation

The Logs view streams bounded, in-memory controller and backend diagnostic entries (including backend `stderr`), never writes log files to disk, omits refused `401`/`403` probes, and supports level/server filtering, text search, and clearing in memory.

## Sub-features

- `logs-navigation-and-notice` opens **Diagnostic logs** from the application menu bar and displays the sensitive-data / in-memory notice.
- `logs-live-backend-entries` records real controller lifecycle events and stdio backend `stderr` output after MCP requests without creating any log files on disk.
- `logs-refused-requests-omitted` keeps unauthenticated `401` and forbidden `403` probes out of the diagnostic log buffer.
- `logs-filter-search-and-clear` filters entries by level, server, and search text, and clears the in-memory log buffer via `Clear logs`.

## How to get to it (user POV)

- Click **Logs** in the left navigation rail, or choose `View → Logs` (`Cmd+3`) in the application menu bar.
- Trigger gateway start/stop or send MCP tool calls to a backend that writes diagnostic lines to `stderr`.
- Use **Level**, **Server**, **Search text**, and **Clear logs** in **Backend logs**.

## Driving it with control-mcp-gateway

Preconditions:

- Isolated seeded instance is running (`control-mcp-gateway doctor --run-id "$RUN_ID"` exits `0`) with the gateway started (`tray click "Start gateway"`).

- **Navigate to Diagnostic logs.** Open the Logs view via the app menu bar. Run `.agents/skills/verify-mcp-gateway/scripts/control-mcp-gateway menu click View Logs --run-id "$RUN_ID"` and capture `.agents/skills/verify-mcp-gateway/scripts/control-mcp-gateway screenshot diagnostic-logs/logs-initial.png --run-id "$RUN_ID"` + OCR. OCR confirms `Diagnostic logs`, `Backend logs`, `Sensitive data.`, and `kept in memory until you quit`.
- **Emit a live backend stderr and non-JSON stdout marker and confirm private payload suppression in Logs.** Invoke `echo` with `emitStderr: true` and `emitNonJson: true`. Run `.agents/skills/verify-mcp-gateway/scripts/control-mcp-gateway mcp tools/call --server echo --tool echo --args '{"text":"log-marker-42","emitStderr":true,"emitNonJson":true}' --run-id "$RUN_ID"`, wait 1 second (the Logs view polls live entries), then capture `.agents/skills/verify-mcp-gateway/scripts/control-mcp-gateway screenshot diagnostic-logs/logs-with-stderr.png --run-id "$RUN_ID"` and `.agents/skills/verify-mcp-gateway/scripts/control-mcp-gateway ocr diagnostic-logs/logs-with-stderr.png --out diagnostic-logs/logs-with-stderr.ocr.txt --run-id "$RUN_ID"`. The MCP call returns `"status": 200`, the Logs screenshot/OCR shows `echo` and `suppressed to protect private data`, and neither raw `log-marker-42` nor raw JSON-RPC payload frames appear in OCR.
- **Verify refused `401`/`403` requests are not logged.** Send an unauthenticated probe and a bad-`Origin` probe with distinct markers, wait 1 second, and capture a follow-up screenshot + OCR: run `.agents/skills/verify-mcp-gateway/scripts/control-mcp-gateway mcp tools/list --server echo --no-auth --run-id "$RUN_ID"` and `.agents/skills/verify-mcp-gateway/scripts/control-mcp-gateway mcp tools/list --server echo --origin "https://forbidden-probe.example" --run-id "$RUN_ID"`. Both return `401` / `403`, and OCR of the Logs view does not contain `forbidden-probe.example` or any unauthorized-request log line.
- **Verify no log files are written to disk.** List the isolated config directory: `ls -la "/tmp/mcp-gateway-verify/$RUN_ID/home/Library/Application Support/MCP Gateway"`. Only `mcp.json`, `mcp.json.lock`, and `seen-version.json` exist; no `.log` files are created.
- **Full-stack Logs filtering, search, and Clear logs (E2E harness).** Because Electrobun 2.0.6 does not expose inner `WKWebView` filter selects/inputs/buttons to macOS Accessibility, run `bun test tests/e2e/updater-logs-and-menus.test.ts` to verify level filtering, server filtering, text search, and `Clear logs`.
- **Proof.** Save `diagnostic-logs/logs-with-stderr.png`, `diagnostic-logs/logs-with-stderr.ocr.txt`, the `tools/call` JSON response, and the isolated config directory listing under `/tmp/mcp-gateway-verify-proof/$RUN_ID/diagnostic-logs/`.

## Gotchas

- Production config forces `logTraffic` to `false`, so raw backend `stderr`, raw non-JSON stdout, and raw legacy JSON-RPC frames are suppressed (`suppressed to protect private data`), and registered gateway/server secrets plus common credential headers/tokens are scrubbed before buffering. Still avoid passing real secrets in verification calls.
- The Logs view only renders entries after the gateway or a backend actually runs; if you open Logs immediately after launch before starting the gateway, it displays `No log entries yet. Backend activity appears here after client requests.`
- Logs are purely in-memory and vanish when the isolated app quits (`cleanup`); always capture the screenshot and OCR before stopping the run.
- Do not report `Level`, `Server`, `Search text`, or `Clear logs` UI interactions as driven on `MCP Gateway-dev.app` when only `tests/e2e/updater-logs-and-menus.test.ts` ran them.
