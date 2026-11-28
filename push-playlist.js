import 'dotenv/config';
import fs from 'node:fs';
import pg from 'pg';
import { google } from 'googleapis';

const { Pool } = pg;
const pool = new Pool({ connectionString: process.env.DATABASE_URL });

const countryCode = (process.argv[2] || '').toUpperCase();
const playlistTitle = process.argv[3];
const limitSongs = parseInt(process.argv[4] || '180', 10);
const manualPlaylistId = process.argv[5] || null;

if (!countryCode || !playlistTitle) {
  console.error('Cara pakai: node push-playlist.js <KODE_NEGARA> "<JUDUL_PLAYLIST>" [MAX_LAGU]');
  console.error('Contoh:    node push-playlist.js ID "Lagu Indonesia Pilihan" 180');
  process.exit(1);
}

const oauth2Client = new google.auth.OAuth2(
  process.env.YT_CLIENT_ID,
  process.env.YT_CLIENT_SECRET,
  'http://localhost:3000'
);

const tokens = JSON.parse(fs.readFileSync('yt-token.json', 'utf-8'));
oauth2Client.setCredentials(tokens);

const youtube = google.youtube({ version: 'v3', auth: oauth2Client });

// Cari otomatis apakah playlist dengan judul yang sama sudah ada di akun YouTube kamu
async function findPlaylistByTitle(title) {
  let nextPageToken = undefined;
  do {
    const res = await youtube.playlists.list({
      part: ['snippet'],
      mine: true,
      maxResults: 50,
      pageToken: nextPageToken,
    });

    const match = (res.data.items || []).find(
      (pl) => pl.snippet?.title?.trim().toLowerCase() === title.trim().toLowerCase()
    );
    if (match) return match.id;

    nextPageToken = res.data.nextPageToken;
  } while (nextPageToken);

  return null;
}

// Ambil semua videoId yang sudah ada di dalam playlist YouTube
async function getExistingVideoIds(playlistId) {
  const existingIds = new Set();
  let nextPageToken = undefined;

  do {
    const res = await youtube.playlistItems.list({
      part: ['contentDetails'],
      playlistId,
      maxResults: 50,
      pageToken: nextPageToken,
    });

    for (const item of res.data.items || []) {
      if (item.contentDetails?.videoId) {
        existingIds.add(item.contentDetails.videoId);
      }
    }

    nextPageToken = res.data.nextPageToken;
  } while (nextPageToken);

  return existingIds;
}

// Helper insert dengan auto-retry untuk error sementara ("The operation was aborted")
async function insertWithRetry(playlistId, videoId, maxRetries = 3) {
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      await youtube.playlistItems.insert({
        part: ['snippet'],
        requestBody: {
          snippet: {
            playlistId,
            resourceId: {
              kind: 'youtube#video',
              videoId,
            },
          },
        },
      });
      return;
    } catch (err) {
      const msg = err.message || '';
      const isTransient =
        msg.includes('aborted') ||
        msg.includes('500') ||
        msg.includes('503') ||
        msg.includes('ECONNRESET');

      if (isTransient && attempt < maxRetries) {
        await new Promise((r) => setTimeout(r, attempt * 2000));
        continue;
      }
      throw err;
    }
  }
}

async function run() {
  const client = await pool.connect();
  try {
    await client.query(`
      ALTER TABLE songs 
      ADD COLUMN IF NOT EXISTS is_playlist_synced BOOLEAN DEFAULT FALSE;
    `);

    const res = await client.query(
      `SELECT id, title, youtube_video_id 
       FROM songs 
       WHERE country_code = $1 
         AND youtube_video_id IS NOT NULL 
         AND is_playlist_synced = FALSE
         AND status != 'NOT_FOUND'
       ORDER BY id ASC
       LIMIT $2`,
      [countryCode, limitSongs]
    );

    if (res.rows.length === 0) {
      console.log(`Tidak ada lagu tersisa untuk negara ${countryCode}.`);
      return;
    }

    // Gunakan ID manual jika diisi, atau cari otomatis berdasarkan judul playlist
    let playlistId = manualPlaylistId || (await findPlaylistByTitle(playlistTitle));

    if (!playlistId) {
      console.log(
        `Membuat playlist baru "${playlistTitle}" di YouTube untuk ${res.rows.length} lagu...`
      );
      const plRes = await youtube.playlists.insert({
        part: ['snippet', 'status'],
        requestBody: {
          snippet: {
            title: playlistTitle,
            description: `Auto-generated playlist (${countryCode}) from Neon DB`,
          },
          status: {
            privacyStatus: 'unlisted',
          },
        },
      });
      playlistId = plRes.data.id;
      console.log(
        `Playlist berhasil dibuat! Link: https://music.youtube.com/playlist?list=${playlistId}\n`
      );
    } else {
      console.log(
        `Melanjutkan ke playlist existing "${playlistTitle}": https://music.youtube.com/playlist?list=${playlistId}\n`
      );
    }

    const existingVideoIds = await getExistingVideoIds(playlistId);
    if (existingVideoIds.size > 0) {
      console.log(`Ditemukan ${existingVideoIds.size} lagu yang sudah ada di dalam playlist.\n`);
    }

    let added = 0;
    let skippedExisting = 0;
    let notFoundCount = 0;
    let failedCount = 0;

    for (const song of res.rows) {
      if (existingVideoIds.has(song.youtube_video_id)) {
        await client.query(`UPDATE songs SET is_playlist_synced = TRUE WHERE id = $1`, [song.id]);
        skippedExisting++;
        console.log(` -> [Sudah Ada] "${song.title}" dilewati & ditandai synced.`);
        continue;
      }

      try {
        await insertWithRetry(playlistId, song.youtube_video_id);
        await client.query(`UPDATE songs SET is_playlist_synced = TRUE WHERE id = $1`, [song.id]);
        existingVideoIds.add(song.youtube_video_id);
        added++;
        console.log(`[${added}/${res.rows.length}] Masuk: ${song.title}`);

        await new Promise((r) => setTimeout(r, 1200));
      } catch (err) {
        const msg = err.message || '';
        if (msg.includes('Video not found') || msg.includes('forbidden')) {
          await client.query(`UPDATE songs SET status = 'NOT_FOUND' WHERE id = $1`, [song.id]);
          notFoundCount++;
          console.warn(
            ` -> [Dihapus/Private] "${song.title}" (${song.youtube_video_id}) ditandai NOT_FOUND.`
          );
        } else {
          failedCount++;
          console.error(` -> [Gagal Sementara] "${song.title}": ${msg}`);
        }

        if (msg.includes('quotaExceeded')) {
          console.log(
            '\nKuota harian YouTube API habis. Jalankan lagi besok untuk melanjutkan sisanya.'
          );
          break;
        }
      }
    }

    console.log(
      `\nRingkasan: ${added} baru masuk | ${skippedExisting} sudah ada di playlist | ${notFoundCount} hilang/private | ${failedCount} gagal sementara.`
    );
  } finally {
    client.release();
    await pool.end();
  }
}

run();
