# Changelog

## [0.0.5] - Draft (unreleased)

### Added

- Add a messenger-style workspace with a connections sidebar, editable slot
  names, session status, and a persistent activity timeline per connection.
- Preserve live sessions and file selections while switching slots. Save names,
  paired-device associations, and the last 50 transfer results locally; keep
  manual reconnection with fresh codes. Add collapsible mobile navigation.
- Add opt-in hosted device identities and saved contacts, with fresh mutual
  signatures bound to both connection fingerprints before remembered verification.
- Add contact removal and identity reset.
  Identity-enabled signaling uses v4; temporary v3 sessions remain available.
- Keep verified sessions open for “Send another file”, with separate acceptance
  and storage for each file.
- Preserve the previous memory download until the next file is accepted.
- Add bounded queues (32 files per side), sending in both directions, per-file
  progress and results, queue removal, and incoming-file decline.
- Add explicit Disconnect and live Send/Receive navigation. The initial receiver
  can use Send to add files without reconnecting. Disconnect
  aborts unfinished writes while preserving the last completed memory download.
- Document the hosted-first, serverless UX roadmap.
- Add shareable invitation links. Codes travel in the URL fragment, which is
  never sent to the host and is removed from the address bar on opening. An
  offer link opens a preview that suggests an idle connection (the one paired
  with the sender's device first) and fills in the code without answering. An
  answer link opened in the same browser connects the waiting sender tab;
  elsewhere it shows the answer to copy. **Share link** uses the Web Share API
  where available; **Copy link** and the bare code always remain.

### Changed

- Each connection now remembers its own device instead of picking from a global
  contact list. Opt in per connection; after manual fingerprint comparison,
  “Remember this device for …” (ticked by default) pairs the verified peer.
  A changed key is only replaced on explicit choice. Saved contacts are no
  longer read.
- Upgrade connection/session framing to v3 with per-file identifiers. Both peers
  must update; v2 codes are rejected before connection setup.
- Connection codes are compressed to roughly half their length (`HC1.` plus
  Base64url of deflated JSON). Each code states whether it is an offer or an
  answer and carries a reference shared by both, so a pasted offer in the
  answer field, or an answer to a different code, is rejected with a clear
  message while the live offer stays valid. Codes may be pasted as part of a
  link. Earlier 0.0.5 drafts' codes are rejected.
- New device identity private keys are non-extractable.
- Replace the receive-storage choice with a single **Accept file** button that
  treats every file size the same: stream to Downloads where supported, else
  use the native save picker, else buffer up to 64 MiB in memory and hand it
  to Downloads automatically on completion.

### Removed

- The downloadable single-file HTML app (`hellcon-local.html`), its
  **Download app for local use** link, and `file://` support. Serve the `dist/`
  build over HTTPS or open it on localhost instead.

## [0.0.4] - 2026-10-16

### Added

- Added streaming downloads for the hosted app using a same-origin service
  worker with bounded buffering. Verified real 120 MiB downloads in Chromium
  and Brave without the native file picker.
- Worker tests for byte counts, backpressure, cancellation, and single-use URLs,
  plus a browser check that verifies actual downloaded file contents.
- Guidance to use desktop Chrome for large files in the downloaded local version.

### Changed

- Removed the app-defined 64 GiB file-size cap for streamed and native disk
  transfers. Browser, filesystem, available storage, and exact byte-count limits
  still apply. The 64 MiB in-memory safety cap remains in place.
- Download receive buttons now show the incoming file size instead of a size cap.
- Streaming completion reports that bytes were handed to the browser; users
  should check Downloads for the final save result.
- Local `file://` copies remain independent of hosted helpers and use the native
  save picker or the in-memory option. Service-worker downloads are hosted-only.

## [0.0.3] - 2026-10-09

### Added

- A downloadable single-file HTML app that can be opened directly from disk,
  without the website host. Local copies can transfer files through WebRTC.
- A browser check that transfers a file between two `file://` copies.

### Changed

- Labeled the download "for local use" and documented that peers may still need
  internet access and reachable STUN or TURN servers.
- Disabled the host's managed TURN credential endpoint when running from a local
  file; manual TURN settings remain available.

## [0.0.2] - 2026-10-09

### Added

- Local coturn setup with temporary relay credentials issued per connection and
  browser checks for UDP and TCP relay paths.
- Automated axe accessibility checks in both transfer modes and during and
  after a file transfer.

### Changed

- Migrated the app, development scripts, and tests to TypeScript. TypeScript 6
  keeps Vue type checking and production builds working.
- Show managed relay details in read-only fields while a connection is active.
- Improved button contrast and focus visibility with an orange accent and
  slightly larger button text.
- Added a main landmark, skip link, accessible transfer-mode state, and a
  heading for fingerprint verification.

## [0.0.1] - 2026-10-09

### Added

- Mandatory full SHA-256 fingerprint confirmation by both peers before sharing
  file metadata or contents.
- Receiver acceptance and direct-to-disk saving in supported browsers.
- Optional TURN relaying, requiring explicit opt-in from both peers. Consent
  clears after a connection completes, fails, or is reset or cancelled.
- Protocol regression tests and Chromium, Brave, and Firefox integration checks.

### Changed

- Enforced message validation, exact file sizes, and bounded buffering.
- Limited memory downloads to 64 MiB and direct-to-disk transfers to 64 GiB.
- Report transfer completion only after receiver acknowledgment.
- Updated dependencies, including the fix for the `source-map-js` advisory.
- Clarified encryption, hosting trust, connection-code privacy, and deployment
  requirements.

### Fixed

- Reset failing to restore the ready state.
- Invalid answers unnecessarily destroying valid connection offers.
- Connections and unfinished disk writes surviving cancellation or tab changes.
- Completed Firefox downloads disappearing when Brave disconnected.
- Excess data, duplicate metadata, and malformed messages corrupting transfers
  or causing unbounded memory growth.
- ICE gathering silently returning incomplete connection information, and
  stalled transfers waiting indefinitely.

### Compatibility

- Introduced signaling and transfer protocol v2. Both peers must use the updated
  app; connection codes from earlier versions are no longer accepted.
- Files larger than 64 MiB require a receiving browser with direct-to-disk
  saving support.
