# Configuration

## Editing in the app

Most settings are structured fields: the gateway preferences in **Settings** (under **Preferences** and **Network & Security**) and the server dialog on **Overview**.
Structured edits save immediately: switches, server actions, and key-generation buttons save on click, and text fields in **Settings** save when you leave the field or press `Return`.
Structured edits rewrite only the values you change.
Removing a value also removes its line when nothing else is on that line.

The **Config** tab (**Authoritative configuration**) shows the file path and the full contents, including credentials, in a CodeMirror 6 editor.
A key stored in the macOS Keychain appears there only as its `tokenRef`.
Use **Config** to edit the file directly, or to repair a file that structured editing cannot load.
**Show in Finder** and **Open in External Editor** at the bottom right of **Config** let you locate or open the file in another editor.
If the file is missing, **Show in Finder** opens the folder instead.
The section below describes the file itself.

## The configuration file

The app edits this configuration for you, and **Config** (**Authoritative configuration**) opens the whole file in a CodeMirror 6 editor.
The editor colors JSON and JSONC, numbers lines, supports 2-space Tab indentation, and matches brackets.
It checks the draft as you type, shows the problem with its line and column, and provides a clickable **Line N** button that jumps straight to that line.
A **`?`** button next to the file path opens a collapsible schema reference box.
**Format** tidies the draft, **Reset** returns to the saved file after a native confirmation, and **Save mcp.json** (or **Save mcp.jsonc**) stays off while the draft has a problem or no changes.
Saving always validates the file again.

Use one configuration file, either `mcp.json` or `mcp.jsonc`.
It lives in `~/Library/Application Support/MCP Gateway/`, and this location cannot be changed.
The same folder holds `updates.json` (the automatic-update setting), `seen-version.json` (the version whose release notes you closed), `language.json` (the app language you chose in **Settings → Preferences → General**), `appearance.json` (the window appearance you chose in **Settings → Preferences → General**), and `key-reminder.json` (which records that the Keychain reminder was closed).
All five preference files use owner-only (`0600`) atomic file I/O with symlink protection and a 64 KiB size limit.
Window size and position are stored natively by macOS AppKit rather than in a file in this folder.

`mcp.json` must be strict JSON.
`mcp.jsonc` also allows comments and trailing commas.
If both files exist, the app reports an error.
To rename the file, quit the app first, then reopen it.
The files must be readable only by you, and symlinks are refused.
The app reloads the file when another app saves it.
Save or reset unsaved edits on **Config** (**Authoritative configuration**) first, or the next save is refused as stale.
If the app reports that the configuration must be an owner-only regular file after an outside edit, run `chmod 600` on the file.
If it reports a second hard link after the app stopped during its first launch, delete the hidden `.mcp.json.<id>.tmp` (or `.mcp.jsonc.<id>.tmp`) file in the same folder, then reopen the app.

The app coordinates writes using advisory `flock` locking on `mcp.json.lock` next to the configuration.
That lock file stays on disk between saves and does not need to be deleted after a crash, because macOS releases the advisory lock automatically when the holding process exits.
Like the configuration file, `mcp.json.lock` must remain an owner-only regular file (`0600`).

```json
{
  "gateway": { "host": "127.0.0.1", "port": 8765, "token": "${MCP_GATEWAY_TOKEN}" },
  "mcpServers": {
    "bear": { "command": "/Applications/Bear.app/Contents/MacOS/bearcli", "args": ["mcp-server"] },
    "shared": {
      "command": "/path/to/mcp-server",
      "env": { "API_KEY": "${API_KEY}" },
      "token": "${SHARED_MCP_TOKEN}",
      "disabled": true
    }
  }
}
```

`gateway` accepts `host`, `port`, `token` or `tokenRef`, `autoStart`, `launchAtLogin` and `allowedPeers`.
It also accepts `keepAwake`.
Set `keepAwake` to `true` to prevent idle system sleep while the listener runs, or omit it to leave sleep unchanged.
You can change it without restarting the gateway.
Remove `keepAwake` before opening the file in an older release; older schemas reject the field even when it is `false`.
The host must be a private IPv4, `100.64.0.0/10` or loopback address that this Mac has right now.
`allowedPeers` is an optional list of 1 to 16 IPv4 ranges, such as `["100.64.0.0/10"]`.
When it is set, the gateway accepts clients in those ranges and on this Mac, instead of clients in the selected interface's subnet.
Each range must lie inside `10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16` or `100.64.0.0/10`, with no host bits set.
`allowedPeers` cannot be combined with a loopback host.
A `100.64.0.0/10` host requires `allowedPeers`, because Tailscale and carrier networks share that range and its interface netmask does not identify your devices.
Changing `allowedPeers` restarts the listener and closes open requests and sessions.
Earlier releases reject a configuration that contains `allowedPeers`, because their schemas are strict.
The port must be between 1 and 65535.
`${NAME}` reads a variable from the app's environment, not from your shell startup files.
A missing variable is an error.

Servers are local stdio executables and accept `command`, `args`, `env`, `cwd`, `token` or `tokenRef`, `legacyProtocol` and `disabled`.
Dangerous loader and runtime keys (`NODE_OPTIONS`, `BUN_OPTIONS`, `DYLD_*`, `LD_*`) are rejected in `env`.

