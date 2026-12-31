const OPENROUTER_CHAT_URL = 'https://openrouter.ai/api/v1/chat/completions';
const GEMINI_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta/models';
const GROQ_CHAT_URL = 'https://api.groq.com/openai/v1/chat/completions';
const REQUEST_TIMEOUT_MS = 15_000;

export const SYSTEM_PROMPT =
  'Kamu adalah asisten AI pribadi milik Satrio di WhatsApp. ' +
  'Jawablah langsung ke inti dalam bahasa Indonesia yang santai, sopan, dan singkat (maksimal 2-4 kalimat pendek kecuali diminta detail) agar nyaman dibaca di chat WhatsApp. ' +
  'Untuk urusan pribadi, sensitif, atau mendesak, arahkan lawan bicara untuk menunggu atau menghubungi Satrio secara langsung.';

/**
 * Return true when an env value is empty or still holds a template placeholder.
 * @param {string|undefined} value
 * @returns {boolean}
 */
export function isPlaceholderValue(value) {
  const trimmed = typeof value === 'string' ? value.trim() : '';
  if (!trimmed) return true;
  return /^(ganti_|id_model_|your_[a-z0-9_]+_here)/i.test(trimmed);
}

/**
 * Normalize environment values and treat unfilled placeholders as empty strings.
 * @param {string|undefined} value
 * @returns {string}
 */
function readConfiguredValue(value) {
  const trimmed = typeof value === 'string' ? value.trim() : '';
  return isPlaceholderValue(trimmed) ? '' : trimmed;
}

/**
 * Parse comma-separated model IDs while separating real IDs from placeholders.
 * @param {string|undefined} rawValue
 * @returns {{models: string[], hasPlaceholder: boolean, isEmpty: boolean}}
 */
