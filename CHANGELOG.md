# Changelog

All notable changes to this project. The format loosely follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the version follows
semver: the plugin targets DSH `0.2.x`, so a `0.x` minor may add commands but
never silently changes what an existing command means.

## [0.7.9] — unreleased

### Added

- `/list` now shows the whole workspace instead of the chat's own lines: every top-level DSH session whose folder is the chat's workspace, newest first, with the session this chat is on marked `▶`, named with the host's title and its turn count and age. Subagent sessions and forked children are left out (they are a tool call's private history, not a line a human picks), and the sessions this chat used from another folder are appended under 「其它目录里本聊天用过的会话」 so a `/ws` switch never hides an old line. The catalog comes from `ctx.sessionQuery` (`listSessions` plus `readTitleSnapshots` for sessions the projection cache cannot name); a host without a session query falls back to the chat's own record, so `/list` degrades instead of breaking. `/use`, `/forget` and the new `/rm` all read the same list, so a number always means the same session in every command.
- `/rm <n>` deletes a session: the host archives it (`ctx.workspaceController.archiveSession`, which stops a running turn and hides it from the desktop sidebar) and the chat forgets the line and remembers the deletion (`removed` in the record), so the workspace catalog cannot list it again. The session file stays on disk — DSH has no physical delete — and the reply says so.
- `/rmws` deletes this chat's workspace registration (with a `/rmws yes` confirmation; a bare `/rmws` only explains what would happen). Only the registration goes: the folder, the files and every session stay on disk, exactly like removing a project in the GUI. The chat falls back to the host default, its next message opens a fresh session there, and the old sessions remain reachable through `/list` and `/use`.

### Fixed

- `/list` counted one line for a chat that had used seven. The record keeps the current session plus a list of past ones, and every write replaces that list wholesale: re-pairing on 2026-12-02 rebuilt the record from scratch (`created session 7b898f61…`), and `clearSession`/`linesFor` pruned any line they could not prove held a conversation — so the six sessions of 2026-11-29 vanished from the phone even though their session files, titles and turn counts were still on disk. The mapping cannot be rebuilt from those files alone (nothing in a session says which chat it belonged to), so the plugin now writes it down twice: every turn appends to `lines.jsonl` under the state root (`src/state/line-journal.js`, never rewritten, so one bad write cannot take history with it), and a recovery pass re-reads the plugin's own logs (`created session X for conversation Y`, including the ones left in `dsh-wechat.bak-*` installs — early builds logged under `message`, later ones under `msg`, both are read) plus the legacy `wechat-<conversation>-<suffix>` folders under `~/.dsh/sessions`. `linesFor` merges those with the record, `clearSession` stores the merged list instead of pruning it, and a recovered line is listed only after the host cache confirms it holds a conversation. `/forget` now writes a tombstone (`forgotten` in the record) so a removed line cannot come back from the journal, and `test/line-journal.test.js` pins the log recovery, the session-folder recovery, the journal recovery, the tombstone and the workspace switch.
- A state record that only remembered deletions (`removed`/`forgotten`) was dropped on read, so a deleted session or workspace registration came back on the next `/list`. `loadConversations` keeps such a record now, and `test/session-bridge.test.js` pins that a deleted session is not resurrected by the workspace catalog.

## [0.7.7] — unreleased

### Fixed

- The first `/list` of a backfilled line dropped its age: `#nameLine` merged the cached title and turn count but not `at`, so the row read `Greeting（9 轮）` and only the *next* call had a timestamp. All three are merged now, the turn count is printed for the current line too, and `test/commands.test.js` pins the `5 轮 · 3 分钟前` shape.

## [0.7.6] — unreleased

### Fixed

- A backfilled line now carries the session's real last-activity time. `noteLine` accepted only a turn delta, so a title recovered from the host cache was stamped with the moment the backfill ran — `/list` said 「刚刚」 for a chat last used yesterday. `noteLine` takes `at` now and `lineMetaFor` passes the cached `lastPromptAt`.

## [0.7.5] — unreleased

### Fixed

- `/use` and `/forget` now name a line recorded by an older build too. Both answered with the raw session id because only `/list` consulted the host cache; the naming step is one shared helper (`#nameLine` in `src/bridge/commands.js`), so any command that quotes a line gets the title.

## [0.7.4] — unreleased

### Fixed

