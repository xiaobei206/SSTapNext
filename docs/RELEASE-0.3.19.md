# SSTap Next 0.3.19 — Audit remediation candidate

Status: **candidate only; not released**.

## Scope

This candidate addresses the Gemini audit findings against 0.3.18 across TUN recovery and shutdown, elevated Agent config validation, ICMP/download speed tests, proxy URI parsing, traffic polling, rule-library updates, main-process state changes, and renderer status/selection.

## Changes included

- TUN recovery catches inspection failures and falls back to authenticated stop-signal handling; an empty adapter list can qualify only when the dual-source inspection and process checks all succeed.
- TUN heartbeat and stop signals use temporary-file replacement. Startup failure no longer removes a potentially live elevated session just because a short wait expired; an unconfirmed Agent keeps a fail-closed cleanup lock. Disconnect wait now matches the 45-second shutdown budget.
- ICMP parsing counts reply lines instead of summary RTT fields and estimates packet loss from both explicit and parenthesized percentage labels.
- Hysteria2/Trojan colon-delimited credentials are preserved; unsupported legacy Shadowsocks plugin parameters are rejected.
- SOCKS5 HTTPS connect callbacks settle only once; truncated/aborted downloads fail promptly; traffic monitor stop is serialized and aborts stale polling.
- Rule ZIP duplicate entries are rejected; final redirect URLs must stay HTTPS; invalid pre-existing rule versions are not reused merely because a directory exists; temporary pointer files are cleaned up.
- The elevated Agent rejects duplicate JSON properties, constrains local/remote rule sets and DNS servers, handles transient stop-signal reads, and fixes diagnostic adapter-removal checks.
- Main-process URL validation, file-replacement retry, active-node delete protections, post-await race checks, quit-time save draining, UI stale selections, safe URL display and TUN status indicators are hardened.
- App/package-lock/Agent/build-banner versions are synchronized to 0.3.19. Tests are excluded from the packaged runtime.

## Automated verification

Run on Windows 10/11 with Node.js 22+ and .NET 10 SDK:

```powershell
npm.cmd run verify:lock
npm.cmd test
.\scripts\Build-Windows.ps1
```

CI must pass before merge. The Windows acceptance checklist in `docs/WINDOWS-ACCEPTANCE.md` remains mandatory for TUN routing/DNS ownership, UAC cancellation, repeated connect/disconnect, Agent crash recovery, and adapter release.

## Release gate

- [ ] GitHub Actions all green on the exact PR head SHA.
- [ ] Gemini or another independent reviewer has checked the complete resulting patch, especially the elevated Agent's config allowlist and Windows file replacement behavior.
- [ ] Windows build and installer artifact verified.
- [ ] Live Windows TUN acceptance completed with default routes and physical adapter DNS unchanged after disconnect.
- [ ] Only after all gates pass: merge, tag `v0.3.19`, and publish release assets.
