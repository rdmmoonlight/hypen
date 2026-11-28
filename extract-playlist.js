import 'dotenv/config';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import pg from 'pg';

const execFileAsync = promisify(execFile);
const { Pool } = pg;
const pool = new Pool({ connectionString: process.env.DATABASE_URL });

const playlistUrl = process.argv[2];

if (!playlistUrl) {
  console.error('Cara pakai: node extract-playlist.js "URL_PLAYLIST_YOUTUBE_ATAU_YT_MUSIC"');
  process.exit(1);
}

// Membersihkan sufiks channel YouTube Music seperti " - Topic"
function cleanArtist(uploader) {
  if (!uploader) return null;
  return uploader.replace(/\s*-\s*Topic$/i, '').trim();
}

// Mengambil thumbnail resolusi terbaik
function getBestThumbnail(thumbnails, videoId) {
  if (Array.isArray(thumbnails) && thumbnails.length > 0) {
    return thumbnails[thumbnails.length - 1].url;
  }
  return `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`;
}

async function run() {
  console.log('Mengambil metadata playlist dari YouTube / YT Music...');

  // --flat-playlist mengambil metadata seluruh playlist dalam hitungan detik tanpa download video
  const { stdout } = await execFileAsync(
    'yt-dlp',
    ['--flat-playlist', '--dump-single-json', '--no-warnings', playlistUrl],
    { maxBuffer: 1024 * 1024 * 50 } // Buffer 50MB untuk playlist berisi ribuan lagu
  );

  const data = JSON.parse(stdout);
  const entries = data.entries || [];

  if (entries.length === 0) {
    console.log('Tidak ada lagu ditemukan. Pastikan playlist bersifat Public atau Unlisted.');
    return;
  }

  console.log(`Playlist: "${data.title}" (${entries.length} lagu ditemukan). Menyimpan ke Neon...`);

  const client = await pool.connect();
  let inserted = 0;
  let skipped = 0;

  try {
    for (const item of entries) {
      // Lewati video yang dihapus atau private
      if (!item.id || item.title === '[Deleted video]' || item.title === '[Private video]') {
        skipped++;
        continue;
      }

      const title = item.title;
      const artist = cleanArtist(item.uploader || item.channel);
      const coverUrl = getBestThumbnail(item.thumbnails, item.id);
      const durationSeconds = item.duration ? Math.round(item.duration) : null;
      const youtubeVideoId = item.id;

      // Kolom id, created_at, status ('PENDING'), dan is_downloaded (false) otomatis diisi default DB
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

    console.log(
      `Selesai! Berhasil masuk: ${inserted} lagu baru | Dilewati (duplikat/private): ${skipped} lagu.`
    );
  } finally {
    client.release();
    await pool.end();
  }
}

run().catch((err) => {
  console.error('Gagal mengekstrak playlist:', err.message);
  process.exit(1);
});
