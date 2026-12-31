import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

const DEFAULT_STATE = {
  enabled: true,
  mutedChats: []
};

function isPnUser(jid) {
  return typeof jid === 'string' && jid.endsWith('@s.whatsapp.net');
}

function isLidUser(jid) {
  return typeof jid === 'string' && jid.endsWith('@lid');
}

/**
 * Normalize a WhatsApp JID while preserving @s.whatsapp.net, @lid, or @g.us domain
 * and stripping any :device suffix.
 * @param {string|undefined|null} jid
 * @returns {string}
 */
export function normalizeChatJid(jid) {
  if (typeof jid !== 'string') return '';
  const trimmed = jid.trim();
  const sepIdx = trimmed.indexOf('@');
  if (sepIdx <= 0) return '';

  const userPart = trimmed.slice(0, sepIdx).split(':')[0];
  if (!userPart) return '';

  let server = trimmed.slice(sepIdx + 1);
  if (server === 'c.us') server = 's.whatsapp.net';
  return server ? `${userPart}@${server}` : '';
}

/**
 * Convert a manual phone number argument (e.g. 0812..., +62 812..., or full JID)
 * into a normalized WhatsApp JID.
 * @param {string|undefined|null} rawInput
 * @returns {string}
 */
export function normalizeTargetInput(rawInput) {
  if (typeof rawInput !== 'string') return '';
  const trimmed = rawInput.trim();
  if (!trimmed) return '';

  if (trimmed.includes('@')) {
    return normalizeChatJid(trimmed);
  }

  const digits = trimmed.replace(/\D/g, '');
  if (digits.length < 6) return '';

  const normalizedDigits = digits.startsWith('0') ? `62${digits.slice(1)}` : digits;
  return `${normalizedDigits}@s.whatsapp.net`;
}

/**
 * Collect deduplicated normalized JID candidates from a Baileys message key.
 * @param {object|undefined|null} key
 * @returns {string[]}
 */
export function extractChatCandidates(key) {
  if (!key || typeof key !== 'object') return [];
  const raw = [key.remoteJid, key.remoteJidAlt];
  const unique = new Set();
  for (const jid of raw) {
    const normalized = normalizeChatJid(jid);
    if (normalized) {
      unique.add(normalized);
    }
  }
  return [...unique];
}

/**
 * Pick the most stable canonical JID from candidate JIDs (prefer @s.whatsapp.net over @lid).
 * @param {string[]} candidates
 * @returns {string}
 */
function pickCanonicalMuteJid(candidates) {
  const pn = candidates.find((jid) => isPnUser(jid));
  if (pn) return pn;
  const lid = candidates.find((jid) => isLidUser(jid));
  if (lid) return lid;
  return candidates[0] || '';
}

/**
 * Create a persistent, crash-safe state manager for manual global ON/OFF and per-chat mute.
 *
 * @param {object} [options]
 * @param {string} [options.filePath='./data/bot-state.json']
 * @param {Console} [options.logger=console]
 */
export function createBotState(options = {}) {
  const filePath = options.filePath || './data/bot-state.json';
  const log = options.logger || console;

  let enabled = DEFAULT_STATE.enabled;
  let mutedSet = new Set();

  /**
   * Atomically persist state via temp file + rename so power loss does not corrupt JSON.
   */
  function saveState() {
    const dir = dirname(filePath);
    mkdirSync(dir, { recursive: true });

    const payload = JSON.stringify(
      {
        enabled,
        mutedChats: [...mutedSet]
      },
      null,
      2
    );

    const tmpPath = `${filePath}.${process.pid}.tmp`;
    try {
      writeFileSync(tmpPath, `${payload}\n`, 'utf8');
      renameSync(tmpPath, filePath);
    } catch (err) {
      try {
        unlinkSync(tmpPath);
      } catch {
        // Ignore temp file cleanup failure.
      }
      log.error(`[STATE] Gagal menyimpan ${filePath}: ${err.message}`);
    }
  }

  /**
   * Load state from disk or initialize defaults cleanly if missing/corrupt.
   */
  function loadState() {
    try {
      const raw = readFileSync(filePath, 'utf8');
      const parsed = JSON.parse(raw);

      enabled =
        typeof parsed?.enabled === 'boolean' ? parsed.enabled : DEFAULT_STATE.enabled;

      const nextMuted = new Set();
      if (Array.isArray(parsed?.mutedChats)) {
        for (const item of parsed.mutedChats) {
          const normalized = normalizeChatJid(item) || normalizeTargetInput(item);
          if (normalized) {
            nextMuted.add(normalized);
          }
        }
      }
      mutedSet = nextMuted;
    } catch (err) {
      if (err?.code === 'ENOENT') {
        enabled = DEFAULT_STATE.enabled;
        mutedSet = new Set();
        saveState();
        return;
      }

      log.warn(
        `[STATE] File ${filePath} rusak atau gagal dibaca (${err.message}). Memakai state default aman.`
      );
      enabled = DEFAULT_STATE.enabled;
      mutedSet = new Set();
    }
  }

  loadState();

  function normalizeCandidateList(input) {
    const items = Array.isArray(input) ? input : [input];
    const unique = new Set();
    for (const item of items) {
      const jid = normalizeChatJid(item) || normalizeTargetInput(item);
      if (jid) unique.add(jid);
    }
    return [...unique];
  }

  return {
    filePath,

    /**
     * @returns {boolean}
     */
    isEnabled() {
      return enabled;
    },

    /**
     * @param {boolean} nextEnabled
     * @returns {boolean}
     */
    setEnabled(nextEnabled) {
      enabled = Boolean(nextEnabled);
      saveState();
      return enabled;
    },

    /**
     * @returns {number}
     */
    getMutedCount() {
      return mutedSet.size;
    },

    /**
     * @returns {string[]}
     */
    getMutedChats() {
      return [...mutedSet];
    },

    /**
     * Check whether any candidate JID (e.g. both @s.whatsapp.net and @lid) is muted.
     * @param {string|string[]} candidates
     * @returns {boolean}
     */
    isChatMuted(candidates) {
      const list = normalizeCandidateList(candidates);
      return list.some((jid) => mutedSet.has(jid));
    },

    /**
     * Mute a chat using its canonical JID unless already matched by any candidate.
     * @param {string|string[]} candidates
     * @returns {{added: boolean, jid: string}}
     */
    muteChat(candidates) {
      const list = normalizeCandidateList(candidates);
      const existing = list.find((jid) => mutedSet.has(jid));
      if (existing) {
        return { added: false, jid: existing };
      }

      const targetJid = pickCanonicalMuteJid(list);
      if (!targetJid) {
        return { added: false, jid: '' };
      }

      mutedSet.add(targetJid);
      saveState();
      return { added: true, jid: targetJid };
    },

    /**
     * Remove any matching candidate JIDs from mutedChats.
     * @param {string|string[]} candidates
     * @returns {{removed: boolean, removedJids: string[]}}
     */
    unmuteChat(candidates) {
      const list = normalizeCandidateList(candidates);
      const removedJids = [];

      for (const jid of list) {
        if (mutedSet.delete(jid)) {
          removedJids.push(jid);
        }
      }

      if (removedJids.length > 0) {
        saveState();
      }

      return {
        removed: removedJids.length > 0,
        removedJids
      };
    }
  };
}
