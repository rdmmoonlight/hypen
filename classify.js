import 'dotenv/config';
import pg from 'pg';
import { GoogleGenAI, Type } from '@google/genai';

const { Pool } = pg;
const pool = new Pool({ connectionString: process.env.DATABASE_URL });
const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });

const BATCH_SIZE = 30; // Proses 30 lagu dalam 1x tembak API

async function processBatch() {
  const client = await pool.connect();
  try {
    // 1. Ambil lagu yang belum punya country_code
    // Sesuaikan nama kolom 'id' dan 'title' dengan tabel kamu
    const res = await client.query(
      `SELECT id, title FROM songs WHERE country_code IS NULL LIMIT $1`,
      [BATCH_SIZE]
    );

    if (res.rows.length === 0) {
      console.log('Selesai! Semua lagu sudah diklasifikasikan.');
      return false;
    }

    console.log(`Memproses ${res.rows.length} lagu...`);

    // 2. Minta Gemini menebak kode negara asal artis/lagu (ISO 3166-1 alpha-2)
    const prompt = `Tentukan kode negara asal artis atau bahasa utama lagu berikut menggunakan kode ISO 2 huruf (contoh: ID untuk Indonesia, US untuk Amerika, KR untuk Korea Selatan, JP untuk Jepang, GB untuk Inggris, MY untuk Malaysia, dll). Jika benar-benar tidak diketahui, isi "UNKNOWN".\n\nDaftar lagu:\n${JSON.stringify(res.rows)}`;

    const response = await ai.models.generateContent({
      model: 'gemini-3.8-flash',
      contents: prompt,
      config: {
        responseMimeType: 'application/json',
        responseSchema: {
          type: Type.ARRAY,
          items: {
            type: Type.OBJECT,
            properties: {
              id: { type: Type.INTEGER }, // Ubah ke Type.STRING jika id tabel kamu berupa UUID/varchar
              country_code: { type: Type.STRING },
            },
            required: ['id', 'country_code'],
          },
        },
      },
    });

    const results = JSON.parse(response.text);

    // 3. Update hasil ke database Neon
    for (const item of results) {
      await client.query(`UPDATE songs SET country_code = $1 WHERE id = $2`, [
        item.country_code.toUpperCase(),
        item.id,
      ]);
    }

    console.log(`Berhasil update ${results.length} baris.`);
    return true;
  } finally {
    client.release();
  }
}

async function runAll() {
  let hasMore = true;
  while (hasMore) {
    try {
      hasMore = await processBatch();
      // Jeda 4 detik antar batch agar aman dari rate limit Free Tier (15 RPM)
      if (hasMore) await new Promise((r) => setTimeout(r, 4000));
    } catch (err) {
      console.error('Terjadi error pada batch ini:', err.message);
      break;
    }
  }
  await pool.end();
}

runAll();
