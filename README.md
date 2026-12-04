# MythicLogs Desktop Uploader

Official open-source Windows desktop companion for [MythicLogs](https://mythiclogs.com) — a real-time World of Warcraft combat log uploader and live encounter streamer.

## Download

Download the latest Windows 64-bit installer directly from GitHub Releases:

- **Latest Installer**: [`MythicLogs-Uploader-Setup.exe`](https://github.com/MythicGamers/MythicLogs-Uploader/releases/latest/download/MythicLogs-Uploader-Setup.exe)
- **All Releases & Checksums**: [Releases](https://github.com/MythicGamers/MythicLogs-Uploader/releases)

## Key Features

- **Read-Only Combat Log Watcher**: Tails `WoWCombatLog.txt` without injecting DLLs, reading game memory, or interacting with `Wow.exe` (100% Blizzard ToS compliant).
- **Pull-by-Pull Live Streaming**: Automatically parses encounters (including Boss & Add Aggro/Taunt timelines, Omnium Folio runes, and multi-phase `P1`/`P2`/`P3` wipes) and streams them to [mythiclogs.com](https://mythiclogs.com).
- **Automated Log Splitting**: Archives processed combat logs into timestamped folders to prevent WoW disk-write stutter.
- **OS-Encrypted Credentials**: Battle.net uploader tokens are encrypted at rest via Windows DPAPI (`safeStorage`).
- **Raid-Safe Auto-Updater**: Checks GitHub Releases in the background and prompts to **Restart & Install** between pulls.

## Building from Source

```bash
npm ci
npm run dist
```

The NSIS installer (`MythicLogs-Uploader-Setup.exe`), `.blockmap`, and `latest.yml` are output to `dist-installer/`.

## Privacy Policy

This program does **not** collect telemetry, tracking analytics, or unrelated system data. It only reads the World of Warcraft combat log file explicitly selected by the user and transmits parsed encounter summaries to `https://mythiclogs.com` over HTTPS when the user initiates an upload or enables Live Auto-Logging. Battle.net authentication tokens are stored locally on the user's machine encrypted via Windows DPAPI.

## Code Signing Policy

Free code signing provided by [SignPath.io](https://signpath.io), certificate by [SignPath Foundation](https://signpath.org).

### Team Roles

- **Committers & Reviewers**: `@Athliara` (MythicGamers Maintainer)
- **Approvers**: `@Athliara` (MythicGamers Maintainer)

### Signing Scope

- Only official release artifacts built directly from this repository on GitHub-hosted runners (`windows-latest`) from tagged commits (`v*`) are submitted for code signing.
- Pull requests, forks, and non-release branches are never signed.

## License

Licensed under the [MIT License](LICENSE).
