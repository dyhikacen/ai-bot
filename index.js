import 'dotenv/config';
import {
  areJidsSameUser,
  Browsers,
  DisconnectReason,
  fetchLatestBaileysVersion,
  generateMessageIDV2,
  getContentType,
  isJidBroadcast,
  isJidGroup,
  isJidNewsletter,
  isLidUser,
  isPnUser,
  jidDecode,
  jidNormalizedUser,
  makeWASocket,
  useMultiFileAuthState
} from '@whiskeysockets/baileys';
import pino from 'pino';
import qrcode from 'qrcode-terminal';
import { createAIClient } from './src/ai.js';
import {
  createBotState,
  extractChatCandidates,
  normalizeChatJid,
  normalizeTargetInput
} from './src/botState.js';
import { createBotStore } from './src/store.js';

const RECONNECT_DELAY_MS = 3000;
const FRIENDLY_ERROR_REPLY =
  'Maaf, asisten AI sedang mengalami gangguan sementara. Silakan coba lagi sebentar atau hubungi Satrio langsung ya.';

/**
 * Parse boolean env string safely with a default fallback.
 * @param {string|undefined} value
 * @param {boolean} fallback
 * @returns {boolean}
 */
function parseBooleanEnv(value, fallback) {
  if (value === undefined || value.trim() === '') return fallback;
  const normalized = value.trim().toLowerCase();
  if (['false', '0', 'no', 'off'].includes(normalized)) return false;
  if (['true', '1', 'yes', 'on'].includes(normalized)) return true;
  return fallback;
}

/**
 * Parse integer env value with minimum floor and fallback.
 * @param {string|undefined} value
 * @param {number} fallback
 * @param {number} [min=0]
 * @returns {number}
 */
function parseIntEnv(value, fallback, min = 0) {
  const parsed = Number.parseInt(value ?? '', 10);
  if (!Number.isFinite(parsed) || parsed < min) return fallback;
  return parsed;
}

/**
 * Parse comma-separated owner numbers into normalized digit strings for optional admin auth.
 * @param {string|undefined} rawValue
 * @returns {Set<string>}
 */
function parseOwnerNumbers(rawValue) {
  const owners = new Set();
  for (const part of String(rawValue || '').split(',')) {
    const digits = part.replace(/\D/g, '');
    if (digits.length < 6) continue;
    owners.add(digits);
    if (digits.startsWith('0')) {
      owners.add(`62${digits.slice(1)}`);
    }
  }
  return owners;
}

/**
 * Load runtime configuration from environment variables.
 */
function loadConfig() {
  return {
    usePrefix: parseBooleanEnv(process.env.USE_PREFIX, true),
    prefix: (process.env.PREFIX || '.ai').trim() || '.ai',
    pauseMinutesOnHuman: parseIntEnv(
      process.env.PAUSE_MINUTES_ON_HUMAN,
      20,
      Number.MIN_SAFE_INTEGER
    ),
    maxHistoryMessages: parseIntEnv(process.env.MAX_HISTORY_MESSAGES, 6, 0),
    historyTtlMinutes: parseIntEnv(process.env.HISTORY_TTL_MINUTES, 20, 1),
    maxInputChars: parseIntEnv(process.env.MAX_INPUT_CHARS, 600, 1),
    cooldownMs: parseIntEnv(process.env.COOLDOWN_MS, 6000, 0),
    maxOutputTokens: parseIntEnv(process.env.MAX_OUTPUT_TOKENS, 260, 1),
    authDir: (process.env.AUTH_DIR || './auth').trim() || './auth',
    ownerNumbers: parseOwnerNumbers(process.env.OWNER_NUMBER)
  };
}

const config = loadConfig();
const botState = createBotState();
const store = createBotStore({
  maxHistoryMessages: config.maxHistoryMessages,
  historyTtlMinutes: config.historyTtlMinutes,
  cooldownMs: config.cooldownMs,
  pauseMinutesOnHuman: Math.max(0, config.pauseMinutesOnHuman)
});
const ai = createAIClient({ maxOutputTokens: config.maxOutputTokens });

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const randomIntBetween = (min, max) => Math.floor(Math.random() * (max - min + 1)) + min;

