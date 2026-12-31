/**
 * Bounded Map with LRU-style recency refresh to cap RAM usage on low-memory servers.
 */
export class BoundedMap {
  /**
   * @param {number} maxSize Maximum number of entries retained in memory.
   */
  constructor(maxSize = 1000) {
    this.maxSize = Math.max(1, maxSize);
    this.map = new Map();
  }

  /**
   * Retrieve a value and refresh its recency order.
   * @param {string} key
   * @returns {any}
   */
  get(key) {
    if (!this.map.has(key)) return undefined;
    const value = this.map.get(key);
    this.map.delete(key);
    this.map.set(key, value);
    return value;
  }

  /**
   * Insert or update an entry, evicting the oldest entries if capacity is exceeded.
   * @param {string} key
   * @param {any} value
   */
  set(key, value) {
    if (this.map.has(key)) {
      this.map.delete(key);
    }
    while (this.map.size >= this.maxSize) {
      const oldestKey = this.map.keys().next().value;
      this.map.delete(oldestKey);
    }
    this.map.set(key, value);
  }

  /**
   * @param {string} key
   * @returns {boolean}
   */
  has(key) {
    return this.map.has(key);
  }

  /**
   * @param {string} key
   * @returns {boolean}
   */
  delete(key) {
    return this.map.delete(key);
  }

  clear() {
    this.map.clear();
  }

  get size() {
    return this.map.size;
  }
}

/**
 * Bounded Set that evicts the oldest items once maxSize is reached.
 */
export class BoundedSet {
  /**
   * @param {number} maxSize Maximum number of items retained in memory.
   */
  constructor(maxSize = 500) {
    this.maxSize = Math.max(1, maxSize);
    this.set = new Set();
  }

  /**
   * Add an item and keep insertion order bounded.
   * @param {string} value
   */
  add(value) {
    if (this.set.has(value)) {
      this.set.delete(value);
    }
    while (this.set.size >= this.maxSize) {
      const oldest = this.set.values().next().value;
      this.set.delete(oldest);
    }
    this.set.add(value);
  }

  /**
   * @param {string} value
   * @returns {boolean}
   */
  has(value) {
    return this.set.has(value);
  }

  /**
   * @param {string} value
   * @returns {boolean}
   */
  delete(value) {
    return this.set.delete(value);
  }

  clear() {
    this.set.clear();
  }

  get size() {
    return this.set.size;
  }
}

/**
 * Normalize history window limit to an even number so user/model turns stay paired.
 * @param {number} rawLimit
 * @returns {number}
 */
function normalizeEvenHistoryLimit(rawLimit) {
  const parsed = Number.parseInt(rawLimit, 10);
  if (!Number.isFinite(parsed) || parsed < 0) return 6;
  if (parsed === 0) return 0;
  return Math.max(2, parsed - (parsed % 2));
}

/**
 * Delete entries whose numeric expiry timestamp has passed.
 * @param {BoundedMap} boundedMap
 * @param {number} now
 */
function pruneExpiredEntries(boundedMap, now) {
  for (const [key, entry] of boundedMap.map.entries()) {
    const expiresAt = typeof entry === 'number' ? entry : entry?.expiresAt;
    if (!Number.isFinite(expiresAt) || expiresAt <= now) {
      boundedMap.map.delete(key);
    }
  }
}

/**
 * Create a memory-bounded in-RAM store for conversation history, cooldowns,
 * human handover pauses, in-flight locks, and bot-sent message IDs.
 *
 * @param {object} [options]
 * @param {number} [options.maxHistoryMessages=6]
 * @param {number} [options.historyTtlMinutes=20]
 * @param {number} [options.cooldownMs=6000]
 * @param {number} [options.pauseMinutesOnHuman=20]
 * @param {number} [options.inFlightTimeoutMs=90000]
 */
