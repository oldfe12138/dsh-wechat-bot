/**
 * Who is allowed to drive the agent.
 *
 * The default is deny-everything, including the account that scanned the QR
 * code. That is not hostility — the bot token is bound to a personal WeChat
 * account, and anyone who can message it can ask an agent with shell access to
 * run commands. An empty allowlist therefore has to fail closed, loudly enough
 * that the operator knows why nothing happens.
 *
 * Pairing exists so the first admission does not require editing JSON: when
 * `pairingCode` is set, a message that *starts with* the code admits that sender
 * and the code is consumed from that message.
 * @module dsh-wechat-remote/security/allowlist
 */

/**
 * @typedef {object} Admission
 * @property {boolean} allowed
 * @property {'listed' | 'paired' | 'unknown' | 'missing-code'} reason
 * @property {string} [text] Message text with a consumed pairing code removed.
 */

/**
 * @param {object} options
 * @param {string[]} [options.allowed] Known-good WeChat ids.
 * @param {string} [options.pairingCode] Non-empty to enable pairing.
 * @param {(senderId: string) => Promise<void> | void} [options.onAdmit] Called
 *   once when a sender is admitted by pairing, so the caller can persist it.
 */
export function createAllowlist({ allowed = [], pairingCode = '', onAdmit } = {}) {
  const known = new Set(allowed.map((id) => String(id).trim()).filter(Boolean))
  let code = String(pairingCode ?? '').trim()

  return {
    /** @param {string} senderId @param {string} text @returns {Promise<Admission>} */
    async admit(senderId, text) {
      const id = String(senderId ?? '').trim()
      if (id === '') return { allowed: false, reason: 'unknown' }
      if (known.has(id)) return { allowed: true, reason: 'listed' }
      if (code === '') return { allowed: false, reason: 'unknown' }

      const body = String(text ?? '')
      // The code must lead: a message that merely mentions it (a pasted log, a
      // quotation) must not admit its sender.
      if (!body.trimStart().startsWith(code)) return { allowed: false, reason: 'missing-code' }

      const rest = body.trimStart().slice(code.length).trimStart()
      known.add(id)
      await onAdmit?.(id)
      return { allowed: true, reason: 'paired', text: rest }
    },

    /** @param {string} senderId */
    has: (senderId) => known.has(String(senderId ?? '').trim()),

    /** @returns {string[]} */
    list: () => [...known],

    /**
     * Replace the pairing code while the loop is running (`/config pairingCode …`).
     * @param {string} next
     * @returns {string} the code now in force ('' means pairing is off)
     */
    setPairingCode(next) {
      code = String(next ?? '').trim()
      return code
    },

    /**
     * Replace the whole list, for an operator edit made while the loop is running
     * (`/config allowedSenders …`). Pairing stays armed: the code is config, not state.
     * @param {string[]} ids
     * @returns {string[]} the normalised list now in force
     */
    setAll(ids) {
      known.clear()
      for (const id of Array.isArray(ids) ? ids : []) {
        const value = String(id ?? '').trim()
        if (value !== '') known.add(value)
      }
      return [...known]
    },
  }
}