/**
 * Unwrap ephemeral/viewOnce/documentWithCaption wrappers up to 5 levels deep.
 * Intentionally avoids unwrapping protocol/edited wrappers as new prompts.
 * @param {object|undefined|null} message
 * @returns {object|undefined}
 */
function unwrapMessageContainer(message) {
  let current = message;
  for (let i = 0; i < 5 && current; i++) {
    const wrapped =
      current.ephemeralMessage ||
      current.viewOnceMessage ||
      current.viewOnceMessageV2 ||
      current.viewOnceMessageV2Extension ||
      current.documentWithCaptionMessage;
    if (!wrapped?.message) break;
    current = wrapped.message;
  }
  return current || undefined;
}

/**
 * Determine whether a `fromMe` event represents a real human message from the phone
 * rather than background protocol/key-distribution traffic.
 * @param {object|undefined|null} rawMessage
 * @returns {boolean}
 */
function isUserAuthoredMessage(rawMessage) {
  const inner = unwrapMessageContainer(rawMessage);
  if (!inner) return false;
  const contentType = getContentType(inner);
  if (!contentType) return false;
  return contentType !== 'protocolMessage' && contentType !== 'senderKeyDistributionMessage';
}

/**
 * Extract plain text or media caption from supported WhatsApp message structures.
 * @param {object|undefined|null} rawMessage
 * @returns {string}
 */
function extractMessageText(rawMessage) {
  const content = unwrapMessageContainer(rawMessage);
  if (!content) return '';

  const text =
    content.conversation ??
    content.extendedTextMessage?.text ??
    content.imageMessage?.caption ??
    content.videoMessage?.caption ??
    content.documentMessage?.caption ??
    '';

  return typeof text === 'string' ? text.trim() : '';
}

/**
 * Expand normalized JIDs with any known PN <-> LID mapping stored by Baileys.
 * @param {import('@whiskeysockets/baileys').WASocket} sock
 * @param {string[]} initialJids
 * @returns {Promise<string[]>}
 */
async function resolveLidPnCandidates(sock, initialJids) {
  const unique = new Set();
  for (const jid of initialJids) {
    const normalized = normalizeChatJid(jid);
    if (normalized) unique.add(normalized);
  }

  const lidMapping = sock?.signalRepository?.lidMapping;
  if (!lidMapping) {
    return [...unique];
  }

  for (const jid of [...unique]) {
    try {
      if (isLidUser(jid) && typeof lidMapping.getPNForLID === 'function') {
        const pn = normalizeChatJid(await lidMapping.getPNForLID(jid));
        if (pn) unique.add(pn);
      } else if (isPnUser(jid) && typeof lidMapping.getLIDForPN === 'function') {
        const lid = normalizeChatJid(await lidMapping.getLIDForPN(jid));
        if (lid) unique.add(lid);
      }
    } catch {
      // Best-effort LID/PN resolution; ignore lookup failures.
    }
  }

  return [...unique];
}

/**
 * Derive a stable chat key across PN (@s.whatsapp.net) and LID addressing modes.
 * @param {object} key
 * @param {string[]} [candidates]
 * @returns {string}
 */
function getCanonicalChatKey(key, candidates = []) {
  const pnCandidate = candidates.find((jid) => isPnUser(jid));
  if (pnCandidate) return pnCandidate;

  const candidate = isPnUser(key.remoteJid)
    ? key.remoteJid
    : isPnUser(key.remoteJidAlt)
      ? key.remoteJidAlt
      : key.remoteJid;
  return jidNormalizedUser(candidate) || key.remoteJid || '';
}

/**
 * Derive a stable per-sender key for cooldown and in-flight locking.
 * @param {object} key
 * @param {boolean} isGroup
 * @returns {string}
 */
function getCanonicalSenderKey(key, isGroup) {
  if (!isGroup) return getCanonicalChatKey(key);
  const participant = isPnUser(key.participant)
    ? key.participant
    : isPnUser(key.participantAlt)
      ? key.participantAlt
      : key.participant || key.remoteJid;
  return jidNormalizedUser(participant) || participant || '';
}

