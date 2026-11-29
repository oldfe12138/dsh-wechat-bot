# Third-party notices

This package redistributes the following third-party code.

## openclaw-weixin (vendored subset)

- Upstream: `@tencent-weixin/openclaw-weixin` 2.4.10, https://github.com/Tencent/openclaw-weixin
- License: MIT
- Location: `vendor/openclaw-weixin/`
- What was vendored: the iLink Bot API client (`api/`), QR login and credential helpers
  (`auth/`), the AES-128-ECB media layer and CDN upload/download (`cdn/`, `media/`),
  messaging helpers (`messaging/`), the poll-cursor store (`storage/`) and logging
  utilities (`util/`).
- What was changed: imports of `openclaw/plugin-sdk` and one intra-package media-label
  helper are redirected to the local `openclaw-shim.js`, so the subset runs without the
  OpenClaw host. No protocol behaviour was modified.

The upstream MIT license text is reproduced at `vendor/openclaw-weixin/LICENSE`.

## qrcode-terminal

- Upstream: https://github.com/gtanner/qrcode-terminal
- License: Apache-2.0
- Used only by `bin/login.mjs` to print a pairing QR code in a terminal; it is a runtime
  dependency, not vendored.

## qrcode

- Upstream: https://github.com/soldair/node-qrcode
- License: MIT
- Used by `src/pairing.js` to render the pairing QR into a PNG for `/wechat-pair`, so a
  plugin installed from the market can be paired without a shell. Runtime dependency, not
  vendored.
