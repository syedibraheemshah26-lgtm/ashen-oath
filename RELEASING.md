# Releasing & self-updates

Every installed copy of Ashen Oath checks one **public GitHub Releases feed** for a newer version:

| Where the game runs | What happens when a newer release exists |
| --- | --- |
| Desktop exe (Windows, portable) | The new exe is downloaded in the background while a start-up screen shows the live download progress. When it is done the screen offers **Restart & update** (or **Later**); the menu banner keeps showing the state. If the player just quits, the exe is swapped silently and the next launch is already the new version. |
| Android app (APK) | The APK starts downloading on its own behind a start-up screen with a live progress bar, and Android's installer opens ("Install update?") as soon as it is verified. The first time, Android asks to allow "install unknown apps" for Ashen Oath; the start-up screen then offers **Try again**. |
| Browser (dev server / PC joining a LAN host) | No update needed — the page is always the latest build. The banner just links to the release. |

Nothing secret is used by the client: the repo and its releases are **public**, so there is no token
in the exe or APK to leak.

## One-time setup

1. Create a **public** GitHub repository and push this project to it.
   `android/` is part of the repo on purpose (the workflow builds the APK from it); build folders
   are excluded by `.gitignore`.
2. Point the game at the repo (writes `release.config.json`):
   ```
   npm run set-version -- 0.2.0 --repo <owner>/<repo>
   ```
3. Keep `build/ashen-oath.keystore` and `android/keystore.properties` in the repo. They are the
   APK signing key: Android only installs an update over an existing app when both are signed with
   the same key, so the local build and the CI build must both use it. (It is a hobby-app key, not
   a secret vault — anyone with the repo can sign an APK as "Ashen Oath". That is the trade for
   letting CI build the APK for you. If that bothers you, build the APK locally with
   `npm run dist:apk` and upload it to the release by hand; `android/keystore.properties` can
   then stay off GitHub.)

## Every release

1. Bump the version (updates `package.json`, the Android `versionName`, and bumps `versionCode`):
   ```
   npm run set-version -- 0.2.1
   ```
2. Commit and push, then tag and push the tag:
   ```
   git add -A
   git commit -m "v0.2.1"
   git tag v0.2.1
   git push
   git push origin v0.2.1
   ```
3. GitHub Actions (`.github/workflows/release.yml`) builds `Ashen-Oath-Portable.exe` and
   `Ashen-Oath.apk` and publishes the release. Nothing else to do.
4. Players get the update on the next start (or within 6 hours while the game stays open).

## Building by hand (no GitHub Actions)

```
npm run dist        # -> Ashen Oath.exe        (also release-build-v<version>/Ashen-Oath-Portable.exe)
npm run dist:apk    # -> Ashen-Oath.apk
```

Then create a release on GitHub tagged `v<version>` and attach both files with those exact names
(`Ashen-Oath-Portable.exe`, `Ashen-Oath.apk`) — the updater looks them up by name. The release
tag must be higher than the version the player already has.

The Android build needs JDK 21 and the Android SDK (platform 35, build-tools 35). On this machine
`npm run dist:apk` finds them in `E:\AndroidDev`; on another machine set `JAVA_HOME` /
`ANDROID_HOME`.

## How the pieces fit

- `release.config.json` — `githubRepo` (owner/name), asset file names.
- `src/update.ts` - version compare, `/releases/latest` lookup, Android + browser flow (Android auto-starts the download and mirrors the plugin's live progress).
- `index.html` / `src/main.ts` (`#boot-update`, `renderBootGate`) - the start-up update gate: title, live progress bar, percentage, Restart & update / Try again / Later. The installed version is printed in the menu brand and footer.
- `electron/updater.js` — desktop download, checksum check, exe swap, silent apply on quit.
- `electron/preload.cjs` — `window.AshenOathUpdater` bridge used by `src/update.ts`.
- `android/.../UpdaterPlugin.java` — downloads the APK and opens the system installer.
- `scripts/set-version.mjs`, `scripts/dist.mjs`, `scripts/build-apk.mjs`, `.github/workflows/release.yml`.