/**
 * Parse incoming text into a local command or AI prompt according to group/prefix mode.
 * @param {string} text
 * @param {boolean} isGroup
 * @returns {{kind: 'menu'|'reset'|'ai', text?: string}|null}
 */
function parseIncomingCommand(text, isGroup) {
  const prefix = config.prefix;
  const lowerText = text.toLowerCase();
  const lowerPrefix = prefix.toLowerCase();

  if (lowerText.startsWith(lowerPrefix)) {
    const afterPrefix = text.slice(prefix.length);
    // Require exact command or whitespace boundary so words like ".air" do not match ".ai".
    if (afterPrefix === '' || /^\s/.test(afterPrefix)) {
      const rest = afterPrefix.trim();
      const lowerRest = rest.toLowerCase();
      if (rest === '' || lowerRest === 'menu') return { kind: 'menu' };
      if (lowerRest === 'reset') return { kind: 'reset' };
      return { kind: 'ai', text: rest };
    }
  }

  // Groups always require prefix even if USE_PREFIX=false.
  if (isGroup || config.usePrefix) {
    return null;
  }

  return { kind: 'ai', text };
}

/**
 * Build concise 0-token help text for prefix / menu command.
 * @returns {string}
 */
function buildMenuText() {
  const p = config.prefix;
  const modeNote = config.usePrefix
    ? `Chat pribadi & grup memakai awalan *${p}*.`
    : `Chat pribadi dibalas otomatis; grup tetap memakai awalan *${p}*.`;

  return (
    `Asisten AI Satrio aktif.\n` +
    `${modeNote}\n\n` +
    `Perintah:\n` +
    `• *${p} <pertanyaan>* — tanya ke AI\n` +
    `• *${p} reset* — hapus riwayat chat\n` +
    `• *${p} menu* — lihat panduan ini\n\n` +
    `_Untuk hal mendesak/pribadi, silakan hubungi Satrio langsung._`
  );
}

/**
 * Send presence update safely without throwing if the socket state changes mid-flight.
 * @param {import('@whiskeysockets/baileys').WASocket} sock
 * @param {'composing'|'paused'} presence
 * @param {string} jid
 */
async function safePresenceUpdate(sock, presence, jid) {
  try {
    await sock.sendPresenceUpdate(presence, jid);
  } catch {
    // Presence updates are best-effort; ignore transient socket errors.
  }
}

/**
 * Send a quoted `[AI] ` reply with composing -> random 1-2s delay -> paused flow,
 * pre-registering the message ID in `sentByBotIds` to prevent self-handover loops.
 *
 * @param {import('@whiskeysockets/baileys').WASocket} sock
 * @param {string} remoteJid
 * @param {string} bodyText
 * @param {object} quotedMsg
 */
async function sendBotReply(sock, remoteJid, bodyText, quotedMsg) {
  const text = bodyText.startsWith('[AI] ') ? bodyText : `[AI] ${bodyText}`;
  const messageId = generateMessageIDV2(sock.user?.id);
  store.markSentByBot(messageId);

  try {
    await safePresenceUpdate(sock, 'composing', remoteJid);
    await sleep(randomIntBetween(1000, 2000));
    const sent = await sock.sendMessage(
      remoteJid,
      { text },
      { quoted: quotedMsg, messageId }
    );
    if (sent?.key?.id) {
      store.markSentByBot(sent.key.id);
    }
  } finally {
    await safePresenceUpdate(sock, 'paused', remoteJid);
  }
}

/**
 * Check whether the incoming message is inside the owner's self-chat ("Message Yourself").
 * @param {import('@whiskeysockets/baileys').WASocket} sock
 * @param {object} msg
 * @returns {boolean}
 */
function isSelfChat(sock, msg) {
  const remoteJid = msg?.key?.remoteJid;
  if (!remoteJid || isJidGroup(remoteJid)) return false;

  const myIds = [sock.user?.id, sock.user?.lid].filter(Boolean);
  const remoteIds = [remoteJid, msg?.key?.remoteJidAlt].filter(Boolean);
  return remoteIds.some((rId) => myIds.some((myId) => areJidsSameUser(rId, myId)));
}

