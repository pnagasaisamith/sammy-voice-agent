---
name: youtube-music
sites: [music.youtube.com]
apps: []
triggers: [music, song, songs, album, playlist, queue, shuffle, repeat, next song, previous song, artist, lyrics, now playing, laga do, bajao]
---
How it works: a music player with a bottom bar (previous, play or pause, next, volume, like, repeat, shuffle). Search returns Songs, Videos, Albums and Artists in separate groups. Playing one song starts an automatic queue of similar tracks.
Steps that work: play a song = browser_search on the music site, then open the Songs result (not the Video result unless asked). Next or previous song = browser_click_control "Next" or "Previous" in the bottom bar (this is NOT a vertical feed, so not feed_step). Pause, play, mute = media_control. Like the song = media_like. Add to a queue or playlist = the three-dot menu on the row.
Traps: "next" in a music player means the next song, not the next video. The thumbs-up in the bar likes the current track only. A free account shows ads between songs.
