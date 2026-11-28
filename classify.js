import 'dotenv/config';
import pg from 'pg';
import { GoogleGenAI, Type } from '@google/genai';

const { Pool } = pg;
const pool = new Pool({ connectionString: process.env.DATABASE_URL });
const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });

const BATCH_SIZE = 50;
let ACTIVE_MODELS = [];

// Ambil otomatis semua model Gemini teks yang aktif di API Key kamu
async function loadAvailableModels() {
  const pager = await ai.models.list();
  const candidates = [];

  for await (const m of pager) {
    const name = (m.name || '').replace(/^models\//, '');
    const supportsText = m.supportedActions?.includes('generateContent');
    const isExcluded =
      /(embedding|imagen|veo|tts|audio|image|vision|robotics|computer-use|deep-research)/i.test(
        name
      );

    if (name.startsWith('gemini-') && supportsText && !isExcluded) {
      candidates.push(name);
    }
  }

  // Urutkan: prioritaskan model flash / lite dulu agar cepat & hemat kuota, lalu model lainnya
  candidates.sort((a, b) => {
    const score = (n) => (n.includes('flash') ? 0 : n.includes('lite') ? 1 : 2);
    return score(a) - score(b);
  });

  ACTIVE_MODELS = candidates.length > 0 ? candidates : ['gemini-3.8-flash'];
  console.log('Model aktif terdeteksi:', ACTIVE_MODELS.join(', '));
}

async function callModel(modelName, prompt, disableThinking = true) {
  const config = {
    responseMimeType: 'application/json',
    responseSchema: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          id: { type: Type.INTEGER },
          country_code: { type: Type.STRING },
          country: { type: Type.STRING },
        },
        required: ['id', 'country_code', 'country'],
      },
    },
  };

  if (disableThinking) {
    config.thinkingConfig = { thinkingBudget: 0 };
  }

  return await ai.models.generateContent({
    model: modelName,
    contents: prompt,
    config,
  });
}

async function generateWithRotation(prompt) {
  let lastError;
  for (const modelName of ACTIVE_MODELS) {
    try {
      return await callModel(modelName, prompt, true);
    } catch (err) {
      const msg = err.message || '';
      // Jika model tertentu (misal varian Pro) tidak mengizinkan thinkingBudget: 0, coba ulang tanpa setting itu
      if (msg.includes('thinking') || msg.includes('budget')) {
        try {
          return await callModel(modelName, prompt, false);
        } catch (retryErr) {
          lastError = retryErr;
        }
      } else {
        lastError = err;
      }

      console.log(
        ` -> Model ${modelName} dilewati (${err.status || 'sibuk/error'}), pindah ke model berikutnya...`
      );
    }
  }
  throw lastError;
}

async function processBatch() {
  const client = await pool.connect();
  try {
    const res = await client.query(
      `SELECT id, title, artist FROM songs WHERE country_code IS NULL LIMIT $1`,
      [BATCH_SIZE]
    );

    if (res.rows.length === 0) {
      console.log('Selesai! Semua lagu di tabel songs sudah diklasifikasikan.');
      return false;
    }

    const startTime = Date.now();
    console.log(`Memproses ${res.rows.length} lagu...`);

    const prompt = `Tentukan negara asal artis/lagu berikut dalam format kode ISO 3166-1 alpha-2 (2 huruf kapital, contoh: ID, US, GB, KR, JP, MY) dan nama negaranya dalam bahasa Inggris (contoh: Indonesia, United States, United Kingdom, South Korea, Japan, Malaysia). Jika tidak diketahui, isi "UNKNOWN".\n\nDaftar lagu:\n${JSON.stringify(res.rows)}`;

    const response = await generateWithRotation(prompt);
    const results = JSON.parse(response.text);

    if (results.length > 0) {
      const ids = results.map((r) => r.id);
      const codes = results.map((r) => r.country_code.toUpperCase());
      const countries = results.map((r) => r.country);

      await client.query(
        `UPDATE songs AS s
         SET country_code = v.code,
             country = v.country
         FROM UNNEST($1::int[], $2::text[], $3::text[]) AS v(id, code, country)
         WHERE s.id = v.id`,
        [ids, codes, countries]
      );
    }

    const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);
    console.log(`Berhasil update ${results.length} baris dalam ${elapsed} detik.`);
    return true;
  } finally {
    client.release();
  }
}

async function runAll() {
  await loadAvailableModels();

  let hasMore = true;
  while (hasMore) {
    try {
      hasMore = await processBatch();
      if (hasMore) await new Promise((r) => setTimeout(r, 4000));
    } catch (err) {
      console.error('Semua model sedang sibuk/limit:', err.message);
      console.log('Menunggu 20 detik sebelum mencoba ulang...');
      await new Promise((r) => setTimeout(r, 20000));
    }
  }
  await pool.end();
}

runAll();