/**
 * Determine whether a message comes from the bot owner (`fromMe` not sent by bot,
 * or a number listed in optional `OWNER_NUMBER`).
 * @param {import('@whiskeysockets/baileys').WASocket} sock
 * @param {object} msg
 * @returns {Promise<boolean>}
 */
async function isOwnerMessage(sock, msg) {
  if (msg?.key?.fromMe) {
    return !store.wasSentByBot(msg.key.id);
  }

  if (config.ownerNumbers.size === 0) {
    return false;
  }

  const isGroup = isJidGroup(msg?.key?.remoteJid);
  const senderRaw = isGroup
    ? [msg?.key?.participant, msg?.key?.participantAlt]
    : [msg?.key?.remoteJid, msg?.key?.remoteJidAlt];

  const senderCandidates = await resolveLidPnCandidates(
    sock,
    senderRaw.filter(Boolean)
  );

  return senderCandidates.some((jid) => {
    const userDigits = jidDecode(jid)?.user;
    return Boolean(userDigits && config.ownerNumbers.has(userDigits));
  });
}

/**
 * True when admin feedback text can be sent privately to the owner without exposing
 * internal control text in a third-party chat or group.
 * @param {import('@whiskeysockets/baileys').WASocket} sock
 * @param {object} msg
 * @returns {boolean}
 */
function isOwnerPrivateChat(sock, msg) {
  if (isSelfChat(sock, msg)) return true;
  return Boolean(!isJidGroup(msg?.key?.remoteJid) && !msg?.key?.fromMe);
}

/**
 * Parse manual admin commands (.bot on/off/cek/status, .mute, .unmute).
 * @param {string} text
 * @returns {{kind: 'bot_off'|'bot_on'|'bot_status'|'mute'|'unmute', target?: string|null}|null}
 */
function parseAdminCommand(text) {
  const trimmed = text.trim();
  const lower = trimmed.toLowerCase();

  if (lower === '.bot off') return { kind: 'bot_off' };
  if (lower === '.bot on') return { kind: 'bot_on' };
  if (lower === '.bot cek' || lower === '.bot status') return { kind: 'bot_status' };

  if (lower === '.mute' || /^\.mute\s+/i.test(trimmed)) {
    return { kind: 'mute', target: trimmed.slice(5).trim() || null };
  }
  if (lower === '.unmute' || /^\.unmute\s+/i.test(trimmed)) {
    return { kind: 'unmute', target: trimmed.slice(7).trim() || null };
  }

  return null;
}

/**
 * Send a direct owner-only reply for admin commands and record its ID in `botSentIds`.
 * @param {import('@whiskeysockets/baileys').WASocket} sock
 * @param {string} remoteJid
 * @param {string} bodyText
 * @param {object} quotedMsg
 */
async function sendAdminReply(sock, remoteJid, bodyText, quotedMsg) {
  const text = bodyText.startsWith('[AI] ') ? bodyText : `[AI] ${bodyText}`;
  const messageId = generateMessageIDV2(sock.user?.id);
  store.markSentByBot(messageId);

  const sent = await sock.sendMessage(
    remoteJid,
    { text },
    { quoted: quotedMsg, messageId }
  );
  if (sent?.key?.id) {
    store.markSentByBot(sent.key.id);
  }
}

/**
 * Send a subtle emoji reaction to the owner's command message in third-party chats
 * so contacts do not see internal control messages.
 * @param {import('@whiskeysockets/baileys').WASocket} sock
 * @param {object} msg
 * @param {string} emoji
 */
async function sendAdminReaction(sock, msg, emoji) {
  const messageId = generateMessageIDV2(sock.user?.id);
  store.markSentByBot(messageId);

  try {
    const sent = await sock.sendMessage(
      msg.key.remoteJid,
      { react: { text: emoji, key: msg.key } },
      { messageId }
    );
    if (sent?.key?.id) {
      store.markSentByBot(sent.key.id);
    }
  } catch {
    // Reactions are best-effort; ignore transient socket errors.
  }
}

