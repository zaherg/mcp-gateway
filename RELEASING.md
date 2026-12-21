# Releasing

This guide covers signed, notarized macOS arm64 releases, the changelog and local update testing.
To build and run from source, see [DEVELOPMENT.md](DEVELOPMENT.md).
Run every command from the repository root.

## Prerequisites

- Everything in the [development prerequisites](DEVELOPMENT.md#prerequisites), with dependencies installed by `bun install`.
- `notarytool` and `stapler` from the Xcode Command Line Tools.
- `gh`, signed in with access to `zaherg/mcp-gateway`.
- A **Developer ID Application** certificate and its private key in Keychain.
  `security find-identity -v -p codesigning` must list exactly one such identity.
- Notarization credentials from the same Apple Developer team as the certificate:
  - `APPLE_ID`: the Apple Account email.
  - `APPLE_TEAM_ID`: the 10-character team ID.
  - `APPLE_APP_PASSWORD`: an app-specific password for that account.
- Optional `APPLE_KEYCHAIN_PROFILE` is a `notarytool` Keychain profile name.
  `scripts/verify-release.ts` uses it to query notarization history without putting `APPLE_APP_PASSWORD` on the command line.

Set the three values as environment variables or in a private `.env` file; exported variables win.
This command creates `.env` from the example and never overwrites an existing file:

```sh
[ -e .env ] || (umask 077; cp .env.example .env)
```

Never commit or share `.env` or the credentials.

## Release

1. Commit the work, with commit subjects written as described in [Changelog](#changelog).
2. Set `version` in `package.json` and commit it.
3. Run `bun run changelog` to fill the Unreleased section from the commits since the last tag.
   Skip this step if you wrote that section by hand, because it replaces the section.
4. Run `bun run changelog --tag <version>` to move the entries under a dated heading, then commit `CHANGELOG.md`.
5. Push the branch.
6. Run `bun run release:all`.

Do not create or push the tag yourself; `release:all` refuses an existing tag and creates it when it publishes.

### What `release:all` does

It stops at the first failure, and nothing is uploaded before verification passes.

1. **Preflight.**
   It requires a macOS arm64 host, `MCP_GATEWAY_TEST_FEED` unset, a clean working tree, `HEAD` on a remote branch, a signed-in `gh` and a dated `CHANGELOG.md` section for the version.
   It refuses a version whose tag exists locally or on any remote, or whose release already exists.
2. **Build** with `bun run release`, which signs, notarizes and enables delta update patch generation (`generatePatch: true`) into `build/v<version>/` and `artifacts/v<version>/`.
3. **Verify** with `bun scripts/verify-release.ts`: signatures, notarization tickets, Gatekeeper, embedded metadata (`identifier`, `channel`, `hash`, `version`, `baseUrl`) across wrapper, DMG app and payload, manifests, archive and DMG.
   The verifier refuses `SIGN_VERIFY_SKIP`, requires all 11 production signature, ticket and Gatekeeper checks to pass with exit code `0`, and fails if Apple notarization credentials are only partially configured.
   It queries `notarytool history` only when `APPLE_KEYCHAIN_PROFILE` is set.
   Without `APPLE_KEYCHAIN_PROFILE`, it prints a skip notice and writes `notarizationHistorySkipped` to `release-verification.json`.
   All 11 signature, ticket, and Gatekeeper checks still run in both cases.
4. **Publish** with `gh release create`, adding `SHA256SUMS` to the release artifacts.
   It first checks again that the working tree is clean and `HEAD` is still the preflight commit, and refuses to publish otherwise; an edit made and undone during the build is not detected.
   The release targets the built commit, so the tag lands there, and its notes are the version's `CHANGELOG.md` section.
5. **Read back** the release and download every file from `releases/latest/download` over HTTPS (TLS 1.2+ with per-file size limits), verify `stable-macos-arm64-update-v2.json` metadata and compare each file with `SHA256SUMS`.
   Logged URLs and errors redact credentials and query strings.
   A failure here says the release IS published; inspect it on GitHub instead of publishing again.

### When a step fails

The Electrobun signing step writes a redacted (`0600`) log to `.cache/build-stable.log` (or `.cache/build-stable-test.log` for test builds), stripping Apple credentials and signing identity lines.
A build refuses output folders that are not empty, and kept artifacts must never be deleted to make room.
To build the same version again, set `MCP_GATEWAY_BUILD_ROOT` and `MCP_GATEWAY_ARTIFACTS_DIR` to new project-relative folders; every step reads the same values.
Builds share intermediate files, so run only one build per checkout at a time.

### Release files

- `macos-arm64-MCPGateway.dmg`: the installer for manual installs.
- `stable-macos-arm64-update.json`: the legacy update manifest.
- `stable-macos-arm64-update-v2.json`: the manifest with the expanded archive's digest and size, which Electrobun uses.
- `stable-macos-arm64-MCPGateway.app.tar.zst`: the update payload.
- `SHA256SUMS`: checksums of the published files above.

The verifier also writes `release-verification.json` to the artifacts folder, or to `MCP_GATEWAY_VERIFICATION_OUTPUT` when set.
It is local evidence and is not published.

To try a candidate, open its DMG, for example `open artifacts/v<version>/macos-arm64-MCPGateway.dmg`, and copy the app to a writable location before you open it.
The DMG holds an installer wrapper that replaces itself on first launch.

### Updates

Production builds use the fixed feed `https://github.com/zaherg/mcp-gateway/releases/latest/download`; only `release:test` builds use another feed.
Before restarting to apply an update, the updater verifies the v2 manifest metadata when present, resolves the staged `.app` bundle inside Electrobun's staging directory, checks it with `codesign --verify --deep --strict`, and requires its Apple `TeamIdentifier` to match the installed app.
Version `0.3.0` has no updater and must be upgraded by hand with the DMG.
Passing the verifier does not prove that in-app updates work; rehearse them with signed test builds as described in [Testing updates](#testing-updates).

## Testing updates

To rehearse an in-app update with signed, non-notarized test builds (`MCP Gateway Dev.app`, identifier `dev.srvr.mcpgateway.test`, default port `8766`, Keychain service `MCP Gateway APP Test`):

1. Build a signed test release pointing at an HTTPS (or loopback HTTP) feed without a trailing slash:

   ```sh
   MCP_GATEWAY_TEST_FEED=https://example.com/mcp-gateway/test/stable bun run release:test
   ```

   Outputs land in `build/test-v<version>/` and `artifacts/test-v<version>/`.
2. Verify signatures, manifests and embedded metadata for the test build:

   ```sh
   bun scripts/verify-release.ts --identifier dev.srvr.mcpgateway.test --feed "$MCP_GATEWAY_TEST_FEED"
   ```

3. Optionally publish the update artifacts to an S3 `rclone` remote with `MCP_GATEWAY_TEST_FEED`, `MCP_GATEWAY_TEST_FEED_REMOTE` and `MCP_GATEWAY_TEST_FEED_S3_PATH` set:

   ```sh
   bun scripts/publish-test-feed.ts artifacts/test-v<version>
   ```

   Remove the test feed files afterwards with `bun scripts/publish-test-feed.ts --cleanup`.

## Changelog

`CHANGELOG.md` follows [Keep a Changelog 1.0.0](https://keepachangelog.com/en/1.0.0/).
[git-cliff](https://git-cliff.org), a pinned development dependency, generates it from the commits with the rules in `cliff.toml`.

Write commit subjects as `<type>: <summary>`, because the subject becomes the changelog line:

| Type | Section |
| --- | --- |
| `feat` | Added |
| `fix` | Fixed |
| `deprecat` | Deprecated |
| `remove`, `revert` | Removed |
| `security` | Security |
| `wip`, `docs`, `doc`, `chore`, `test`, `ci`, `build`, `style`, merge commits | Left out |
| Anything else | Changed |

Subjects beginning with the word `wip` are left out regardless of case, including bare `wip` and scoped forms such as `wip(ui):`.
The first match wins, so a `fix:` for a vulnerability lands under Fixed.
A `!` after the type, such as `feat!:`, marks the line as **Breaking:**.

- `bun run changelog` replaces the Unreleased section with entries generated from the commits since the last tag, so hand edits to that section are lost.
- `bun run changelog --tag <version>` requires the version in `package.json`.
  It moves the Unreleased entries under `## [<version>] - <date>`, opens a new Unreleased section and updates the version links.

## First real update

No test of the live GitHub update path is recorded.
Before relying on it, start an installed earlier release against the real feed and watch it update to the new one.
