import 'dotenv/config';
import fs from 'node:fs';
import pg from 'pg';
import { google } from 'googleapis';

const { Pool } = pg;
const pool = new Pool({ connectionString: process.env.DATABASE_URL });

const oauth2Client = new google.auth.OAuth2(
  process.env.YT_CLIENT_ID,
  process.env.YT_CLIENT_SECRET,
  'http://localhost:3000'
);

if (!fs.existsSync('yt-token.json')) {
  console.error('File yt-token.json tidak ditemukan. Jalankan "node auth-yt.js" terlebih dahulu.');
  process.exit(1);
}

const tokens = JSON.parse(fs.readFileSync('yt-token.json', 'utf-8'));
oauth2Client.setCredentials(tokens);

const youtube = google.youtube({ version: 'v3', auth: oauth2Client });

// Bersihkan sufiks "- Topic" khas YouTube Music
function cleanArtist(channelTitle) {
  if (!channelTitle) return null;
  return channelTitle.replace(/\s*-\s*Topic$/i, '').trim();
}

// Ambil thumbnail resolusi tertinggi yang tersedia
function getBestThumbnail(thumbnails, videoId) {
  if (thumbnails) {
    return (
      thumbnails.maxres?.url ||
      thumbnails.standard?.url ||
      thumbnails.high?.url ||
      thumbnails.medium?.url ||
      thumbnails.default?.url
    );
  }
  return `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`;
}

// Konversi durasi ISO 8601 (misal "PT3M45S") ke detik
function parseISODuration(iso) {
  if (!iso) return null;
  const match = iso.match(/PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?/);
  if (!match) return null;
  const hours = parseInt(match[1] || '0', 10);
  const minutes = parseInt(match[2] || '0', 10);
  const seconds = parseInt(match[3] || '0', 10);
  return hours * 3600 + minutes * 60 + seconds;
}

// 1. Ambil seluruh playlist milik akun kamu (Public, Unlisted, Private)
async function getAllMyPlaylists() {
  const playlists = [];
  let nextPageToken = undefined;

  do {
    const res = await youtube.playlists.list({
      part: ['snippet', 'contentDetails'],
      mine: true,
      maxResults: 50,
      pageToken: nextPageToken,
    });

    for (const pl of res.data.items || []) {
      playlists.push({
        id: pl.id,
        title: pl.snippet?.title || 'Untitled Playlist',
        itemCount: pl.contentDetails?.itemCount || 0,
      });
    }

    nextPageToken = res.data.nextPageToken;
  } while (nextPageToken);

  return playlists;
}

// 2. Ambil durasi video secara batch (50 video per 1 unit kuota)
async function getDurationsMap(videoIds) {
  const durationMap = new Map();
  for (let i = 0; i < videoIds.length; i += 50) {
    const chunk = videoIds.slice(i, i + 50);
    const res = await youtube.videos.list({
      part: ['contentDetails'],
      id: chunk,
    });

    for (const item of res.data.items || []) {
      durationMap.set(item.id, parseISODuration(item.contentDetails?.duration));
    }
  }
  return durationMap;
}

// 3. Scan isi satu playlist & simpan ke Neon tanpa duplikat
async function syncPlaylistItems(client, playlist) {
  const rawItems = [];
  let nextPageToken = undefined;

  do {
    const res = await youtube.playlistItems.list({
      part: ['snippet', 'contentDetails'],
      playlistId: playlist.id,
      maxResults: 50,
      pageToken: nextPageToken,
    });

    for (const item of res.data.items || []) {
      const videoId = item.contentDetails?.videoId;
      const title = item.snippet?.title;

      // Lewati video yang dihapus atau private
      if (!videoId || !title || title === 'Deleted video' || title === 'Private video') {
        continue;
      }

      rawItems.push({
        videoId,
        title,
        artist: cleanArtist(item.snippet?.videoOwnerChannelTitle),
        coverUrl: getBestThumbnail(item.snippet?.thumbnails, videoId),
      });
    }

    nextPageToken = res.data.nextPageToken;
  } while (nextPageToken);

  if (rawItems.length === 0) {
    return { inserted: 0, skipped: 0 };
  }

  // Ambil durasi untuk semua videoId unik dalam playlist ini
  const uniqueIds = [...new Set(rawItems.map((v) => v.videoId))];
  const durationMap = await getDurationsMap(uniqueIds);

  let inserted = 0;
  let skipped = 0;

  for (const song of rawItems) {
    const durationSeconds = durationMap.get(song.videoId) ?? null;

    // ON CONFLICT DO NOTHING otomatis melewati duplikat youtube_video_id maupun idx_unique_title_artist
    const res = await client.query(
      `INSERT INTO songs (title, artist, cover_url, duration_seconds, youtube_video_id)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT DO NOTHING`,
      [song.title, song.artist, song.coverUrl, durationSeconds, song.videoId]
    );

    if (res.rowCount > 0) {
      inserted++;
    } else {
      skipped++;
    }
  }

  return { inserted, skipped };
}

async function run() {
  const client = await pool.connect();
  try {
    console.log('Memindai seluruh playlist di akun YouTube / YT Music kamu...');
    const playlists = await getAllMyPlaylists();

    if (playlists.length === 0) {
      console.log('Tidak ada playlist ditemukan di akun ini.');
      return;
    }

    console.log(`Ditemukan ${playlists.length} playlist.\n`);

    let totalInserted = 0;
    let totalSkipped = 0;

    for (let i = 0; i < playlists.length; i++) {
      const pl = playlists[i];
      console.log(
        `[${i + 1}/${playlists.length}] Memproses "${pl.title}" (~${pl.itemCount} item)...`
      );

      const { inserted, skipped } = await syncPlaylistItems(client, pl);
      totalInserted += inserted;
      totalSkipped += skipped;
      console.log(`   -> +${inserted} lagu baru masuk | ${skipped} duplikat dilewati`);
    }

    console.log(
      `\nSelesai! Total lagu baru masuk: ${totalInserted} | Total duplikat dilewati: ${totalSkipped}.`
    );
  } catch (err) {
    if ((err.message || '').toLowerCase().includes('quota')) {
      console.log(
        '\nKuota harian YouTube API belum reset (reset setiap pukul 15:00 WIB). Silakan jalankan ulang setelah jam tersebut.'
      );
    } else {
      console.error('\nTerjadi kesalahan:', err.message);
    }
  } finally {
    client.release();
    await pool.end();
  }
}

run();