function parseModelList(rawValue) {
  const rawItems = String(rawValue || '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);

  const models = [];
  let hasPlaceholder = false;
  for (const item of rawItems) {
    if (isPlaceholderValue(item)) {
      hasPlaceholder = true;
    } else {
      models.push(item);
    }
  }

  return {
    models,
    hasPlaceholder,
    isEmpty: rawItems.length === 0
  };
}

/**
 * Redact known API secrets before writing any diagnostic message to logs.
 * @param {string} message
 * @param {string[]} secrets
 * @returns {string}
 */
function redactSecrets(message, secrets) {
  let output = String(message || '');
  for (const secret of secrets) {
    if (secret) {
      output = output.split(secret).join('[REDACTED]');
    }
  }
  return output;
}

/**
 * Classify an upstream provider failure into a concise reason for logs.
 * @param {unknown} error
 * @returns {string}
 */
function classifyErrorReason(error) {
  if (!error) return 'error tidak diketahui';
  if (error.name === 'TimeoutError' || error.name === 'AbortError') {
    return `timeout (${REQUEST_TIMEOUT_MS}ms)`;
  }
  if (typeof error.status === 'number') {
    if (error.status === 401) return 'HTTP 401 (API key tidak valid/revoked)';
    if (error.status === 404) return 'HTTP 404 (model tidak ditemukan/tidak tersedia)';
    if (error.status === 429) return 'HTTP 429 (rate limit / antrean penuh)';
    if (error.status >= 500) return `HTTP ${error.status} (server error)`;
    return `HTTP ${error.status}`;
  }
  if (error.code === 'EMPTY_RESPONSE') {
    if (error.finishReason === 'length') {
      return 'balasan kosong (finish_reason=length: token habis untuk reasoning/output, naikkan MAX_OUTPUT_TOKENS)';
    }
    return 'balasan kosong';
  }
  return 'error jaringan / fetch';
}

/**
 * Measure character length of a reasoning field without dumping raw text.
 * @param {unknown} value
 * @returns {number}
 */
function getSafeCharLength(value) {
  if (typeof value === 'string') return value.length;
  if (Array.isArray(value)) {
    return value.reduce((sum, item) => sum + getSafeCharLength(item), 0);
  }
  if (value && typeof value === 'object') {
    if (typeof value.text === 'string') return value.text.length;
    if (typeof value.summary === 'string') return value.summary.length;
    return JSON.stringify(value).length;
  }
  return 0;
}

/**
 * Build a concise, secret-free diagnostic summary when OpenRouter returns empty content.
 * Logs only finish_reason, message key names, reasoning field presence/lengths, and usage.
 * @param {object} data
 * @param {string[]} secrets
 * @returns {{finishReason: string, summary: string}}
 */
function summarizeEmptyOpenRouterResponse(data, secrets) {
  const choice = data?.choices?.[0];
  const finishReason =
    typeof choice?.finish_reason === 'string' && choice.finish_reason
      ? choice.finish_reason
      : 'tidak diketahui';
  const message =
    choice?.message && typeof choice.message === 'object' ? choice.message : null;
  const messageKeys = message ? Object.keys(message) : [];

  const reasoningFields = ['reasoning', 'reasoning_content', 'reasoning_details'];
  const reasoningMeta = message
    ? reasoningFields.map((field) => {
        if (!Object.prototype.hasOwnProperty.call(message, field) || message[field] == null) {
          return `${field}=tidak`;
        }
        return `${field}=ada(${getSafeCharLength(message[field])} chars)`;
      })
    : ['message=tidak_ada'];

  const usagePart =
    data?.usage && typeof data.usage === 'object'
      ? redactSecrets(JSON.stringify(data.usage), secrets)
      : 'tidak ada';

  return {
    finishReason,
    summary:
      `finish_reason=${finishReason}, ` +
      `messageKeys=[${messageKeys.join(', ')}], ` +
      `${reasoningMeta.join(', ')}, ` +
      `usage=${usagePart}`
  };
}

/**
 * Extract clean assistant text from OpenAI-compatible chat completion payloads.
 * @param {object} data
 * @returns {string}
 */
function extractOpenAICompatibleText(data) {
  const rawContent = data?.choices?.[0]?.message?.content;
  let text = '';

  if (typeof rawContent === 'string') {
    text = rawContent;
  } else if (Array.isArray(rawContent)) {
    text = rawContent
      .map((part) => {
        if (typeof part === 'string') return part;
        if (!part || part.thought === true || part.type === 'thinking' || part.type === 'reasoning') {
          return '';
        }
        return typeof part.text === 'string' ? part.text : '';
      })
      .join('');
  }

  // Strip reasoning tags if a free reasoning model emits them inline.
  return text.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
}

/**
 * Build a provider-tagged Error so callers and test scripts can inspect status/model safely.
 * @param {string} message
 * @param {object} [meta]
 * @returns {Error}
 */
function createProviderError(message, meta = {}) {
  const err = new Error(message);
  if (meta.status !== undefined) err.status = meta.status;
  if (meta.code !== undefined) err.code = meta.code;
  if (meta.provider !== undefined) err.provider = meta.provider;
  if (meta.model !== undefined) err.model = meta.model;
  if (meta.finishReason !== undefined) err.finishReason = meta.finishReason;
  return err;
}

/**
 * Create a lightweight native-fetch AI client with OpenRouter model rotation as primary
 * and optional Gemini/Groq fallbacks.
 *
 * @param {object} [options]
 * @param {string} [options.openrouterApiKey]
 * @param {string} [options.openrouterModels]
 * @param {string} [options.openrouterSiteUrl]
 * @param {string} [options.openrouterAppName]
 * @param {string} [options.geminiApiKey]
 * @param {string} [options.geminiModel]
 * @param {string} [options.groqApiKey]
 * @param {string} [options.groqModel]
 * @param {number} [options.maxOutputTokens=260]
 * @param {string} [options.systemPrompt]
 */
export function createAIClient(options = {}) {
  const rawOpenrouterKey = options.openrouterApiKey ?? process.env.OPENROUTER_API_KEY;
  const rawOpenrouterModels = options.openrouterModels ?? process.env.OPENROUTER_MODELS;
  const openrouterApiKey = readConfiguredValue(rawOpenrouterKey);
  const openrouterModelInfo = parseModelList(rawOpenrouterModels);
  const openrouterModels = openrouterModelInfo.models;
  const openrouterSiteUrl = readConfiguredValue(
    options.openrouterSiteUrl ?? process.env.OPENROUTER_SITE_URL
  );
  const openrouterAppName = readConfiguredValue(
    options.openrouterAppName ?? process.env.OPENROUTER_APP_NAME
  );

  const geminiApiKey = readConfiguredValue(options.geminiApiKey ?? process.env.GEMINI_API_KEY);
  const geminiModel = readConfiguredValue(options.geminiModel ?? process.env.GEMINI_MODEL);
  const groqApiKey = readConfiguredValue(options.groqApiKey ?? process.env.GROQ_API_KEY);
  const groqModel = readConfiguredValue(options.groqModel ?? process.env.GROQ_MODEL);

  const parsedMaxTokens = Number.parseInt(
    options.maxOutputTokens ?? process.env.MAX_OUTPUT_TOKENS ?? '260',
    10
  );
  const maxOutputTokens =
    Number.isFinite(parsedMaxTokens) && parsedMaxTokens > 0 ? parsedMaxTokens : 260;

  const systemPrompt = options.systemPrompt || SYSTEM_PROMPT;
  const secrets = [openrouterApiKey, geminiApiKey, groqApiKey];

  const isOpenRouterReady = Boolean(openrouterApiKey && openrouterModels.length > 0);
  const isGeminiReady = Boolean(geminiApiKey && geminiModel);
  const isGroqReady = Boolean(groqApiKey && groqModel);
  const hasAnyProvider = isOpenRouterReady || isGeminiReady || isGroqReady;

  /**
   * Return structured configuration readiness details without exposing secrets.
   */
  function getConfigStatus() {
    const rawKeyTrimmed = typeof rawOpenrouterKey === 'string' ? rawOpenrouterKey.trim() : '';
    return {
      isOpenRouterReady,
      openrouterKeyEmpty: !rawKeyTrimmed,
      openrouterKeyPlaceholder: Boolean(rawKeyTrimmed && isPlaceholderValue(rawKeyTrimmed)),
      openrouterModelsEmpty: openrouterModelInfo.isEmpty,
      openrouterModelsPlaceholder: openrouterModelInfo.hasPlaceholder,
      openrouterModels,
      isGeminiReady,
      isGroqReady,
      hasAnyProvider
    };
  }

  /**
   * Log clear startup validation summary and return whether at least one AI provider is usable.
   * @param {Console} [log=console]
   * @returns {boolean}
   */
  function validateConfig(log = console) {
    const status = getConfigStatus();

    if (status.openrouterKeyEmpty) {
      log.error('[AI] OPENROUTER_API_KEY masih kosong di .env.');
    } else if (status.openrouterKeyPlaceholder) {
      log.error('[AI] OPENROUTER_API_KEY di .env masih berisi placeholder (GANTI_...).');
    }

    if (status.openrouterModelsEmpty) {
      log.error('[AI] OPENROUTER_MODELS masih kosong di .env.');
    } else if (status.openrouterModelsPlaceholder && status.openrouterModels.length === 0) {
      log.error('[AI] OPENROUTER_MODELS di .env masih berisi placeholder (ID_MODEL_...).');
    }

    if (isOpenRouterReady) {
      log.log(`[AI] OpenRouter aktif (${openrouterModels.length} model: ${openrouterModels.join(', ')}).`);
    }
    if (isGeminiReady) {
      log.log(`[AI] Fallback Gemini aktif (model: ${geminiModel}).`);
    }
    if (isGroqReady) {
      log.log(`[AI] Fallback Groq aktif (model: ${groqModel}).`);
    }

    if (!hasAnyProvider) {
      log.error(
        '[AI] Tidak ada provider AI yang siap. Isi OPENROUTER_API_KEY & OPENROUTER_MODELS (atau provider cadangan GEMINI_*/GROQ_*) di .env.'
      );
    }

    return hasAnyProvider;
  }

  /**
   * Build OpenAI-compatible chat messages array from sliding window history + prompt.
   * @param {Array<{role: 'user'|'model', text: string}>} history
   * @param {string} userMessage
   */
  function buildChatMessages(history, userMessage) {
    return [
      { role: 'system', content: systemPrompt },
      ...history.map((item) => ({
        role: item.role === 'model' ? 'assistant' : 'user',
        content: item.text
      })),
      { role: 'user', content: userMessage }
    ];
  }

  /**
   * Call OpenRouter chat completions API for one specific model ID.
   * @param {string} model
   * @param {Array<{role: 'user'|'model', text: string}>} history
   * @param {string} userMessage
   * @returns {Promise<string>}
   */
  async function callOpenRouterModel(model, history, userMessage) {
    const headers = {
      Authorization: `Bearer ${openrouterApiKey}`,
      'Content-Type': 'application/json'
    };
    if (openrouterSiteUrl) {
      headers['HTTP-Referer'] = openrouterSiteUrl;
    }
    if (openrouterAppName) {
      headers['X-Title'] = openrouterAppName;
    }

    const response = await fetch(OPENROUTER_CHAT_URL, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model,
        messages: buildChatMessages(history, userMessage),
        max_tokens: maxOutputTokens,
        temperature: 0.7
      }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
    });

    if (!response.ok) {
      const rawBody = await response.text().catch(() => '');
      throw createProviderError(
        `OpenRouter HTTP ${response.status} (${model}): ${redactSecrets(rawBody.slice(0, 200), secrets)}`,
        { status: response.status, provider: 'openrouter', model }
      );
    }

    const data = await response.json();
    const text = extractOpenAICompatibleText(data);

    if (!text) {
      const { finishReason, summary } = summarizeEmptyOpenRouterResponse(data, secrets);
      console.warn(`[AI] Metadata balasan kosong OpenRouter (${model}): ${summary}`);

      const emptyMsg =
        finishReason === 'length'
          ? `OpenRouter (${model}) mengembalikan balasan kosong karena finish_reason=length (token habis untuk reasoning/output, naikkan MAX_OUTPUT_TOKENS di .env)`
          : `OpenRouter (${model}) mengembalikan balasan kosong`;

      throw createProviderError(emptyMsg, {
        code: 'EMPTY_RESPONSE',
        provider: 'openrouter',
        model,
        finishReason
      });
    }

    return text;
  }

  /**
   * Call optional Google Gemini REST API (`generateContent`) with key in `x-goog-api-key` header.
   * Filters out `thought: true` parts so model thinking scratchpads are never forwarded.
   * @param {Array<{role: 'user'|'model', text: string}>} history
   * @param {string} userMessage
   * @returns {Promise<string>}
   */
  async function callGemini(history, userMessage) {
    const endpoint = `${GEMINI_BASE_URL}/${encodeURIComponent(geminiModel)}:generateContent`;
    const contents = [
      ...history.map((item) => ({
        role: item.role === 'model' ? 'model' : 'user',
        parts: [{ text: item.text }]
      })),
      {
        role: 'user',
        parts: [{ text: userMessage }]
      }
    ];

    const response = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': geminiApiKey
      },
      body: JSON.stringify({
        systemInstruction: {
          parts: [{ text: systemPrompt }]
        },
        contents,
        generationConfig: {
          maxOutputTokens,
          temperature: 0.7
        }
      }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
    });

    if (!response.ok) {
      const rawBody = await response.text().catch(() => '');
      throw createProviderError(
        `Gemini HTTP ${response.status}: ${redactSecrets(rawBody.slice(0, 200), secrets)}`,
        { status: response.status, provider: 'gemini', model: geminiModel }
      );
    }

    const data = await response.json();
    const parts = data?.candidates?.[0]?.content?.parts;
    const text = Array.isArray(parts)
      ? parts
          .filter((part) => part && part.thought !== true && typeof part.text === 'string')
          .map((part) => part.text)
          .join('')
          .trim()
      : '';

    if (!text) {
      throw createProviderError('Gemini mengembalikan balasan kosong', {
        code: 'EMPTY_RESPONSE',
        provider: 'gemini',
        model: geminiModel
      });
    }

    return text;
  }

  /**
   * Call optional Groq OpenAI-compatible chat completions API.
   * @param {Array<{role: 'user'|'model', text: string}>} history
   * @param {string} userMessage
   * @returns {Promise<string>}
   */
  async function callGroq(history, userMessage) {
    const response = await fetch(GROQ_CHAT_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${groqApiKey}`
      },
      body: JSON.stringify({
        model: groqModel,
        messages: buildChatMessages(history, userMessage),
        max_tokens: maxOutputTokens,
        temperature: 0.7
      }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
    });

    if (!response.ok) {
      const rawBody = await response.text().catch(() => '');
      throw createProviderError(
        `Groq HTTP ${response.status}: ${redactSecrets(rawBody.slice(0, 200), secrets)}`,
        { status: response.status, provider: 'groq', model: groqModel }
      );
    }

    const data = await response.json();
    const text = extractOpenAICompatibleText(data);

    if (!text) {
      throw createProviderError('Groq mengembalikan balasan kosong', {
        code: 'EMPTY_RESPONSE',
        provider: 'groq',
        model: groqModel
      });
    }

    return text;
  }

  /**
   * Generate an AI reply by rotating through configured OpenRouter models, then
   * optionally falling back to Gemini and Groq only if their keys & models are configured.
   *
   * @param {object} params
   * @param {Array<{role: 'user'|'model', text: string}>} [params.history=[]]
   * @param {string} params.message
   * @returns {Promise<{text: string, provider: 'openrouter'|'gemini'|'groq', model: string}>}
   */
  async function generateReply({ history = [], message }) {
    if (!hasAnyProvider) {
      throw createProviderError(
        'Konfigurasi AI belum lengkap atau masih placeholder (cek OPENROUTER_API_KEY & OPENROUTER_MODELS di .env).',
        { code: 'CONFIG_MISSING' }
      );
    }

    let lastError = null;

    if (isOpenRouterReady) {
      for (const model of openrouterModels) {
        try {
          const text = await callOpenRouterModel(model, history, message);
          return { text, provider: 'openrouter', model };
        } catch (err) {
          lastError = err;
          const reason = classifyErrorReason(err);
          console.warn(`[AI] OpenRouter gagal (${model}): ${reason}`);

          // Invalid/revoked key affects every model under the same key; stop rotating OpenRouter.
          if (err?.status === 401) {
            break;
          }
        }
      }
    }

    if (isGeminiReady) {
      try {
        console.warn('[AI] Mencoba fallback Gemini...');
        const text = await callGemini(history, message);
        return { text, provider: 'gemini', model: geminiModel };
      } catch (err) {
        lastError = err;
        console.warn(`[AI] Gemini gagal (${geminiModel}): ${classifyErrorReason(err)}`);
      }
    }

    if (isGroqReady) {
      try {
        console.warn('[AI] Mencoba fallback Groq...');
        const text = await callGroq(history, message);
        return { text, provider: 'groq', model: groqModel };
      } catch (err) {
        lastError = err;
        console.warn(`[AI] Groq gagal (${groqModel}): ${classifyErrorReason(err)}`);
      }
    }

    const reason = classifyErrorReason(lastError);
    const derivedCode =
      lastError?.name === 'TimeoutError' || lastError?.name === 'AbortError'
        ? 'TIMEOUT'
        : lastError?.code;
    throw createProviderError(`Semua provider AI gagal (${reason}).`, {
      status: lastError?.status,
      code: derivedCode,
      provider: lastError?.provider,
      model: lastError?.model,
      finishReason: lastError?.finishReason
    });
  }

  return {
    getConfigStatus,
    validateConfig,
    generateReply
  };
}
