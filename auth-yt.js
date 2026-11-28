import 'dotenv/config';
import http from 'node:http';
import fs from 'node:fs';
import { google } from 'googleapis';

const REDIRECT_URI = 'http://localhost:3000';
const oauth2Client = new google.auth.OAuth2(
  process.env.YT_CLIENT_ID,
  process.env.YT_CLIENT_SECRET,
  REDIRECT_URI
);

const authUrl = oauth2Client.generateAuthUrl({
  access_type: 'offline',
  prompt: 'consent',
  scope: ['https://www.googleapis.com/auth/youtube'],
});

console.log('1. Buka link ini di browser dan login pakai akun YouTube kamu:\n');
console.log(authUrl);

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, REDIRECT_URI);
  const code = url.searchParams.get('code');

  if (code) {
    const { tokens } = await oauth2Client.getToken(code);
    fs.writeFileSync('yt-token.json', JSON.stringify(tokens, null, 2));

    res.end('Login YouTube berhasil! Silakan tutup tab ini dan kembali ke terminal.');
    console.log('\nToken berhasil disimpan ke yt-token.json!');
    server.close();
  }
});

server.listen(3000);
