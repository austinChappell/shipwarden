# Releasing ShipWarden

## Make a release

### On your Mac (no GitHub Actions minutes)

```sh
npm run release            # patch
npm run release:minor
npm run release:major
npm run release:dry        # build only: no tag and no release
```

`scripts/release-local.sh` does the same steps as the workflow below. It builds `origin/main` in a temporary
worktree, so your checkout does not change. Before it starts, it checks these items:

- The Mac has Apple silicon, Node 24 or higher, a signed-in GitHub CLI (`gh auth login`), and Docker that runs. The
  runtime packages for SSH hosts build in Docker (see [The runtime packages for SSH hosts](#the-runtime-packages-for-ssh-hosts)).
- The keychain has the Developer ID Application certificate that `build.mac.identity` names. Without it, the script
  stops. The release does not use an ad-hoc signature.

To notarize, store the App Store Connect API key in the keychain one time:

```sh
xcrun notarytool store-credentials shipwarden-notary \
  --key ~/path/AuthKey_XXXX.p8 --key-id XXXX --issuer xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx
```

Then set `APPLE_KEYCHAIN_PROFILE=shipwarden-notary` (for example, in your shell profile). The script also accepts
`APPLE_API_KEY`, `APPLE_API_KEY_ID`, and `APPLE_API_ISSUER` (see Notarization). Without these values, the script
shows a warning and the build is not notarized.

### On GitHub

Run the **Release** workflow in GitHub › Actions, or run this command:

```sh
gh workflow run release.yml -f bump=patch   # or minor, or major
```

The workflow does these steps:

1. It finds the next version: the newest `v*` tag (or `package.json`, when it is higher), with the patch, minor or major
   part increased (`scripts/next-version.mjs`).
2. It builds and tests the runtime packages for SSH hosts on two Linux runners (`host-runtime.yml`). See
   [The runtime packages for SSH hosts](#the-runtime-packages-for-ssh-hosts).
3. It installs the dependencies, and runs the typecheck and the tests.
4. It writes the release notes from the commit subjects since the last `v*` tag (`scripts/release-notes.mjs`).
5. It builds the app: a DMG and a zip for Apple silicon (arm64).
6. It writes `shipwarden-update.json` (`scripts/update-manifest.mjs`). The file has the version, and the size and
   SHA-256 of the zip. It also has the size, SHA-256 and build ID of each runtime package.
7. It commits "Release vX.Y.Z" in the build only, tags that commit, and pushes only the tag. The workflow does not push
   to `main`, so a push to `main` during the build does not stop the release. `package.json` on `main` keeps an older
   version. The tags have the released versions.
8. It publishes the GitHub release with the notes, the DMG, the zip, the two runtime packages, and the manifest.

## The runtime packages for SSH hosts

A remote worktree runs on a Linux host with the ShipWarden runtime (`docs/ssh-hosts-design.md`, section 4). Each
release has one package for each CPU type:

- `shipwarden-runtime-<version>-linux-x64.tar.gz`
- `shipwarden-runtime-<version>-linux-arm64.tar.gz`

The DMG does not contain them. The app downloads the package from the release when the user adds a host.

A package has this content:

```text
shipwarden-runtime-<version>-linux-<arch>/
  bin/node                  the official Node binary of scripts/host-runtime/versions.sh
  bin/swr                   a sh script that starts runtime.js with bin/node
  runtime.js                the runtime bundle (npm run build:runtime)
  node_modules/node-pty/    lib/ and build/Release/pty.node for this CPU type
  licenses/node.txt         the license of Node
  manifest.json             the version, the build ID, the Node version, the protocol, and the SHA-256 of each file
```

`scripts/host-runtime/package.sh` makes the packages. CI runs it for each pull request, and the release runs it for the
new version. It does these steps for each CPU type:

1. It builds `out/host-runtime/runtime.js` with `host-runtime.vite.config.ts`. The file contains all the code except
   node-pty.
2. It downloads the Node of `versions.sh` and checks its SHA-256 against the pinned value.
3. It builds `pty.node` in an `almalinux:8` container (glibc 2.28) against the headers of the same Node version. Then it
   runs a smoke test: node-pty starts `sh -c 'echo ok'`. The addon loads on Debian 10, Ubuntu 20.04, RHEL 8, and newer
   systems.
4. It packs the files (`scripts/host-runtime/pack.mjs`). The build ID is the SHA-256 of `runtime.js` and `pty.node`.
5. It tests the package in a clean `almalinux:8` container. The test checks the SHA-256 of each file, runs the node-pty
   smoke test with `bin/node`, and starts `bin/swr daemon`.

In CI, `x64` builds on `ubuntu-24.04` and `arm64` builds on `ubuntu-24.04-arm`. On a Mac, Docker builds `x64` with
emulation, so the first build takes a few minutes.

To use a new Node version, change `NODE_VERSION` and the two SHA-256 values in `scripts/host-runtime/versions.sh`. The
values are in `https://nodejs.org/dist/v<version>/SHASUMS256.txt`.

### In development

`npm run dev` needs the packages only for remote hosts. A development build does not download a package. It installs
the package of `dist/host-runtime/` on a host, so the host gets the runtime code of the checkout. To make the package of
one CPU type, run `npm run runtime:package -- arm64` (or `x64`). After a change to the runtime, run the script again and
check the host again.

The package script builds the linux `pty.node` when the cache does not have it. To build only `pty.node` one time:

```sh
npm run runtime:pty              # both CPU types
npm run runtime:pty -- arm64     # one CPU type
```

The script builds `pty.node` in Docker and keeps it in `~/.cache/shipwarden/host-runtime/pty/`. The next runs use the
cache. To make a complete package, run `npm run runtime:package` (the packages go to `dist/host-runtime/`). Set
`SHIPWARDEN_RUNTIME_CACHE` to use another cache folder.

`npm run test:remote` installs the package of `dist/host-runtime/` on the Docker test hosts. Make the package of the CPU
type of Docker first, for example `npm run runtime:package -- arm64` on an Apple silicon Mac.

## How the app updates

- The installed app reads the latest GitHub release when it starts, and then every 4 hours. Settings › About has
  "Check for updates".
- A release that is newer than the app shows a notice in the corner of the window, with the release notes.
  "Release notes" shows the notes of each release since the installed version, newest first. Each release is a
  section that opens and closes. "Update and restart" downloads the zip and checks its size and SHA-256 against the
  manifest.
- The app unpacks the zip next to itself, and checks the version and the code signature of the new app. A helper
  script waits until the app quits, replaces `ShipWarden.app`, and opens the new app. When the replacement fails,
  the helper puts the old app back.
- The terminals and agents continue to run in the PTY host during the update.
- With a GitHub token (from `gh auth token`), the app can read the releases of a private repository. A public
  repository works without a token.
- The app in development (`npm run dev`) can check, but it does not install.

## Code signing

Without signing secrets, the build has an ad-hoc signature. The app works, but macOS treats each version as a new
app: it can ask again for keychain access (the secrets of the task managers) and for notification permission.

The builds use a Developer ID Application certificate. Only this type of certificate allows notarization. An
Apple Development or an Apple Distribution certificate does not. The Account Holder of a paid Apple Developer
Program membership makes the certificate in Xcode › Settings › Accounts › Manage Certificates, or at
developer.apple.com › Certificates.

To sign the builds, add two repository secrets in GitHub › Settings › Secrets and variables › Actions:

1. In Keychain Access, find the Developer ID Application certificate under My Certificates. It must be the
   certificate that `build.mac.identity` in `package.json` names.
2. Export the certificate with its private key as a `.p12` file, and choose a password.
3. Add these secrets:
   - `MAC_CERTIFICATE_P12`: `base64 -i certificate.p12 | gh secret set MAC_CERTIFICATE_P12`
   - `MAC_CERTIFICATE_PASSWORD`: `gh secret set MAC_CERTIFICATE_PASSWORD` (it asks for the password)
4. Keep a copy of the `.p12` file in a password manager. Then delete the file.

## Notarization

Apple checks a notarized app for malware and gives it a ticket. The workflow staples the ticket to the app. Then a
DMG from a release opens without a Gatekeeper warning.

To notarize the builds, make an App Store Connect API key, and add three more repository secrets:

1. In App Store Connect › Users and Access › Integrations › App Store Connect API, make a team key with the
   Developer role. Use the same team as the certificate.
2. Download the `.p8` file. Apple lets you download it only one time.
3. Add these secrets:
   - `APPLE_API_KEY_P8`: `base64 -i AuthKey_XXXX.p8 | gh secret set APPLE_API_KEY_P8`
   - `APPLE_API_KEY_ID`: the Key ID of the key
   - `APPLE_API_ISSUER`: the Issuer ID at the top of the keys page
4. Keep a copy of the `.p8` file in a password manager. Then delete the file.

The workflow notarizes only when all five secrets are present. Without the three notarization secrets, the build is
signed but not notarized, and the workflow shows a warning. When the workflow notarizes, it also checks the ticket
with `xcrun stapler validate` and `spctl`. If a check fails, the release stops.

To make a notarized build on your Mac, set the same values and run `npm run dist`:

```sh
export APPLE_API_KEY=~/path/AuthKey_XXXX.p8   # the path of the file, not base64
export APPLE_API_KEY_ID=XXXX
export APPLE_API_ISSUER=xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx
npm run dist
```

A build without notarization needs a right-click › Open on the first start, or
`xattr -dr com.apple.quarantine /Applications/ShipWarden.app`. The in-app updates do not need this, because the app
downloads them itself.

The app uses the hardened runtime, with the entitlements in `build/entitlements.mac.plist`. Notarization requires the
hardened runtime. Electron needs `allow-jit` and `allow-unsigned-executable-memory`. node-pty and the native
TypeScript binary need `disable-library-validation`.