/**
 * Execute an authorized owner admin command and return concise private feedback.
 * @param {import('@whiskeysockets/baileys').WASocket} sock
 * @param {object} msg
 * @param {{kind: string, target?: string|null}} cmd
 */
async function handleAdminCommand(sock, msg, cmd) {
  const remoteJid = msg.key.remoteJid;
  const ownerPrivate = isOwnerPrivateChat(sock, msg);
  const selfChat = isSelfChat(sock, msg);

  if (cmd.kind === 'bot_off') {
    botState.setEnabled(false);
    console.log('[ADMIN] Bot dimatikan secara global (enabled=false).');
    if (ownerPrivate) {
      await sendAdminReply(
        sock,
        remoteJid,
        'Bot dimatikan (OFF). Semua chat diabaikan sampai kamu ketik *.bot on*.',
        msg
      );
    } else {
      await sendAdminReaction(sock, msg, '🔴');
    }
    return;
  }

  if (cmd.kind === 'bot_on') {
    botState.setEnabled(true);
    console.log('[ADMIN] Bot diaktifkan kembali secara global (enabled=true).');
    if (ownerPrivate) {
      await sendAdminReply(sock, remoteJid, 'Bot aktif kembali (ON).', msg);
    } else {
      await sendAdminReaction(sock, msg, '🟢');
    }
    return;
  }

  if (cmd.kind === 'bot_status') {
    const globalLabel = botState.isEnabled() ? 'ON' : 'OFF';
    const mutedCount = botState.getMutedCount();
    const handoverLabel =
      config.pauseMinutesOnHuman > 0
        ? `Aktif (${config.pauseMinutesOnHuman} menit)`
        : 'Mati';
    const modeLabel = config.usePrefix
      ? `USE_PREFIX=true (${config.prefix})`
      : `USE_PREFIX=false (DM otomatis, grup wajib ${config.prefix})`;

    console.log(
      `[ADMIN] Status -> Global: ${globalLabel}, Muted: ${mutedCount}, Auto-handover: ${handoverLabel}`
    );

    if (ownerPrivate) {
      const summary =
        `Status Bot:\n` +
        `• Global: *${globalLabel}*\n` +
        `• Chat di-mute: *${mutedCount}*\n` +
        `• Auto-handover: *${handoverLabel}*\n` +
        `• Mode: ${modeLabel}`;
      await sendAdminReply(sock, remoteJid, summary, msg);
    } else {
      await sendAdminReaction(sock, msg, 'ℹ️');
    }
    return;
  }

  let targetCandidates = [];
  if (cmd.target) {
    const parsedTarget = normalizeTargetInput(cmd.target);
    if (!parsedTarget) {
      console.warn(`[ADMIN] Format target mute/unmute tidak valid: "${cmd.target}"`);
      if (ownerPrivate) {
        await sendAdminReply(
          sock,
          remoteJid,
          'Format nomor tidak valid. Contoh: *.mute 62812xxxx* atau *.mute 0812xxxx*.',
          msg
        );
      } else {
        await sendAdminReaction(sock, msg, '⚠️');
      }
      return;
    }
    targetCandidates = await resolveLidPnCandidates(sock, [parsedTarget]);
  } else {
    if (selfChat) {
      await sendAdminReply(
        sock,
        remoteJid,
        `Di self-chat sertakan nomor tujuan: *${cmd.kind === 'mute' ? '.mute' : '.unmute'} <nomor>*, atau ketik langsung di dalam chat target.`,
        msg
      );
      return;
    }
    targetCandidates = await resolveLidPnCandidates(sock, extractChatCandidates(msg.key));
  }

  if (cmd.kind === 'mute') {
    const { added, jid } = botState.muteChat(targetCandidates);
    console.log(
      `[ADMIN] Mute chat ${jid || targetCandidates[0]} (${added ? 'ditambahkan' : 'sudah ada'}). Total muted: ${botState.getMutedCount()}`
    );
    if (ownerPrivate) {
      await sendAdminReply(
        sock,
        remoteJid,
        added
          ? `Chat *${jid}* berhasil di-mute.`
          : `Chat *${jid}* sudah ada di daftar mute.`,
        msg
      );
    } else {
      await sendAdminReaction(sock, msg, '🔇');
    }
    return;
  }

  if (cmd.kind === 'unmute') {
    const { removed, removedJids } = botState.unmuteChat(targetCandidates);
    const label = removedJids[0] || targetCandidates[0] || '';
    console.log(
      `[ADMIN] Unmute chat ${label} (${removed ? 'dihapus' : 'tidak ditemukan'}). Total muted: ${botState.getMutedCount()}`
    );
    if (ownerPrivate) {
      await sendAdminReply(
        sock,
        remoteJid,
        removed
          ? `Chat *${label}* berhasil di-unmute.`
          : `Chat tersebut tidak ada di daftar mute.`,
        msg
      );
    } else {
      await sendAdminReaction(sock, msg, '🔊');
    }
  }
}

