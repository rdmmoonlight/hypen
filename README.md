cara menajalankan:
node extract-playlist.js "https://music.youtube.com/playlist?list=PLxxxxxxxxxxxx"

scan semua playlist, masukkan ke db:
node scan-my-playlists.js

membuat palylist:
node push-playlist.js ID "Lagu Indonesia Pilihan" 180

auth yt
node auth-yt.js

klasifikasi url
node classify.js

Jalankan di terminal untuk memasukkan semua lagu non-Indonesia ke playlist Internasional Pilihan:

Bash
node push-playlist.js INTL "Internasional Pilihan"
Dan jika masih ada sisa lagu Indonesia yang belum masuk, tetap bisa dijalankan dengan:

Bash
node push-playlist.js ID "Lagu Indonesia Pilihan"