- `/list` printed session ids, because `linesFor` only ever kept an id; the chat had no idea what 「session-7b898f61…」 was, and a chat that had switched workspace or opened `/new` a few times also listed *empty* sessions — `/new` and `/ws` pushed the previous session into `lines` even when nothing had ever been said in it, so the count drifted from what the user could see. Lines now carry DSH's own title plus a turn count and a timestamp (`noteLine` in `src/state/conversations.js`, fed by `sessionTitle.get()` in `src/bridge/session-bridge.js`), `/list` renders `1. ▶ 标题（9 轮 · 3 分钟前）`, and a line is only kept once it holds a conversation — `holdsLine` also consults DSH's projection cache so a session the desktop GUI used is never pruned just because this chat has not talked in it yet. Records written before the bookkeeping existed are backfilled from `~/.dsh/storages/session_projcache` (`src/state/session-cache.js`), so lines recorded by 0.7.3 and earlier get their title on first sight instead of showing an id forever.

### Added

- `/forget <n>` drops one line of the chat (the session file stays on disk, it just stops being listed); on the current line the next message opens a fresh session.

## [0.7.3] — unreleased

### Fixed

- The QR countdown was wrong and the button could not replace the code. A code lives about 90 seconds at WeChat, but the plugin advertised `QR_TTL_MS = 8 * 60_000` and only rendered the first PNG — so the page showed a picture WeChat had already refused while claiming seven minutes left, and `POST /dsh-wechat/pair` answered 「已经有一个二维码在等扫码了」 to anybody who pressed the button. `src/pairing.js` now runs the rounds itself: a fresh code per round (`startLogin({ force: true })`), 90 seconds each, up to `MAX_QR_ROUNDS = 6` inside a ten-minute budget, each round writing its own PNG so the image and the countdown change together. `begin()` returns the code already on screen instead of throwing, `begin({ rotate: true })` replaces it, and the settings page asks for a replacement only when the countdown reaches zero (or when the button is pressed), so the two-second poll cannot churn codes.

## [0.7.2] — unreleased

### Added

- `--copy` installs without ever calling pnpm, and `--strict` turns a failed real install into a hard exit instead of a fallback.
- When pnpm dies (on Node 24 it can: `Zlib.processCallback` + `RangeError: Failed to allocate memory` / `ERR_MEMORY_ALLOCATION_FAILED`), `--tarball` now falls back to a copy install, prints why, and drops the `file:` dependency it just pinned — leaving that entry behind would make DSH re-run the same crashing command on every start. `docs/16` has the four options in order of preference.

## [0.7.1] — unreleased

### Fixed

- `wechat_send_file` never reached the registry. `defineTool` compiles `output.schema` through the host's *value* schema DSL, which requires a root `type`, forbids `required`, and demands an explicit `additionalProperties`; the bare property map this plugin passed died at `JsonSchemaError: unsupported JSON schema: schema.type must be string/number/integer/boolean/null/array/object/json, or use oneOf`, and the plugin only logged a warning and carried on without the tool — which is why 「把文件发我」still ended in prose. The output schema is now `{ type: "object", additionalProperties: false, properties: { … } }`, a refused registration no longer costs anything else, and `test/tools.test.js` runs the definition through a stub that enforces the same contract. Verified on a real host: the journal says `registered the wechat_send_file tool` instead of a warning.

## [0.7.0] — unreleased

### Added

- A `wechat_send_file` tool, so "send me that file" works from the chat. Before this the plugin only had `/send <path>` and the long-code-block-to-file shortcut, which meant the model could say "here you go" without anything to send it with. The tool takes `path` (relative paths resolve against the session workspace) and an optional `caption`; it refuses sessions that did not start in WeChat instead of guessing a chat.
- Inbound attachments without a mime type are renamed from their magic bytes, so a photo no longer lands as `.bin` where nothing recognises it.

### Fixed

- Pairing from the settings tab never stored the credential. `saveAccount(accountId, update)` takes two arguments, but the pairing flow handed over one account object, so every successful scan ended at `Cannot read properties of undefined (reading 'token')` — the phone said connected, the desktop said nothing. The default `onPaired` now adapts the object, and `test/pairing-default.test.js` keeps the real writer in the loop.

## [0.6.1] — unreleased

### Added

- **`--tarball` in the installer: a real install.** It pins
  `dependencies["dsh-wechat-remote"] = "file:<tgz>"`, runs the pnpm that ships inside DSH
  (`<App>/resources/runtime/primary-runtime/dependencies/pnpm/bin/pnpm.mjs`, executed by the
  app binary) and appends the bundle row, so DSH's plugin inventory lists the plugin instead of
  calling it not installed. Plain `node bin/install.mjs` still copies files for offline machines,
  and now says which of the two it did.
