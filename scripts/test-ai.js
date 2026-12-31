import 'dotenv/config';
import { createAIClient } from '../src/ai.js';

const TEST_PROMPT = 'Halo, balas 1 kalimat singkat dalam bahasa Indonesia.';

/**
 * Format an Indonesian diagnostic message without leaking API keys.
 * @param {unknown} error
 * @returns {string}
 */
function formatFailureReason(error) {
  const status = error?.status;
  const modelLabel = error?.model ? ` (${error.model})` : '';

  if (error?.code === 'CONFIG_MISSING') {
    return 'Konfigurasi AI masih kosong atau masih berisi placeholder (GANTI_... / ID_MODEL_...).';
  }
  if (status === 401) {
    return 'HTTP 401: OPENROUTER_API_KEY salah, belum aktif, atau sudah direvoke.';
  }
  if (status === 404) {
    return `HTTP 404: ID model${modelLabel} salah atau tidak tersedia di OpenRouter.`;
  }
  if (status === 429) {
    return `HTTP 429: Limit tercapai atau antrean model${modelLabel} sedang penuh. Coba lagi atau tambah model lain di OPENROUTER_MODELS.`;
  }
  if (typeof status === 'number' && status >= 500) {
    return `HTTP ${status}: Server provider sedang bermasalah sementara.`;
  }
  if (error?.code === 'TIMEOUT' || error?.name === 'TimeoutError' || error?.name === 'AbortError') {
    return 'Timeout: Provider AI tidak merespons dalam 15 detik.';
  }
  return error?.message || 'Terjadi gangguan jaringan saat menghubungi API AI.';
}

async function main() {
  const ai = createAIClient();
  const status = ai.getConfigStatus();

  if (!status.hasAnyProvider) {
    console.error('[TEST-AI] Gagal: konfigurasi .env belum siap.');
    if (status.openrouterKeyEmpty) {
      console.error('- OPENROUTER_API_KEY masih kosong.');
    } else if (status.openrouterKeyPlaceholder) {
      console.error('- OPENROUTER_API_KEY masih berisi placeholder (GANTI_...).');
    }
    if (status.openrouterModelsEmpty) {
      console.error('- OPENROUTER_MODELS masih kosong.');
    } else if (status.openrouterModelsPlaceholder && status.openrouterModels.length === 0) {
      console.error('- OPENROUTER_MODELS masih berisi placeholder (ID_MODEL_...).');
    }
    console.error('Silakan lengkapi file .env lalu jalankan kembali: npm run test-ai');
    process.exit(1);
  }

  console.log(`[TEST-AI] Mengirim prompt uji: "${TEST_PROMPT}"`);

  try {
    const result = await ai.generateReply({
      history: [],
      message: TEST_PROMPT
    });

    console.log('[TEST-AI] Berhasil!');
    console.log(`Provider : ${result.provider}`);
    console.log(`Model    : ${result.model}`);
    console.log(`Balasan  : ${result.text}`);
  } catch (error) {
    console.error(`[TEST-AI] Gagal: ${formatFailureReason(error)}`);
    process.exit(1);
  }
}

void main();