`token` is optional on a server.
Without it, the server accepts the global `gateway.token`.
With it, the server accepts only its own key, and the global key gets `401` on that endpoint.
A server `token` accepts the same `${NAME}` references as the global key.
An invalid explicit value is an error, never a silent fallback to the global key.
Bearer strings carry no identity, so give each shared server its own generated key.
Changing a server key refuses the old key at once and closes that endpoint's open requests and sessions before its replacement serves the new key, while other endpoints keep running.
Changing `gateway.token` still restarts the listener, but servers with their own key keep accepting only their own key.
Earlier releases reject a configuration that contains a server `token`, because their schemas are strict.
A key can be stored in the macOS Keychain instead; see [Keys in Keychain](#keys-in-keychain).
Server names are 1 to 64 ASCII letters, digits, `_` or `-`, and start with a letter or digit.
Tokens are 32 to 512 printable ASCII characters without spaces.
The configuration can be at most 1 MiB and hold at most 64 servers.

## Keys in Keychain

When neither `mcp.json` nor `mcp.jsonc` exists, the signed app generates the global key in memory, stores it in Keychain, and reads it back before creating `mcp.json` with only `gateway.tokenRef`.
If Keychain cannot store or verify the key, no configuration file is created; unlock Keychain, allow access, and reopen the app.

An upgrade leaves existing files and keys unchanged.
You can move the global key and each server's own key to Keychain without rotating them.
Server `env` values always stay in the file.

To move them, choose **Review keys** in the Overview reminder or **Move keys to Keychain** in **Settings → Network & Security → Security**.
Save or reset any unsaved edits on **Config** (**Authoritative configuration**) first.
The dialog lists the keys by name with masked bullets (`••••••••`), never by value, and asks you to confirm a one-way move.
All listed keys move together, or none do.
Choosing **Stop gateway** while a requested move is still waiting to run cancels it, and nothing changes.

A key can move when it is written in the file as a literal.
Keys written as `${NAME}`, servers that use the global key, and keys already in Keychain are not offered.
Clients keep using the same keys, so nothing needs to change on their side, and the running listener and open sessions continue.

After the move, each slot holds `tokenRef` instead of `token`, for example:

```json
"gateway": { "host": "127.0.0.1", "port": 8765, "tokenRef": "0b6c2d1e-4f7a-4c1b-9e2d-3a5b6c7d8e9f" }
```

A slot holds either `token` or `tokenRef`, never both.
The app writes `tokenRef` values itself.
It accesses the macOS login Keychain directly through `Security.framework` (storing newly created items with `kSecAttrAccessibleWhenUnlockedThisDeviceOnly` and `kSecAttrSynchronizable` set to `@NO`), falling back to `Bun.secrets` only when the native library is absent.
It creates and replaces Keychain items but never deletes one.
In Keychain Access, look for the service `MCP Gateway APP` (`MCP Gateway APP Test` for signed test builds) and match the **Account** to the `tokenRef` UUID.
Before writing to Keychain, the app checks that the file on disk has not changed; an earlier edit aborts the move without creating Keychain items.
If storing or reading back a key fails, or the file changes during the write, the file stays unchanged and any item already created remains unused in Keychain; remove it in Keychain Access if you want.

The move cannot be undone in the app.
To go back by hand, find the matching service and account in Keychain Access, copy the item's password, and replace `"tokenRef": "…"` with `"token": "<the copied key>"` in the file.
To replace a stored key instead, choose **Generate secure token** in **Settings → Network & Security → Security** (which saves immediately) or **Generate secure key** in the server dialog and submit.
This writes a new literal key that you can move again.

Limits:

- Earlier releases cannot open a file that contains `tokenRef`, because their schemas are strict.
- Copying the configuration file to another Mac does not copy the Keychain items.
- Unsigned development builds never access Keychain: they create new files with a literal `token` and report an error for a file with `tokenRef`.
  The signed `MCP Gateway Dev` build uses Keychain like the production app.
- When the Keychain is locked, macOS may ask for your password; if the key cannot be read, the app shows a configuration error until Keychain is unlocked and you choose **Start gateway** to read the key again.

The reminder on Overview appears once, until you close it, choose **Keep keys in file**, or start a move.
It does not come back after that, even after a restart or an update.
A new installation shows no reminder.
The **Move keys to Keychain** button in **Settings → Network & Security → Security** stays available while a key can move.

## Environment variables

The app expands `${NAME}` from its own environment rather than from your shell startup files.
A missing variable fails validation with "A referenced environment variable is not defined."

A Mac app opened from Finder or at login receives launchd's environment, so variables exported in a shell profile are not visible to it.
`launchctl setenv NAME value` sets a variable for apps launched afterwards, and the value lasts until the Mac restarts.
Quit and reopen MCP Gateway after setting it.
To keep a gateway key out of the file without an environment variable, write it as a literal key and move it to the macOS Keychain; see [Keys in Keychain](#keys-in-keychain).

Local stdio commands do not inherit the app's full environment; they receive only a minimal allowlist of parent variables (`PATH`, `HOME`, `USER`, `LOGNAME`, `SHELL`, `LANG`, `TMPDIR`, `TERM`, `SSL_CERT_FILE`, `SSL_CERT_DIR`, `__CF_USER_TEXT_ENCODING`, plus `LC_*` and `XDG_*`), overlaid with the server's configured `env`.
Dangerous loader and runtime keys (`NODE_OPTIONS`, `BUN_OPTIONS`, `DYLD_*`, `LD_*`) are rejected in `env` and stripped from the child environment.

To extend the `PATH` of a local command, add a `PATH` row in the server's **Environment (JSON object)** table, for example `/opt/homebrew/bin:${PATH}`.
See [Commands that work in Terminal but not in the app](servers.md#commands-that-work-in-terminal-but-not-in-the-app).