- **`--purge`** moves `~/.dsh/dsh-wechat` aside (renamed, not deleted) so pairing can be tested
  from zero; `--uninstall` now also drops the dependency entry and prunes the pnpm store, which
  otherwise re-installed the plugin on the next DSH start.
- `--help`, and [docs/16-安装与卸载.md](docs/16-安装与卸载.md): what DSH needs to consider a package
  installed, how to check each half, and the from-zero sequence.

## [0.6.0] — unreleased

### Changed

- **The settings tab is down to the QR, the connection state and sign-out.** The page no longer
  renders a form: the settings live in a file, and a page that pretends to be their only home makes
  them harder to find, not easier. It now shows the path of that file and says that every key is
  commented there.
- **Configuration moved to `~/.dsh/dsh-wechat/config.jsonc`.** Same schema and same validation,
  but JSONC: every key carries what it does (Chinese), the schema description (English) and its
  default. Values survive a rewrite; hand-written notes do not (the file is re-rendered in schema
  order). An old `config.json` is read once and renamed `config.json.bak`; a key with the wrong
  type is ignored with one log line instead of breaking startup.

### Removed

- `hiddenSettings` and `POST /dsh-wechat/config` — with no form there is nothing to hide, and
  `/config` (in chat) is still the quick way to read or change a value.

### Added

- **Scanning the QR now makes you the owner.** Pairing writes `allowedSenders: [<scanner>]`, so a
  fresh install needs no id pasted in before the first message.

## [0.5.0] — unreleased

### Added

- **Sign out from the settings tab.** The 微信 page (and `POST /dsh-wechat/logout`) now deletes
  the stored bot credential, stops the transport, clears the owner and starts a fresh pairing,
  so handing the machine to someone else is one click instead of editing files under
  `~/.dsh/dsh-wechat/`.

### Changed

- **The allowlist is one person, not a list.** `allowedSenders` keeps at most one id — the one
  typed last. The page shows a single owner slot (`换人` replaces it), `/config allowedSenders a,b`
  keeps `b`, and admitting someone by pairing code hands ownership over instead of appending.
  A second id would mean a second person could drive this machine, which is not a feature.

## [0.4.2] — unreleased

### Fixed

- **The QR code rendered as an empty box.** The route refuses requests without the
  `x-dsh-wechat` header, and an `<img src>` cannot send one, so every load was a 403 that the
  browser showed as a broken image. The page now fetches the PNG with the header and hands the
  `<img>` a blob URL, which keeps the guard intact (and releases the URL when the code changes).

## [0.4.1] — unreleased

### Fixed

- **`Cannot find package 'qrcode' imported from .../src/pairing.js`.** The deployed copy only
  carried `qrcode-terminal`, so generating a QR died at import time and every code looked
  "expired". `bin/install.mjs` now copies `qrcode` **and its dependency closure** into the
  package's own `node_modules`, so resolution never depends on what the profile happens to
  have installed (nested deps included, no clobbering of profile packages).

### Added

- **Opening the settings tab generates a QR by itself**, and an expired one is replaced
  automatically while the account is still unbound — no button racing an eight minute TTL.
  A failing host is not hammered: attempts are throttled and never start over a code that is
  already waiting for a scan. The image is keyed by the served file, so the two-second status
  poll no longer reloads (and flickers) the same PNG.
- `hiddenSettings`: a list of keys the tab should not render. They stay editable from the chat
  (`/config hiddenSettings enabled,pairingCode`) and `/config` marks them「设置页已隐藏」.

## [0.4.0] — unreleased

### Added

- **A 微信 tab in DSH settings.** `设置 → 微信` now shows the connection state, the account,
  today's send count and the current model route; pairing happens there too — press 生成二维码
  and the page renders the QR itself (with the time left) instead of a file path. The allowlist
  can be edited and every config key is rendered by type (checkbox, dropdown for `union`,
  number, text), each marked *live* or *needs reload*. Same `applySetting` validation and the
  same `config.json` as `/config`.
- Four same-origin routes (`/dsh-wechat/status`, `pair`, `qr.png`, `config`) served from the
  Host web server, guarded by an `x-dsh-wechat` header so no other page can drive them. The
  routes are registered before the account check (a fresh install has nothing paired yet) and
  retried for ~5s while the web composition boots. Profiles without a web server log one line
  and keep the slash commands.

