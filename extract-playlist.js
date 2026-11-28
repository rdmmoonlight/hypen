import 'dotenv/config';
import fs from 'node:fs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import pg from 'pg';

const execFileAsync = promisify(execFile);
const { Pool } = pg;
const pool = new Pool({ connectionString: process.env.DATABASE_URL });

// Cek file 'url' atau 'url.txt'
const urlFile = fs.existsSync('url') ? 'url' : fs.existsSync('url.txt') ? 'url.txt' : null;

if (!urlFile) {
  console.error(
    'File "url" atau "url.txt" tidak ditemukan. Buat file tersebut dan isi dengan daftar URL playlist (1 URL per baris).'
  );
  process.exit(1);
}

// Baca daftar URL, abaikan baris kosong dan komentar (#)
const urls = fs
  .readFileSync(urlFile, 'utf-8')
  .split(/\r?\n/)
  .map((line) => line.trim())
  .filter((line) => line.length > 0 && !line.startsWith('#'));

if (urls.length === 0) {
  console.error(`File "${urlFile}" masih kosong.`);
  process.exit(1);
}

function cleanArtist(uploader) {
  if (!uploader) return null;
  return uploader.replace(/\s*-\s*Topic$/i, '').trim();
}

function getBestThumbnail(thumbnails, videoId) {
  if (Array.isArray(thumbnails) && thumbnails.length > 0) {
    return thumbnails[thumbnails.length - 1].url;
  }
  return `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`;
}

async function extractPlaylist(client, playlistUrl, index, total) {
  console.log(`\n[${index}/${total}] Mengambil metadata: ${playlistUrl}`);

  const { stdout } = await execFileAsync(
    'yt-dlp',
    ['--flat-playlist', '--dump-single-json', '--no-warnings', playlistUrl],
    { maxBuffer: 1024 * 1024 * 50 }
  );

  const data = JSON.parse(stdout);
  const entries = data.entries || [];

  if (entries.length === 0) {
    console.log(' -> Tidak ada lagu ditemukan (pastikan playlist Public/Unlisted).');
    return;
  }

  let inserted = 0;
  let skipped = 0;

  for (const item of entries) {
    if (!item.id || item.title === '[Deleted video]' || item.title === '[Private video]') {
      skipped++;
      continue;
    }

    const title = item.title;
    const artist = cleanArtist(item.uploader || item.channel);
    const coverUrl = getBestThumbnail(item.thumbnails, item.id);
    const durationSeconds = item.duration ? Math.round(item.duration) : null;
    const youtubeVideoId = item.id;

    const res = await client.query(
      `INSERT INTO songs (title, artist, cover_url, duration_seconds, youtube_video_id)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (youtube_video_id) WHERE youtube_video_id IS NOT NULL DO NOTHING`,
      [title, artist, coverUrl, durationSeconds, youtubeVideoId]
    );

    if (res.rowCount > 0) {
      inserted++;
    } else {
      skipped++;
    }
  }

  console.log(` -> Playlist "${data.title}": +${inserted} lagu baru masuk | ${skipped} dilewati.`);
}

async function runAll() {
  console.log(`Ditemukan ${urls.length} URL playlist di file "${urlFile}".`);
  const client = await pool.connect();

  try {
    for (let i = 0; i < urls.length; i++) {
      try {
        await extractPlaylist(client, urls[i], i + 1, urls.length);
      } catch (err) {
        console.error(` -> Gagal memproses URL ini (${urls[i]}):`, err.message);
      }
    }
    console.log('\nSemua playlist selesai diproses!');
  } finally {
    client.release();
    await pool.end();
  }
}

runAll();