export function createBotStore(options = {}) {
  const maxHistoryMessages = normalizeEvenHistoryLimit(
    options.maxHistoryMessages ?? 6
  );
  const historyTtlMs = Math.max(1, Number(options.historyTtlMinutes ?? 20)) * 60_000;
  const cooldownMs = Math.max(0, Number(options.cooldownMs ?? 6000));
  const pauseHumanMs = Math.max(0, Number(options.pauseMinutesOnHuman ?? 20)) * 60_000;
  const inFlightTimeoutMs = Math.max(10_000, Number(options.inFlightTimeoutMs ?? 90_000));

  const historyMap = new BoundedMap(500);
  const cooldownMap = new BoundedMap(1000);
  const humanPausedUntil = new BoundedMap(1000);
  const inFlightUsers = new BoundedMap(300);
  const sentByBotIds = new BoundedSet(500);

  const pruneTimer = setInterval(() => {
    const now = Date.now();
    pruneExpiredEntries(historyMap, now);
    pruneExpiredEntries(cooldownMap, now);
    pruneExpiredEntries(humanPausedUntil, now);
    pruneExpiredEntries(inFlightUsers, now);
  }, 5 * 60_000);

  // Never keep Node alive solely for periodic cache pruning.
  pruneTimer.unref?.();

  /**
   * Read active chat history if still within TTL.
   * @param {string} chatId
   * @returns {Array<{role: 'user'|'model', text: string}>}
   */
  function getHistory(chatId) {
    if (!chatId || maxHistoryMessages === 0) return [];
    const entry = historyMap.get(chatId);
    if (!entry) return [];

    if (entry.expiresAt <= Date.now()) {
      historyMap.delete(chatId);
      return [];
    }

    return entry.messages.slice();
  }

  /**
   * Append a completed user/model turn and enforce the sliding window.
   * @param {string} chatId
   * @param {string} userText
   * @param {string} modelText
   */
  function appendHistory(chatId, userText, modelText) {
    if (!chatId || maxHistoryMessages === 0) return;
    const current = getHistory(chatId);
    current.push(
      { role: 'user', text: userText },
      { role: 'model', text: modelText }
    );

    const trimmed = current.slice(-maxHistoryMessages);
    historyMap.set(chatId, {
      messages: trimmed,
      expiresAt: Date.now() + historyTtlMs
    });
  }

  /**
   * Remove stored conversation history for a chat.
   * @param {string} chatId
   * @returns {boolean}
   */
  function clearHistory(chatId) {
    if (!chatId) return false;
    return historyMap.delete(chatId);
  }

  /**
   * Check whether a sender is still in cooldown.
   * @param {string} senderId
   * @returns {boolean}
   */
  function isOnCooldown(senderId) {
    if (!senderId || cooldownMs <= 0) return false;
    const until = cooldownMap.get(senderId);
    if (!until) return false;
    if (until <= Date.now()) {
      cooldownMap.delete(senderId);
      return false;
    }
    return true;
  }

  /**
   * Start or refresh cooldown for a sender.
   * @param {string} senderId
   */
  function touchCooldown(senderId) {
    if (!senderId || cooldownMs <= 0) return;
    cooldownMap.set(senderId, Date.now() + cooldownMs);
  }

  /**
   * Pause automated bot replies for a chat when the human owner replies manually.
   * @param {string} chatId
   */
  function pauseForHuman(chatId) {
    if (!chatId || pauseHumanMs <= 0) return;
    humanPausedUntil.set(chatId, Date.now() + pauseHumanMs);
  }

  /**
   * Check whether automated replies for a chat are currently paused for human handover.
   * @param {string} chatId
   * @returns {boolean}
   */
  function isHumanPaused(chatId) {
    if (!chatId) return false;
    const until = humanPausedUntil.get(chatId);
    if (!until) return false;
    if (until <= Date.now()) {
      humanPausedUntil.delete(chatId);
      return false;
    }
    return true;
  }

  /**
   * Acquire an in-flight lock for a sender; returns false if already locked.
   * @param {string} senderId
   * @returns {boolean}
   */
  function acquireInFlight(senderId) {
    if (!senderId) return false;
    const now = Date.now();
    const expiresAt = inFlightUsers.get(senderId);
    if (expiresAt && expiresAt > now) {
      return false;
    }
    inFlightUsers.set(senderId, now + inFlightTimeoutMs);
    return true;
  }

  /**
   * Release an in-flight lock for a sender.
   * @param {string} senderId
   */
  function releaseInFlight(senderId) {
    if (!senderId) return;
    inFlightUsers.delete(senderId);
  }

  /**
   * Record a message ID sent by the bot to prevent self-triggering human handover.
   * @param {string} messageId
   */
  function markSentByBot(messageId) {
    if (messageId) {
      sentByBotIds.add(messageId);
    }
  }

  /**
   * Check whether a message ID was sent by the bot.
   * @param {string} messageId
   * @returns {boolean}
   */
  function wasSentByBot(messageId) {
    return Boolean(messageId && sentByBotIds.has(messageId));
  }

  /**
   * Stop background cleanup timer on graceful shutdown.
   */
  function destroy() {
    clearInterval(pruneTimer);
  }

  return {
    historyMap,
    cooldownMap,
    humanPausedUntil,
    inFlightUsers,
    sentByBotIds,
    getHistory,
    appendHistory,
    clearHistory,
    isOnCooldown,
    touchCooldown,
    pauseForHuman,
    isHumanPaused,
    acquireInFlight,
    releaseInFlight,
    markSentByBot,
    wasSentByBot,
    destroy
  };
}
