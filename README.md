# MCP Gateway

MCP Gateway is a macOS menu-bar app.
It exposes local stdio MCP servers over Streamable HTTP for other devices on a trusted LAN.

> [!NOTE]
> I have everything I need from MCP Gateway, so I do not plan new features for the next few months. I will fix bugs if something breaks.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/overview-dark.png">
  <source media="(prefers-color-scheme: light)" srcset="docs/images/overview-light.png">
  <img alt="MCP Gateway Overview showing configured servers and running gateway status" src="docs/images/overview-dark.png">
</picture>

## Platform support

MCP Gateway runs on Apple silicon Macs with the arm64 architecture and macOS 14.0 or newer.
I have not tested it on macOS 14.0.
MCP Gateway does not support Linux or Windows.

## Install

Follow these steps to install MCP Gateway:

1. Download the signed, notarized DMG from [GitHub Releases](https://github.com/zaherg/mcp-gateway/releases).
2. Copy MCP Gateway to `/Applications` or another writable folder.
3. Open MCP Gateway.

## Quick start

Complete these steps to serve your first local MCP server:

1. In **Overview**, choose **Add server** to add a local stdio MCP server.
2. In **Settings**, select **Network & Security** and choose a private IPv4 address and a port.
3. If a server needs its own key, set **Server key** in the server dialog.
   Otherwise, the server uses the **Global bearer token**.
   On a fresh install, signed MCP Gateway builds generate this key and store it in the macOS Keychain.
4. Choose **Start gateway**.
5. On the server row, choose **Copy client configuration**.
6. Paste the JSON into your MCP client.

Each server gets its own Streamable HTTP endpoint, such as `http://192.168.1.120:8765/mcp/bear`.
Read [Getting started](docs/getting-started.md) for the full steps and field descriptions.

If an existing configuration file contains plaintext keys, open **Settings**, select **Network & Security**, and choose **Move keys to Keychain**.
The key values stay the same for your clients.
Read [Keys in Keychain](docs/configuration.md#keys-in-keychain) for migration details.

## Screenshots

| Settings (Preferences) | Network & Security |
| --- | --- |
| <picture><source media="(prefers-color-scheme: dark)" srcset="docs/images/settings-dark.png"><source media="(prefers-color-scheme: light)" srcset="docs/images/settings-light.png"><img alt="MCP Gateway Settings showing Preferences and Network & Security tabs with General, Appearance, and Language options" src="docs/images/settings-dark.png"></picture> | <picture><source media="(prefers-color-scheme: dark)" srcset="docs/images/settings-network-dark.png"><source media="(prefers-color-scheme: light)" srcset="docs/images/settings-network-light.png"><img alt="MCP Gateway Settings showing Network & Security tab with interface address, port, allowed client ranges, and global bearer token options" src="docs/images/settings-network-dark.png"></picture> |

| Diagnostic logs | Updates |
| --- | --- |
| <picture><source media="(prefers-color-scheme: dark)" srcset="docs/images/logs-dark.png"><source media="(prefers-color-scheme: light)" srcset="docs/images/logs-light.png"><img alt="MCP Gateway Diagnostic logs with filters, Follow Tail switch, and Clear logs icon" src="docs/images/logs-dark.png"></picture> | <picture><source media="(prefers-color-scheme: dark)" srcset="docs/images/updates-dark.png"><source media="(prefers-color-scheme: light)" srcset="docs/images/updates-light.png"><img alt="MCP Gateway Updates tab showing Check for Updates button and v1.3.1 release notes" src="docs/images/updates-dark.png"></picture> |

## Documentation

Read the guides in order below, or start from the [user guide index](docs/README.md):

- [Getting started](docs/getting-started.md): installation and first-server setup.
- [Using the app](docs/using-the-app.md): the window, drafts, appearance, language, menus, logs, and updates.
- [Servers](docs/servers.md): local commands, keys, and the Bear preset.
- [Connect a client](docs/clients.md): client setup and protocol compatibility.
- [Remote access](docs/remote-access.md): LAN, Tailscale, and WireGuard addresses.
- [Security](docs/security.md): gateway enforcement and safe sharing rules.
- [Configuration](docs/configuration.md): the configuration file, keys in the macOS Keychain, and environment variables.
- [Troubleshooting](docs/troubleshooting.md): status codes and common failures.

## Release notes

Read [CHANGELOG.md](CHANGELOG.md) for the changes in each release.

## Build and release

Use these guides to build or release MCP Gateway from source:

- [DEVELOPMENT.md](DEVELOPMENT.md): build, run, and check MCP Gateway from source.
- [RELEASING.md](RELEASING.md): create signed releases, test updates locally, and publish releases.
