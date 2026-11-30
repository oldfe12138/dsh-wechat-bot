# dsh-wechat-remote

<img src="assets/icon.png" width="88" align="right" alt="dsh-wechat-remote icon">

Drive a [DeepSeek Harness](https://github.com/deepseek-ai) agent from personal WeChat: scan a QR code, send a message, watch the agent work on the machine at home, answer its approval prompts from your phone, and get the file it produced back in the chat.

> Status: **M7 — packaged.** Transport, pairing, the session bridge, approvals, in-chat queueing, the return leg (long code blocks become files, `/send <path>`), inbound attachments, `/config` and a **设置 → 微信 tab** all work on a live host. Pairing and configuration happen in DSH itself now: the settings tab shows the QR, the connection state and every config key, so a market install needs no terminal at all (`/wechat-pair` and `/config` remain for chat-only setups). See [docs/15-设置页.md](docs/15-设置页.md) for the tab, [docs/11-配置与设置页.md](docs/11-配置与设置页.md) for why `/config` came first, and [docs/04-M3-会话桥接.md](docs/04-M3-会话桥接.md), [docs/05-M4-审批与问答.md](docs/05-M4-审批与问答.md), [docs/08-并发消息与排队.md](docs/08-并发消息与排队.md), [docs/09-产物与文件回传.md](docs/09-产物与文件回传.md), [docs/10-入站媒体.md](docs/10-入站媒体.md), [docs/14-上架插件市场.md](docs/14-上架插件市场.md) for the rest. Slash commands (`/new` `/list` `/use` `/status` `/cancel` `/send` `/ws` `/queue` `/drop` `/config` `/diag` `/help`) answer without spending tokens.

> **个人自用项目 / A personal tool.** 这个插件是作者自己用的工具，顺手开源：没有商业支持、
> 没有可用性承诺、没有安全审计。**请只在你自己的账号和自己的机器上使用**；因使用本项目造成的
> 任何后果（数据、账号、费用、法务……）由使用者自行承担，作者不承担任何责任。完整条款见
> [DISCLAIMER.md](DISCLAIMER.md)（中英双语，与 [LICENSE](LICENSE) 的 MIT 条款一起适用）。
> This is a personal tool released as-is, with no support obligation and no liability accepted by the
> author. Use it only with your own accounts on your own machine; see [DISCLAIMER.md](DISCLAIMER.md).

## Why another one

There are already 20+ WeChat bridges for DSH. This one is deliberately narrow, and spends its complexity budget in three places the others treat as side effects:

| Concern | Most existing bridges | This plugin |
| --- | --- | --- |
| Approval while away | Push a text prompt, or refuse to support it | First-class: a numbered prompt with tool name + reason, `1` to allow once, `2` to reject, per-conversation queue, fail-closed on timeout. With `approvalSurface: both` the desktop dialog still opens — whichever side answers first decides, and a phone answer closes the dialog |
| Session ownership | One chat = one session, or a hidden second conversation | The WeChat chat *is* a DSH session — the same timeline you see in the Web GUI, not a copy |
| Failure visibility | Silent stall | Every silent minute produces one progress line (`running: bash, read +2 · 1m05s`), and `/diag` exports the last failure |
| A message sent mid-turn | Sits in the inbox, invisible, until the turn ends | Replies with where the running turn is, asks whether to queue it (`1`) or drop it (`2`), queues it on silence, then runs it after the current turn with a `▶` marker |

## Scope of v1

In: WeChat iLink (personal account) transport, QR pairing, text/image/file in and out, conversation ↔ session mapping, workspace and model switching, approvals and `ask_user_question` relayed to the phone, a settings card and `/diag`.

Out (with interfaces reserved): task orchestration and multi-agent fan-out, group chats, enterprise WeChat / Feishu / DingTalk, proactive scheduled reports.

## Install

From the plugin market (once listed), or from npm:

```bash
dsh plugin --profile <profile> add dsh-wechat-remote
# restart DSH, then either open Settings → 微信 and press "生成二维码",
# or run /wechat-pair in any Harness chat
```

From a checkout:

```bash
npm install
node bin/install.mjs --profile desktop
node bin/login.mjs          # 扫码（终端用户可用这条代替 /wechat-pair）
# restart DSH
```

`install.mjs` copies the package into `<DSH_HOME>/profiles/<profile>/node_modules/` and appends it to `dsh.profile.bundles`, which is what makes the loader apply `cordis.patch.yml`. Adding the dependency alone mounts nothing.

`/wechat-pair` exists because a plugin installed from the market may never see a terminal: it writes the QR to a PNG (8 minutes of validity), and when the scan lands the transport restarts on the new account by itself.

After pairing, message the bot from WeChat once. The first sender is remembered in `allowedSenders` only if you set `pairingCode`; otherwise add your own WeChat id to `allowedSenders` (an empty list denies everyone, including you).

Uninstall with `node bin/install.mjs --uninstall`; credentials and settings stay in `~/.dsh/dsh-wechat/` until you delete that directory.

## Settings tab

With the Web GUI there is a **微信** tab in DSH settings (`settings.section`, after Plugins). It covers the two things that otherwise need a terminal or a slash command:

- **Pairing** — opening the tab generates a QR by itself and renders it with the time left; an expired one is replaced automatically while nothing is bound, so there is no button to race. The scan is picked up in the background and the transport restarts on the new account. Same flow as `/wechat-pair`.
- **State and settings** — connection state, account, today's send count, current model route, the one owner who may use it, and every `SETTING_KEYS` entry rendered by type (checkbox, dropdown for `union`, number, text), each marked *live* or *needs reload*. Writes go through the same `applySetting` validation and the same `config.json` as `/config`.
- **One person, one slot** — the plugin drives a machine, so the allowlist holds a single id and typing a new one replaces it; `Sign out` deletes the stored bot credential, clears the owner and shows a fresh QR right away.
- **A shorter page** — `hiddenSettings` lists keys the tab should not render; they stay editable from the chat (`/config hiddenSettings enabled,pairingCode`). `/config` marks them「设置页已隐藏」.

The page talks to five same-origin routes under `/dsh-wechat` (`status`, `pair`, `qr.png`, `config`, `logout`); every request must carry an `x-dsh-wechat: 1` header, and cross-site callers get 403 because those routes answer no CORS preflight. No bot token is ever returned. In a profile without a web server (headless, tui) the tab simply stays hidden and the slash commands keep working — see [docs/15-设置页.md](docs/15-设置页.md).

## Configuration

Settings live in `~/.dsh/dsh-wechat/config.json` — editable from the settings tab, from `/config`, or by hand — never in the loader patch: a patch row that mounts the plugin a second time would run a second long-poll loop over the same account.

| Key | Default | Meaning |
| --- | --- | --- |
| `enabled` | `true` | Start the long-poll loop on load |
| `allowedSenders` | `[]` | The one WeChat id allowed to drive the agent (`singleOwner`: a second id replaces the first — this plugin drives a machine, so two people is two owners too many). **Empty denies everyone**, including the account that scanned the QR, until you add your own id |
| `pairingCode` | `""` | When set, an unknown sender must include this code in their first message |
| `approvalMode` | `ask` | `ask` · `allow-readonly` (read tools pass) · `all` (never ask; dangerous) |
| `approvalSurface` | `both` | `both` shows the prompt in the desktop window **and** in WeChat, first answer wins — answering on the phone also dismisses the window's card · `wechat` phone only · `desktop` the window keeps every prompt |
| `approvalTimeoutMs` | `900000` | A prompt with no answer is rejected after this |
| `queueAsk` | `true` | When a second message arrives mid-turn: `true` replies with the progress and asks whether to queue it; `false` queues it right away |
| `queueAskTimeoutMs` | `30000` | No answer within this window means "queue it" — losing a message is worse than one extra turn |
| `maxMessageLength` | `1500` | Long replies are split; oversized code blocks become files |
| `codeBlockAsFile` | `true` | A fenced block longer than `codeFileMinChars` is uploaded as a file and replaced by a one-line placeholder |
| `codeFileMinChars` | `900` | Threshold for that, in characters; shorter blocks stay readable inline |
| `sendFiles` | `true` | `/send <path>` may push a local file into the chat |
| `sendIntervalMs` | `1200` | Floor between two sends |
| `sendJitter` | `0.25` | Each gap is stretched by up to 25%, so replies do not arrive on a metronome |
| `dailyMessageLimit` | `400` | Hard ceiling per local day; a reply loop stops instead of flooding. `0` disables |
| `hiddenSettings` | `[]` | Keys the settings tab should not render (they stay editable via `/config`), e.g. `["enabled", "pairingCode"]` |
| `proactiveWindowMs` | `86400000` | A non-reply push (completion notice) is only sent if the user wrote within this window. `0` disables proactive pushes |
| `quietHours` | `""` | e.g. `23:00-08:00`; approvals still break through |

## Commands

`/new` `/list` `/use <n>` `/ws [n|path]` `/status` `/cancel` `/send <path>` `/queue` `/drop <n>` `/config [key] [value]` `/diag` `/help`

Write while a turn is running and the plugin answers with where that turn is (`已 2m10s，正在跑 pwsh`), then asks whether to queue yours: `1` queues it, `2` drops it, and silence for `queueAskTimeoutMs` queues it anyway. When the running turn ends, the queue drains one message at a time, each prefixed with `▶ 接着做排队中的这条：…`; a queued message keeps the attachment paths its turn was built from. `/queue` shows what is waiting and `/drop 2` removes the second entry. Set `queueAsk: false` to skip the question.

Code that does not belong on a phone becomes a file: a fenced block over `codeFileMinChars` is written to `<workspace>/.wechat-outbox/` and uploaded, and the chat keeps a `📎 代码已转成文件：…` line in its place. `/send report.md` pushes any local file (relative paths resolve against the chat's workspace, 25 MiB ceiling); ask the agent for a path and then send it back, rather than pasting a table into the chat.

The other direction works too: send an image, a file, a voice note or a video and it is decrypted into `<workspace>/.wechat-inbox/` with a sortable name, then handed to the agent as an absolute path (`[对方发来一个图片，已保存到 …，需要时用 read 打开]`) next to whatever you typed. A download that fails becomes a sentence in the conversation, not a silent drop. Voice needs `silk-wasm` in the profile to become a `.wav`; without it the raw `.silk` is kept and the reply says so.

`/ws` is how you point one chat at one project: with no argument it lists the workspaces
DSH already knows, `▶` marks the one this chat uses; `/ws 2` switches to the second, `/ws 0`
goes back to the host default, and `/ws C:\path\to\repo` takes a folder directly. The switch
takes effect on the next message — a session's directory is fixed when the host creates it,
so the current session is dropped and the next one opens in the new folder (the old one stays
reachable through `/use`).

WeChat is one message at a time: a turn cannot be interrupted by the next line, so the plugin
never pretends otherwise — see the paragraph above for what it does instead.

Commands are handled by the plugin and never enter the model's context, so a wrong guess costs nothing.

`/config` is the settings page, in the chat: no argument lists every key with its value and a `*` where it differs from the default, `/config approvalMode` explains one, and `/config approvalMode all` writes it. Values are validated by the same schema the loader uses, so a typo is refused rather than stored. Keys a running component captured at construction say "restart the app to apply" instead of pretending; `allowedSenders` and the approval keys apply immediately.

## Security and account risk

Read [docs/06-安全与防封号.md](docs/06-安全与防封号.md) before pairing. The short version:

- This drives Tencent's **iLink bot channel**, whose protocol is [publicly documented](https://github.com/Tencent/openclaw-weixin) (MIT, official). The identity being automated is the **bot** (`ilink_bot_id`); your personal WeChat is only the client that talks to it. We never log into WeChat, read its database, or drive its UI — that is the pattern with real account risk, and we do not do it.
- The token in `~/.dsh/dsh-wechat/accounts/<id>.json` is a live bot session; the file is `0600`, the state directory `0700`.
- Session expiry (`errcode -14`) is not a ban: the loop stops, `/diag` says so, and you re-scan with `node bin/login.mjs`.
- Everything that could become a flood is capped: per-send interval with jitter, a rolling window, a daily ceiling, exponential backoff that gives up after 8 consecutive failures, and a window on proactive pushes.
- Keep `allowedSenders` to your own id. Approval prompts fail closed.

## Development

```bash
npm test          # node:test, no bundler
```

Layout: `src/transport/` (iLink client, pacing, inbound scheduling), `src/bridge/` (chat ↔ session, commands, approvals, queue, outbox), `src/media/` (inbound attachments), `src/state/` (paths, atomic JSON, logger, conversations), `src/security/` (allowlist), `vendor/openclaw-weixin/` (Tencent's iLink protocol layer), `test/`.

Design notes live in `docs/`: `01` the plan, `02` the technology choices, `03` the on-device acceptance sheet, `04` the session bridge, `05` approvals and questions, `06` security and account risk, `07` model routing and transport failures, `08` messages that arrive mid-turn, `09` deliverables and file sending, `10` inbound media, `11` why `/config` instead of a settings card, `12` the release checklist, `13` the automated probe that runs the real runtime inside a real host with only the WeChat transport stubbed, `14` the plugin-market submission kit (catalog YAML, release commands, PR body).

## License

MIT.
