---
name: youtube
sites: [youtube.com, youtu.be]
apps: []
triggers: [youtube, yt, video, song, songs, play, watch, captions, subtitles, cc, skip ad, speed, playlist, shorts, seek, lyrics, trailer, laga do, chalao, bajao, pettu]
---
How it works: a search page lists results; clicking one opens the watch page with the player. Songs, trailers and lectures are all just videos. Captions are the CC button on the player bar; speed is under the gear.
Steps that work: play a thing by name = browser_search for it on YouTube, then browser_open_result for the right one (prefer an official upload; say which you picked). Pause, play, mute, seek ("1:30hr" means 1 hour 30 minutes) = media_control. Like = media_like. Captions on or off = browser_click_control "Subtitles". Skip ad = click "Skip" only when it is shown. Shorts are a vertical feed: use feed_step.
Traps: the first result is often an ad or a cover; check the title and channel. Do not claim it is playing until media_status says it is not paused. Live streams have no seek end.