/**
 * Process a single incoming `notify` message from Baileys.
 * @param {import('@whiskeysockets/baileys').WASocket} sock
 * @param {object} msg
 */
async function handleIncomingMessage(sock, msg) {
  const remoteJid = msg?.key?.remoteJid;
  if (!remoteJid || isJidBroadcast(remoteJid) || isJidNewsletter(remoteJid)) {
    return;
  }

  // Always ignore the bot's own outgoing reflections first to prevent loops.
  if (msg.key.fromMe && store.wasSentByBot(msg.key.id)) {
    return;
  }

  const rawText = extractMessageText(msg.message);

  // Admin commands run before enabled/muted/prefix/handover/cooldown filters.
  const adminCmd = rawText ? parseAdminCommand(rawText) : null;
  if (adminCmd) {
    const isOwner = await isOwnerMessage(sock, msg);
    if (!isOwner) return;
    await handleAdminCommand(sock, msg, adminCmd);
    return;
  }

  const chatCandidates = await resolveLidPnCandidates(sock, extractChatCandidates(msg.key));
  const chatKey = getCanonicalChatKey(msg.key, chatCandidates);
  const isGroup = isJidGroup(remoteJid);
  const senderKey = getCanonicalSenderKey(msg.key, isGroup);

  // Manual messages from owner phone never trigger AI; optional handover only if > 0.
  if (msg.key.fromMe) {
    if (config.pauseMinutesOnHuman > 0 && isUserAuthoredMessage(msg.message)) {
      store.pauseForHuman(chatKey);
      console.log(
        `[HANDOVER] Balasan manual Satrio terdeteksi di ${chatKey}. Bot jeda ${config.pauseMinutesOnHuman} menit.`
      );
    }
    return;
  }

  if (!botState.isEnabled()) {
    return;
  }

  if (botState.isChatMuted(chatCandidates)) {
    return;
  }

  if (config.pauseMinutesOnHuman > 0 && store.isHumanPaused(chatKey)) {
    return;
  }

  if (!rawText) return;

  const command = parseIncomingCommand(rawText, isGroup);
  if (!command) return;

  if (!store.acquireInFlight(senderKey)) {
    return;
  }

  try {
    if (command.kind === 'menu') {
      await sendBotReply(sock, remoteJid, buildMenuText(), msg);
      return;
    }

    if (command.kind === 'reset') {
      store.clearHistory(chatKey);
      await sendBotReply(
        sock,
        remoteJid,
        'Riwayat percakapan di chat ini sudah dihapus. Silakan mulai topik baru.',
        msg
      );
      return;
    }

    if (store.isOnCooldown(senderKey)) {
      return;
    }
    store.touchCooldown(senderKey);

    const promptText = command.text.slice(0, config.maxInputChars).trim();
    if (!promptText) return;

    const history = store.getHistory(chatKey);
    const { text: replyText } = await ai.generateReply({
      history,
      message: promptText
    });

    store.appendHistory(chatKey, promptText, replyText);
    await sendBotReply(sock, remoteJid, replyText, msg);
  } catch (error) {
    console.error(`[BOT] Gagal membalas pesan: ${error.message}`);
    try {
      await sendBotReply(sock, remoteJid, FRIENDLY_ERROR_REPLY, msg);
    } catch (sendError) {
      console.error(`[BOT] Gagal mengirim pesan error ke chat: ${sendError.message}`);
    }
  } finally {
    store.releaseInFlight(senderKey);
  }
}

