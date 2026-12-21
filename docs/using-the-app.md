# Using the app

## The window

The sidebar has five tabs: **Overview**, **Settings**, **Config**, **Logs**, and **Updates**.
The page heading shows the tab title. On **Overview**, once the configuration has loaded, it shows **Start gateway** or **Stop gateway**; on **Updates**, it shows the update action button (**Check for Updates**, **Download Update**, **Downloading…**, or **Relaunch**, disabled on unsupported builds).
**Overview** shows a gateway status pill next to **Servers** with **Gateway running** or **Gateway stopped** and the configured `<address>:<port>`.
When the build supports updates and an update is available, downloading, ready, or needs attention, a colored status dot appears next to **Updates** in the sidebar.
The sidebar footer card shows the network of the saved address, links to **Docs**, **GitHub**, **@zaherg**, and **Report a Bug**, and the installed app version.
Drag the titlebar or empty sidebar area to move the window; macOS remembers its size and position automatically between launches.
Release builds disable the WebKit right-click context menu.

## Saving changes and drafts

Structured edits save immediately:

- Switches, server actions, **Generate secure token**, server creation or edits, and server deletion save right away.
- Text fields in **Settings** (**Interface / address**, **Port**, **Allowed client ranges**, and **Global bearer token**) save when you leave the field or press `Return`.

Draft mode applies only to **Config** (**Authoritative configuration**).
While you have unsaved edits there, **Add server**, **Use macOS Bear preset**, server edit and delete buttons, **Start gateway**, **Copy client configuration**, server **Start** and **Stop** buttons, and **Test connection** stay disabled until you save or reset your changes.
Direct structured saves from **Settings** or `Cmd+N` are also refused until you save or reset your changes.
When a configuration error occurs, or when the configuration file changes on disk while you have unsaved edits on **Config**, a red blocker bar appears above the workspace with a button to open **Authoritative configuration** or **Reset**.
When macOS login registration does not match the saved setting, **Retry login registration** appears under **Settings → Preferences → General**.

## Keys in Keychain

