# TODO

## Ideas

- Unstick a wrong salt: while a tracker share or search runs, the salt is locked, and a receiver
  told "Check the code and the salt" can't change it for up to 6 minutes. The receiver doesn't need
  the lock: like the code field, the salt could stay editable and count from the next Receive
  (`saltLocked` only for `side === 'send'`). The sender does, the code shown must match the salt
  shown: a Stop button next to the valid code would end the share, unlock the salt and also let a
  share be withdrawn early. Changing the salt itself shouldn't end a share, a stray click would.

- Resume interrupted transfers: the receiver already reports how much the download manager has
  read (`{ read }`), which is where a new connection could continue. The browser can't append to a
  finished or failed download though, so a resume would have to start a new one.

- Keep user settings again: for now every reload starts from the defaults, the server lists and the
  own salt too. Open which ones to keep, and how a kept one that differs from the other side's would
  show, instead of silently breaking a share.

- Version the protocol for 1.0: put a version into the key derivation, e.g. `hellcon/1 <salt>` as
  the PBKDF2 salt in `secrets`. Until then any change to it silently breaks sharing between
  deployments on different versions, the receiver only sees "No sender with this code". Open how a
  mismatch would be reported, e.g. by trying the previous version's swarm too.

## Open observations

- Firefox ignores an errored service worker response stream: when the sender vanishes, the receiver
  logs "download failed: connection lost", but the download stays "in progress" until the user
  cancels it. Closing the stream instead is worse, Firefox then reports the truncated file as
  complete despite `Content-Length`. Chromium fails the download, but only once the connection
  counts as failed (~16 s), because its data channel never fires `close` for a vanished peer.

- Firefox also saves a truncated file as complete when it stops the service worker in the middle of
  a download (after 30 s without events). The receiver's pings (`KEEPALIVE`) prevent that, covered by
  `large: firefox survives a 40 s stall`. A browser that stops it anyway would still never show
  "download complete" or "delivered", only its download manager would be wrong.

- `large: firefox sends 2.5 GiB` hit the 5 minute timeout once (first run after the normal suite),
  not reproduced in 3 runs since. The report was lost; the attached logs will show the cause if it
  happens again.

- Small downloads (empty, one byte) were sometimes never saved, though the worker reported them
  finished and both sides logged success: the browser can read the whole response before it hands
  the navigation to its download manager, and removing the frame before that cancels it. Without a
  delay `boundary: … sends an empty file` failed 8 of 10 runs, the one byte file 4 of 10. The
  workaround `DOWNLOAD_GRACE` keeps the download's frame 1 s after finished. No event tells when the
  browser took the download, so the 1 s is empirical: `boundary: … keeps a finished download's frame
  for DOWNLOAD_GRACE` covers the retention, not the browser's timing. A small download that goes
  missing again means it's too short.
