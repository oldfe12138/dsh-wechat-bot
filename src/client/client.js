window.__ModuleLoader__.load({
	id: "dsh-wechat-remote",
	factory: (require) => {
		var module = { exports: {} };
		var exports = module.exports;
		Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });
		const React = require("react");
		const h = React.createElement;

		/**
		 * The WeChat tab in DSH settings: pairing, connection state and the config keys the
		 * plugin reads.
		 *
		 * The Host serves these four routes under /dsh-wechat (see src/web/routes.js). They
		 * are same-origin and refuse requests without the `x-dsh-wechat` header, so only a
		 * page that deliberately calls them can read or write. Everything shown here is the
		 * same state `/diag`, `/config` and `/wechat-pair` report in the chat.
		 *
		 * Written without JSX or a bundler on purpose: this file is served to the browser as
		 * it stands, and the pattern (a `__ModuleLoader__.load` factory returning
		 * `{ inject, apply }`) is what every client plugin in the shipped app uses.
		 */

		const zh = (typeof navigator !== "undefined" && String(navigator.language || "").toLowerCase().startsWith("zh")) || (typeof navigator === "undefined" ? true : false);
		function t(zhText, enText) {
			return zh ? zhText : enText;
		}

		const COLORS = {
			text: "var(--dsw-alias-label-primary, #1f2328)",
			sub: "var(--dsw-alias-label-secondary, #6b7280)",
			border: "var(--dsw-alias-border-l2, rgba(0,0,0,.12))",
			card: "var(--dsw-alias-bg-l2, rgba(0,0,0,.02))",
			green: "#07C160",
			warn: "#b45309",
			danger: "#b91c1c",
		};

		/** One fetch wrapper: always the same header, always JSON back. */
		async function api(path, body) {
			const init = { method: body === undefined ? "GET" : "POST", headers: { "x-dsh-wechat": "1" }, cache: "no-store" };
			if (body !== undefined) {
				init.headers["content-type"] = "application/json";
				init.body = JSON.stringify(body);
			}
			const response = await fetch(path, init);
			const text = await response.text();
			let data = {};
			try {
				data = text === "" ? {} : JSON.parse(text);
			} catch {
				throw new Error(`HTTP ${response.status}`);
			}
			if (!response.ok || data.ok === false) throw new Error(data.error || `HTTP ${response.status}`);
			return data;
		}

		function formatMs(value) {
			const ms = Number(value);
			if (!Number.isFinite(ms) || ms <= 0) return "0";
			const seconds = Math.round(ms / 1000);
			if (seconds < 90) return `${seconds}s`;
			const minutes = Math.round(seconds / 60);
			if (minutes < 90) return `${minutes}m`;
			return `${(minutes / 60).toFixed(minutes % 60 === 0 ? 0 : 1)}h`;
		}

		const styles = {
			page: { display: "flex", flexDirection: "column", gap: 16, padding: "4px 0 24px", color: COLORS.text, fontSize: 14, lineHeight: "20px" },
			card: { border: `0.5px solid ${COLORS.border}`, borderRadius: 10, padding: "14px 16px", display: "flex", flexDirection: "column", gap: 10 },
			row: { display: "flex", alignItems: "center", gap: 10, justifyContent: "space-between" },
			title: { fontSize: 15, fontWeight: 600 },
			sub: { color: COLORS.sub, fontSize: 12, lineHeight: "18px" },
			button: { border: `0.5px solid ${COLORS.border}`, background: "transparent", color: COLORS.text, borderRadius: 8, padding: "6px 12px", fontSize: 13, cursor: "pointer" },
			primary: { border: "none", background: COLORS.green, color: "#fff", borderRadius: 8, padding: "7px 14px", fontSize: 13, cursor: "pointer" },
			danger: { border: "none", background: "transparent", color: COLORS.danger, fontSize: 12, cursor: "pointer", padding: 0 },
			input: { border: `0.5px solid ${COLORS.border}`, borderRadius: 8, padding: "6px 10px", fontSize: 13, background: "transparent", color: COLORS.text, minWidth: 0, flex: "1 1 auto" },
			chip: { display: "inline-flex", alignItems: "center", gap: 6, borderRadius: 999, padding: "2px 10px", fontSize: 12, background: COLORS.card, border: `0.5px solid ${COLORS.border}` },
			dot: { width: 8, height: 8, borderRadius: 999, background: COLORS.green, display: "inline-block" },
			dotOff: { width: 8, height: 8, borderRadius: 999, background: "#9ca3af", display: "inline-block" },
			mono: { fontFamily: "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace", fontSize: 12, wordBreak: "break-all" },
			notice: { color: COLORS.warn, fontSize: 12 },
			error: { color: COLORS.danger, fontSize: 12 },
			qr: { width: 220, height: 220, imageRendering: "pixelated", borderRadius: 8, border: `0.5px solid ${COLORS.border}`, background: "#fff" },
			grid: { display: "grid", gridTemplateColumns: "180px 1fr", gap: "10px 14px", alignItems: "center" },
			label: { fontSize: 13 },
			hint: { color: COLORS.sub, fontSize: 11, lineHeight: "16px", gridColumn: "1 / span 2" },
		};

		/**
		 * The QR route refuses requests without the `x-dsh-wechat` header, and an `<img src>`
		 * cannot send one — asking for the pixels through `fetch` and handing the <img> a blob
		 * URL keeps the guard intact and still shows the code.
		 */
		function useQrImage(qrPath) {
			const [url, setUrl] = React.useState(null);
			React.useEffect(() => {
				if (!qrPath) {
					setUrl(null);
					return undefined;
				}
				let cancelled = false;
				let objectUrl = null;
				(async () => {
					try {
						const response = await fetch(`/dsh-wechat/qr.png?ts=${encodeURIComponent(qrPath)}`, {
							headers: { "x-dsh-wechat": "1" },
							cache: "no-store",
						});
						if (!response.ok) throw new Error(`HTTP ${response.status}`);
						const blob = await response.blob();
						if (cancelled) return;
						objectUrl = URL.createObjectURL(blob);
						setUrl(objectUrl);
					} catch {
						if (!cancelled) setUrl(null);
					}
				})();
				return () => {
					cancelled = true;
					if (objectUrl) URL.revokeObjectURL(objectUrl);
				};
			}, [qrPath]);
			return url;
		}

		function StatusCard({ status, onPair, onLogout, busy, error }) {
			const account = status && status.account;
			const paired = account !== null && account !== undefined && account.state !== undefined;
			const pairing = (status && status.pairing) || {};
			const qrUrl = useQrImage(pairing.inFlight ? pairing.qrPath : null);
			const state = account ? account.state : "no account";
			return h("div", { style: styles.card },
				h("div", { style: styles.row },
					h("div", { style: styles.title }, t("微信连接", "WeChat connection")),
					h("span", { style: styles.chip },
						h("span", { style: paired && state === "polling" ? styles.dot : styles.dotOff }),
						h("span", null, paired ? state : t("未绑定", "not paired")))),
				paired
					? h("div", { style: styles.sub },
						t("账号：", "account: "), h("span", { style: styles.mono }, account.accountId),
						account.sentToday !== undefined ? ` · ${t("今日已发", "sent today")} ${account.sentToday}` : "",
						status.route ? ` · ${status.route.provider}/${status.route.model}` : "")
					: h("div", { style: styles.sub }, t("还没有绑定微信。打开这一页就会自动生成二维码，用手机微信扫码即可；过期会自动换一张。", "No account yet. A QR is generated as soon as this page opens — scan it with WeChat, and an expired one is replaced automatically.")),
				pairing.inFlight && pairing.qrPath !== null && pairing.qrPath !== undefined
					? h("div", { style: { display: "flex", gap: 16, alignItems: "flex-start", flexWrap: "wrap" } },
						qrUrl
							? h("img", { src: qrUrl, alt: "QR", style: styles.qr })
							: h("div", { style: { ...styles.qr, display: "flex", alignItems: "center", justifyContent: "center", color: COLORS.sub, fontSize: 12, textAlign: "center", padding: 12 } },
								t("二维码正在生成…", "Rendering the code…")),
						h("div", { style: { display: "flex", flexDirection: "column", gap: 8, maxWidth: 320 } },
							h("div", { style: styles.label }, t("用手机微信「扫一扫」这张二维码。", "Scan this code with WeChat.")),
							h("div", { style: styles.sub }, t("这一张还能用 ", "this code is good for "), formatMs(pairing.expiresInMs), t("，过期会自动换一张。", "; a new one replaces it automatically.")),
							h("div", { style: styles.hint }, pairing.qrPath)))
					: null,
				account && account.needsRelogin
					? h("div", { style: styles.notice }, t("登录已过期（-14）：重新生成二维码并扫码。", "The session expired (-14): pair again."))
					: null,
				account && account.stalled
					? h("div", { style: styles.notice }, t("轮询已停止：先检查网络，再重载插件。", "Polling stopped: check the network, then reload the plugin."))
					: null,
				error ? h("div", { style: styles.error }, error) : null,
				h("div", { style: { display: "flex", gap: 8 } },
					h("button", { type: "button", style: styles.primary, disabled: busy, onClick: onPair }, busy ? t("正在生成…", "Generating…") : t("生成二维码", "Generate QR")),
					paired
						? h("button", { type: "button", style: styles.danger, disabled: busy, onClick: onLogout }, t("退出登录", "sign out"))
						: null));
		}

		/**
		 * Where the knobs live.
		 *
		 * Everything configurable used to be a form on this page. That made the page the only
		 * place to discover a key and the only place to explain it, and half the keys need a
		 * sentence anyway. The file does both jobs better, so the page just says where it is.
		 */
		function ConfigFileCard({ status }) {
			const file = (status && status.settingsFile) || "";
			return h("div", { style: styles.card },
				h("div", { style: styles.title }, t("配置", "Configuration")),
				h("div", { style: styles.sub }, t("所有配置项都在这个文件里，每一项上面都写了说明。改完保存，重启 DSH 生效。", "Every setting lives in this file, each one commented. Edit it, save, then restart DSH.")),
				h("div", { style: styles.mono }, file === "" ? "config.jsonc" : file),
				h("div", { style: styles.hint }, t("也可以在微信里用 /config 查看和修改（部分项即时生效），/diag 给出当前取值。", "You can also read and change it from the chat with /config (some keys apply live); /diag prints the current values.")));
		}

		function WeChatSettingsPage() {
			const [status, setStatus] = React.useState(null);
			const [error, setError] = React.useState("");
			const [notice, setNotice] = React.useState("");
			const [busy, setBusy] = React.useState(false);

			const refresh = React.useCallback(async () => {
				try {
					const next = await api("/dsh-wechat/status");
					setStatus(next);
				} catch (failure) {
					setError(String(failure && failure.message ? failure.message : failure));
				}
			}, []);

			React.useEffect(() => {
				refresh();
				const timer = setInterval(refresh, 2000);
				return () => clearInterval(timer);
			}, [refresh]);

			// The button always replaces the code: pressing it means "give me a new one",
			// and the host used to answer that with "there is already a code" — an answer
			// only the code author could act on.
			const pair = async () => {
				setBusy(true);
				setError("");
				try {
					await api("/dsh-wechat/pair", { rotate: true });
					setNotice(t("已换上一张新的二维码，用它扫码就行。", "A new code is on screen — scan it with WeChat."));
					await refresh();
				} catch (failure) {
					setError(String(failure && failure.message ? failure.message : failure));
				} finally {
					setBusy(false);
				}
			};

			// Opening the tab should be enough: put a code on screen on mount, and renew it
			// once the one on screen runs out. The renewal keys off `expiresInMs`, not
			// `inFlight`: the host keeps a pairing alive across rotations, so `inFlight`
			// stays true exactly when a stale code does need replacing.
			const autoAt = React.useRef(0);
			React.useEffect(() => {
				if (status === null) return;
				if (status.account !== null && status.account !== undefined) return;
				const pairing = status.pairing || {};
				const usable = pairing.inFlight === true && Number(pairing.expiresInMs) > 0;
				if (usable) return;
				const now = Date.now();
				if (now - autoAt.current < 5000) return;
				autoAt.current = now;
				api("/dsh-wechat/pair", {})
					.then(() => {
						setNotice(t("二维码已自动生成。", "A fresh QR is ready."));
						return refresh();
					})
					.catch((failure) => {
						setError(String(failure && failure.message ? failure.message : failure));
					});
			}, [status, refresh]);

			const logout = async () => {
				if (typeof window !== "undefined" && typeof window.confirm === "function"
					&& !window.confirm(t("退出登录会删掉这台机器上保存的微信凭证，并清空使用者。之后要重新扫码才能再用。继续？", "Signing out deletes the stored WeChat credential on this machine and clears the owner. You will have to scan again. Continue?"))) return;
				setBusy(true);
				setError("");
				try {
					await api("/dsh-wechat/logout", {});
					setNotice(t("已退出登录，页面会自动生成一张新的二维码。", "Signed out — a fresh QR is coming up."));
					await refresh();
				} catch (failure) {
					setError(String(failure && failure.message ? failure.message : failure));
				} finally {
					setBusy(false);
				}
			};

			if (status === null) {
				return h("div", { style: styles.page }, h("div", { style: styles.sub }, error === "" ? t("正在读取微信插件状态…", "Reading the plugin state…") : error));
			}

			return h("div", { style: styles.page },
				h(StatusCard, { status, onPair: pair, onLogout: logout, busy, error }),
				notice === "" ? null : h("div", { style: styles.sub }, notice),
				h(ConfigFileCard, { status }),
				h("div", { style: styles.sub },
					t("插件版本 ", "plugin "), status.version, " · ",
					t("宿主上没有这个页面时，聊天里的 /diag 与 /config 仍然可用。", "/diag and /config keep working in the chat.")));
		}

		const inject = ["slots"];
		function apply(ctx) {
			if (ctx && ctx.slots && typeof ctx.slots.inject === "function") {
				ctx.slots.inject("settings.section", () =>
					ctx.slots.register(
						{
							name: "settings.section",
							id: "dsh-wechat-remote-settings",
							order: 22,
							label: () => t("微信", "WeChat"),
							locale: "dsh-wechat-remote",
						},
						WeChatSettingsPage));
			}
		}

		exports.inject = inject;
		exports.apply = apply;
		return module.exports;
	},
});