While the configuration file holds keys that can move to the macOS Keychain, **Overview** shows "You have keys stored in the configuration file." with **Review keys** and a close button.
**Settings → Network & Security → Security** shows **Move keys to Keychain** for as long as such keys remain.
Both open the same two-step dialog; closing it changes nothing.
Step 1 lists each eligible key by name with masked bullets (`••••••••`), never its value.
A moved key shows **Stored in Keychain** instead of its value.
See [Keys in Keychain](configuration.md#keys-in-keychain).

## The menu-bar icon and menus

The menu-bar icon menu shows:

- A status line: "Gateway running — `<host>:<port>`", "Gateway stopped" or "Cleanup failed: see settings".
- **Start gateway** or **Stop gateway**.
  Both are disabled while the configuration has an error, except when a key stored in the macOS Keychain could not be read; then **Start gateway** reads it again.
- **Copy Gateway Endpoint URL** (enabled while running), which copies `http://<host>:<port>`.
- One quick-toggle item per configured server showing its status indicator (`●` active, `⚠` error, `○` stopped or disabled), letting you enable or disable a server directly.
- An update item when the app supports updates: **Check for Updates…**, **Update available: `<version>`**, or **Restart to Update (`<version>`)** (which restarts and installs directly when ready).
- **Open MCP Gateway** (or **Open MCP Gateway Dev** in signed test builds).
- **Quit MCP Gateway**.

The application menu bar includes:

- **MCP Gateway**: **About MCP Gateway**, **Settings…** (`Cmd+,`), **Check for Updates…** (when supported), **Hide MCP Gateway** (`Cmd+H`), **Hide Others** (`Cmd+Option+H`), **Show All** and **Quit MCP Gateway** (`Cmd+Q`).
- **Edit**: standard Undo, Redo, Cut, Copy, Paste and Select All.
- **View**: **Overview** (`Cmd+1`), **Settings** (`Cmd+2`), **Config** (`Cmd+3`), **Logs** (`Cmd+4`), **Updates** (`Cmd+5`), and **Reload Configuration** (`Cmd+R`).
- **Server**: **Add server…** (`Cmd+N`).
- **Window**: **Minimize** (`Cmd+M`) and **Close Window** (`Cmd+W`).
- **Help**: **Documentation**, **Show Configuration in Finder** and **GitHub Repository**.

When the window is closed, the app posts native macOS notifications for background startup errors, ready updates and failed menu-bar actions.

## Appearance

Choose **System default**, **Light**, or **Dark** from **Appearance** in **Settings → Preferences → General**.
The change applies right away to the window and is stored in `appearance.json`, next to `mcp.json`.
If that file is unreadable or holds an unknown value, the app follows the macOS appearance.

## Language

The app is available in English (United States), French (France), German (Germany), and Turkish (Turkey).
Choose one from the **Language** dropdown in **Settings → Preferences → General**.
The default, **System default**, follows the first language in your macOS preferred-language list that the app has.
A regional variant without its own translation uses the same language, so Belgian French shows French (France) and Austrian German shows German.
If none of your languages is available, the app shows English.

A new choice applies right away to the window, the menu-bar icon menu and the app menu.
The dropdown is disabled while the app is busy or locked read-only.
The app stores the choice in `language.json`, next to `mcp.json`.
If that file is unreadable or holds an unknown language, the app uses the system language.

Only the app's own interface is translated, and some newly added controls still appear in English across locales.
Messages from the gateway, your servers and the logs stay in their original language, and so does this guide.
Translations are not yet reviewed by native speakers, so some wording may read oddly.

## Closing and quitting

`Cmd+W` closes the window and leaves the gateway running.
`Cmd+Q` (or **Quit MCP Gateway** from the app menu or menu-bar icon) stops the gateway and the backends it started, then quits.
When you have unsaved edits in **Authoritative configuration**, macOS shows a native confirmation dialog asking whether to quit and discard them.

## Starting automatically

**Launch app at login** (in **Settings → Preferences → General**) is off by default.
When it is on, the app starts in the background, and you open the window from the menu-bar icon.
Background launches stay hidden even when release notes are pending; those notes appear the next time you open the app in the foreground.
If a configuration or operational error occurs during a background start, the app posts a native macOS notification instead of opening the window.
**Settings → Preferences → General** shows the registration macOS has in effect: "macOS login item: Enabled", "Disabled", or "Unsupported", along with **Retry login registration** when it does not match the saved setting.
The setting above that line is a request; the status line is what macOS reports.

**Start gateway when the app opens** begins listening automatically, independently of login startup.

## Logs

The **Logs** tab shows local backend diagnostics kept in memory only and cleared when you quit.
Logs automatically redact authorization headers, API key headers, JSON secret fields, sensitive URL query parameters, common token prefixes and configured server secrets (8 or more characters) with `[REDACTED]`.
Raw stdio `stderr` output is suppressed by default, recording a suppression notice instead.
Because backend output can still include note content or other unrecognized private data, treat logs as sensitive.

The single-row toolbar provides:

- Level filter, Server filter and Search input (`Cmd+F` focuses and selects the search box).
- A **Follow Tail** switch (on by default), which scrolls to new entries automatically, pauses when you scroll up and resumes when you scroll back to the bottom.
- An eraser **Clear logs** icon button (clearing the list does not fix the failure behind an entry).
- A **`?`** info button that shows the sensitive-data warning and retention limits (500 entries, 4 MiB total, 32 KiB per entry, with oversized entries marked `truncated`).

Entries show the timestamp, color-coded level pill, server name (or `App`), and a copy button on the top line, with the message below.
The tab says when earlier entries were removed by retention limits.
If reading the logs fails, the tab shows an error and retries every 2 seconds; the error clears after the next successful read.

Refused requests are not logged.
Only backend activity appears there, so a `401` or `403` has to be read from the client's own logs.

## Automatic updates

The app updates itself with the built-in Electrobun updater.
It reads the fixed feed `https://github.com/zaherg/mcp-gateway/releases/latest/download`.
Only signed stable builds can update.
Unsupported development builds keep **Updates** available for viewing release notes, disable **Check for Updates**, and never contact the feed.

Automatic checks and downloads are on by default.
The first check runs about 10 seconds after launch, then once a day.
A failed check or download is retried about once an hour.
You can turn this off under **Settings → Preferences → General** (**Automatically check and download updates**).
The app stores that choice in `updates.json`, next to `mcp.json`.
If saving the choice fails, the app shows an error, keeps the previous setting and records the cause in **Logs**.
The app offers a release only when its version is higher than the installed one.

Check by hand using **Check for Updates** on the **Updates** tab, or from the menu bar and app menu.
When a newer version is found, the **Updates** tab displays that version's release notes from the release manifest before you download, and the top-right button changes to **Download Update** with a progress bar while downloading.
Once verified, the button changes to **Relaunch** and shows a restart warning.
Clicking **Restart to Update** in the menu-bar icon menu also restarts directly.
Choose **View full changelog** at the bottom of the **Updates** tab to open `CHANGELOG.md` on GitHub.
Before applying an update, the app verifies the v2 update manifest metadata when present, resolves the staged `.app` bundle inside Electrobun's staging directory, and checks that its code signature is valid and its Apple `TeamIdentifier` matches the installed app.
Restarting stops the gateway and discards unsaved edits in **Config** after asking in a native confirmation dialog.
If the handoff fails, the gateway stays stopped; quit and reopen the app to try again.
After an update, the first foreground start opens directly to the **Updates** tab (even when **Launch app at login** is enabled) to show that version's release notes from `CHANGELOG.md`, and records the version in `seen-version.json`, next to `mcp.json`.

`0.3.2` is the first release that can update itself.
`0.3.0` cannot update, so install the `0.3.2` or later DMG by hand.
A local rehearsal updated a signed test build that was not notarized.
It used a loopback feed that redirected to an HTTPS test feed; see [Testing updates](../RELEASING.md#testing-updates).
Updating from one published GitHub release to the next has not been tested yet.