/**
 * Fetch latest Baileys WA protocol version with a short timeout so offline startups do not stall.
 * @returns {Promise<number[]|undefined>}
 */
async function resolveWaVersion() {
  try {
    const result = await Promise.race([
      fetchLatestBaileysVersion(),
      sleep(5000).then(() => null)
    ]);
    return result?.version;
  } catch {
    return undefined;
  }
}

let activeSocket = null;
let reconnectTimer = null;
let isShuttingDown = false;

function scheduleReconnect() {
  if (isShuttingDown || reconnectTimer) return;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    void startBot();
  }, RECONNECT_DELAY_MS);
}

/**
 * Initialize auth state, open WhatsApp WebSocket connection, and bind event listeners.
 */
async function startBot() {
  if (isShuttingDown) return;

  try {
    const { state, saveCreds } = await useMultiFileAuthState(config.authDir);
    const version = await resolveWaVersion();

    const sock = makeWASocket({
      ...(version ? { version } : {}),
      auth: state,
      logger: pino({ level: 'silent' }),
      markOnlineOnConnect: false,
      syncFullHistory: false,
      browser: Browsers.ubuntu('Chrome')
    });

    activeSocket = sock;

    sock.ev.on('creds.update', saveCreds);

    sock.ev.on('connection.update', (update) => {
      const { connection, lastDisconnect, qr } = update;

      if (qr) {
        console.log('\n[WA] Scan QR lewat WhatsApp HP > Perangkat Tautan:');
        qrcode.generate(qr, { small: true });
      }

      if (connection === 'open') {
        const modeDesc = config.usePrefix
          ? `USE_PREFIX=true (${config.prefix})`
          : `USE_PREFIX=false (DM otomatis, grup wajib ${config.prefix})`;
        const stateDesc = `Status: ${botState.isEnabled() ? 'ON' : 'OFF'}, Muted: ${botState.getMutedCount()}, Auto-handover: ${config.pauseMinutesOnHuman > 0 ? `${config.pauseMinutesOnHuman}m` : 'OFF'}`;
        console.log(`[WA] Terhubung ke WhatsApp! Mode: ${modeDesc} | ${stateDesc}`);
      }

      if (connection === 'close') {
        if (activeSocket === sock) {
          activeSocket = null;
        }
        if (isShuttingDown) return;

        const statusCode = lastDisconnect?.error?.output?.statusCode;
        if (statusCode === DisconnectReason.loggedOut) {
          console.error(
            `[WA] Sesi WhatsApp logout (401). Hapus folder "${config.authDir}" lalu jalankan ulang untuk scan QR baru.`
          );
          return;
        }

        console.warn(
          `[WA] Koneksi terputus (kode: ${statusCode ?? 'unknown'}). Reconnect dalam ${RECONNECT_DELAY_MS / 1000} detik...`
        );
        scheduleReconnect();
      }
    });

    sock.ev.on('messages.upsert', ({ messages, type }) => {
      if (type !== 'notify' || !Array.isArray(messages)) return;

      for (const msg of messages) {
        void handleIncomingMessage(sock, msg).catch((err) => {
          console.error(`[BOT] Error tak terduga saat memproses pesan: ${err.message}`);
        });
      }
    });
  } catch (error) {
    console.error(`[WA] Gagal memulai koneksi: ${error.message}`);
    scheduleReconnect();
  }
}

async function shutdown(signal) {
  if (isShuttingDown) return;
  isShuttingDown = true;
  console.log(`\n[SYS] Menerima ${signal}, menutup bot dengan aman...`);

  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }

  store.destroy();

  if (activeSocket) {
    try {
      await activeSocket.end(undefined);
    } catch {
      // Ignore socket close error during shutdown.
    }
  }

  process.exit(0);
}

process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));

if (!ai.validateConfig()) {
  console.error(
    '[SYS] Bot dihentikan. Periksa file .env dan pastikan placeholder GANTI_... / ID_MODEL_... sudah diisi.'
  );
  store.destroy();
  process.exit(1);
}

void startBot();
