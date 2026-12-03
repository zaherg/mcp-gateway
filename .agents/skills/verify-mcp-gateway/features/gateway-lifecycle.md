# Gateway lifecycle and menu-bar control

Gateway lifecycle lets a user start and stop the HTTP listener from the menu bar or window header, inspect running status and bound address, copy the gateway endpoint URL, and close or reopen the window while keeping the gateway running.

## Sub-features

- `gateway-start` binds the configured `127.0.0.1:<port>` listener and updates both the menu-bar header and Overview status pill.
- `gateway-copy-url` copies `http://127.0.0.1:<port>` from the menu-bar icon while running.
- `gateway-window-cycle` closes the window without stopping the listener and reopens it from the menu-bar icon.
- `gateway-stop` closes the HTTP listener, updates status to stopped, and causes subsequent HTTP requests to fail connection.

## How to get to it (user POV)

- Choose `Start gateway` or `Stop gateway` in the menu-bar icon menu.
- Choose `Start gateway` or `Stop gateway` in the main window page heading.
- Choose `Copy Gateway Endpoint URL` in the menu-bar icon menu while running.
- Press `Cmd+W` (or `Window → Close Window`) to close the window, then choose `Open MCP Gateway` in the menu-bar icon menu to reopen it.

## Driving it with control-mcp-gateway

Preconditions:

- Isolated seeded instance is running (`control-mcp-gateway doctor --run-id "$RUN_ID"` exits `0`) with `trayStatus: "Gateway stopped"`.
- Main window is open on **Overview** (`windowId` is a number).

- **Confirm stopped baseline.** Inspect tray items and capture the stopped window. Run `.agents/skills/verify-mcp-gateway/scripts/control-mcp-gateway tray list --run-id "$RUN_ID"` and `.agents/skills/verify-mcp-gateway/scripts/control-mcp-gateway screenshot gateway-lifecycle/stopped.png --run-id "$RUN_ID"`. The first tray item reads `Gateway stopped`, `Start gateway` is listed, and the screenshot shows `Gateway stopped`.
- **Start gateway.** Start the listener from the menu-bar icon. Run `.agents/skills/verify-mcp-gateway/scripts/control-mcp-gateway tray click "Start gateway" --run-id "$RUN_ID"` followed by `.agents/skills/verify-mcp-gateway/scripts/control-mcp-gateway doctor --run-id "$RUN_ID"`. `doctor` exits `0`, `trayStatus` reads `Gateway running — 127.0.0.1:<port>`, and `listenerCheck.status` is `401` (proving the port is bound).
- **Copy gateway URL.** Copy the running URL from the menu-bar icon. Run `.agents/skills/verify-mcp-gateway/scripts/control-mcp-gateway tray click "Copy Gateway Endpoint URL" --run-id "$RUN_ID"` and `pbpaste`. Clipboard contents equal `http://127.0.0.1:<port>` matching `doctor`'s `port`.
- **Close and reopen window while running.** Close the window via the app menu, confirm the gateway stays up, then reopen it. Run `.agents/skills/verify-mcp-gateway/scripts/control-mcp-gateway menu click Window "Close Window" --run-id "$RUN_ID"`, then `.agents/skills/verify-mcp-gateway/scripts/control-mcp-gateway doctor --run-id "$RUN_ID"` (`windowId` is `null` while `listenerCheck.status` stays `401`), then `.agents/skills/verify-mcp-gateway/scripts/control-mcp-gateway tray click "Open MCP Gateway" --run-id "$RUN_ID"` and confirm `doctor` reports a numeric `windowId` again.
- **Stop gateway.** Stop the listener from the menu-bar icon. Run `.agents/skills/verify-mcp-gateway/scripts/control-mcp-gateway tray click "Stop gateway" --run-id "$RUN_ID"`, then `.agents/skills/verify-mcp-gateway/scripts/control-mcp-gateway tray list --run-id "$RUN_ID"` and `.agents/skills/verify-mcp-gateway/scripts/control-mcp-gateway mcp tools/list --server echo --run-id "$RUN_ID"`. The tray header returns to `Gateway stopped`, and the HTTP call fails with a connection error (non-zero exit).
- **Proof.** While running (before stopping), capture `.agents/skills/verify-mcp-gateway/scripts/control-mcp-gateway screenshot gateway-lifecycle/running.png --run-id "$RUN_ID"` and `.agents/skills/verify-mcp-gateway/scripts/control-mcp-gateway ocr gateway-lifecycle/running.png --out gateway-lifecycle/running.ocr.txt --run-id "$RUN_ID"`. Both show `MCP Gateway`, `Gateway running`, `127.0.0.1:<port>`, and `echo`.

## Gotchas

- Clicking `Start gateway` in the window header (inside `WKWebView`) is not accessible through Electrobun 2.0.6 `AXChildren`; verify the window-header button path with `bun test tests/e2e/onboarding-and-stdio-lifecycle.test.ts` and report it separately from the menu-bar path.
- `screencapture` requires an unlocked macOS display (`screenLocked: false` in `doctor`); if the screen locks mid-run, unlock it before taking screenshots.
- `Copy Gateway Endpoint URL` mutates the macOS pasteboard; restore or avoid relying on prior clipboard contents during a run.
- After `tray click "Start gateway"`, allow up to 1 second for the tray menu and window status pill to refresh before capturing screenshots.
- Do not test `Quit MCP Gateway` mid-run unless it is the final step; it shuts down the isolated app process.