### Changed

- `describeSetting()` also returns `options` for `union` keys, which is what lets the tab
  render a dropdown rather than a free-text field.
- `webStatus()` deliberately omits the bot token and the poll cursor.

## [0.3.0] — unreleased

### Added

- **Pairing without a terminal.** `/wechat-pair` runs in any Harness chat, asks WeChat for a
  QR, writes it to `~/.dsh/dsh-wechat/pairing/qr-<time>.png` (8 minutes of validity) and
  restarts the transport on the new account once the scan lands. A plugin installed from the
  market may never see a shell, so `node bin/login.mjs` is no longer the only way in.
- Market metadata: `icon`, `engines.dsh` and a broader `keywords` list, so the market can show
  a real icon and a compatibility line.

### Changed

- `@deepseek-ai/dsh-agent` is no longer declared as an (optional) peer: the plugin only talks
  to `ctx` services, and a prerelease peer range turns into `ERESOLVE` for users on a
  different patch. The compatibility claim now lives in `engines.dsh`.

## [0.2.0] — unreleased

Everything below was verified against a live DSH desktop host (`0.2.1-rc.2`) with a
paired personal WeChat account, except where an item says "untested".

### Added

- **Approvals on the phone.** `approval/request` is claimed ahead of the host's own
  answerer, so a prompt that would have waited for a desktop click can be answered
  with `1` (allow once) or `2` (reject) in the chat. `approvalSurface` chooses
  `both` (default), `wechat` or `desktop`; answering in WeChat withdraws the
  desktop card instead of leaving it on screen.
- **Questions on the phone.** `user-questions/request` is relayed, single or
  multi-select, answered by number (`1`, `1,3`) or with free text.
- **Queueing.** A message sent while a turn runs gets the current progress and a
  `1` queue / `2` drop question; silence queues it. Queued turns drain one at a
  time with a `▶ 接着做排队中的这条` prefix. `/queue` lists, `/drop <n>` removes.
  None of this is persisted: a restart does not replay stale turns.
- **Workspaces from the chat.** `/ws` lists the host's registered workspaces,
  `/ws <n>` switches (the current session is dropped, the next opens in the new
  folder, the old one stays reachable through `/use`), `/ws <path>` takes a folder,
  `/ws 0` returns to the host default.
- **Deliverables back into the chat.** A fenced code block over `codeFileMinChars`
  is written to `<workspace>/.wechat-outbox/` and uploaded, leaving a one-line
  placeholder; `/send <path>` pushes any local file up to 25 MiB.
- **Inbound attachments.** Images, files, voice notes and videos are decrypted
  into `<workspace>/.wechat-inbox/` and handed to the agent as absolute paths; a
  failed download becomes a sentence in the conversation.
- **`/config`.** Read and write the operator settings from the chat, validated by
  the same schemastery schema the loader uses. This replaces the planned Web
  settings card; [docs/11-配置与设置页.md](docs/11-配置与设置页.md) records why.
- **`/diag`** reports login, polling, cursor, the last failure, the allowlist, the
  approval mode and this session's host approval policy, the model route and how
  many messages went out today.
- **Safety rails.** Per-send interval with jitter, a rolling window, a daily
  ceiling, exponential backoff that gives up after 8 consecutive failures, and a
  window on proactive pushes. `errcode -14` is treated as an expired session
  (`/diag` says so) rather than a ban.

### Changed

- Sessions are created through `sessionController`, which assembles the preset,
  admits prompt content and resolves the model; the raw `agents` registry stays as
  a fallback for hosts without it. This is what made turns actually run — see
  [docs/07-模型路由与传输失败.md](docs/07-模型路由与传输失败.md).
- A remembered session the host refuses to reopen is replaced and the message is
  retried once, instead of failing the turn.
- The model route falls back to a provider the host can actually list models for,
  rather than trusting `agentDefaultModel.currentSelection()`.

### Fixed

- Every reply was sent twice (the bridge delivered the turn text and the runtime
  delivered it again while adding attachments); only the runtime delivers now.
- The desktop approval card no longer stays on screen after the phone answers.
- `1` typed while an approval is pending is consumed as the answer instead of
  becoming a queued message behind the running turn.
- Replies are flattened out of Markdown before chunking, so `**bold**` does not
  arrive as asterisks and a fence boundary is never cut mid-marker.
