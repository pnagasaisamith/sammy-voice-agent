---
name: spotify
sites: [open.spotify.com, spotify.com]
apps: [spotify]
triggers: [spotify, spotify app, spotify playlist, spotify song, spotify liked songs, lofi on spotify, spotify podcast, spotify premium]
---
How it works: Spotify web player (open.spotify.com) with a left library, a search box and a bottom player bar. Free accounts have ads and shuffle-only play on playlists. Sign-in is needed to play anything.
Steps that work: browser_open open.spotify.com/search/<words> (words URL-encoded), then browser_click_control on the first Song or Play button. Pause, next, previous = media_control or browser_click_control in the bottom bar. Like = the heart in the bar. If a sign-in or "Log in" wall shows, stop and tell the user to log in; do not guess. Done when the player bar shows the requested track playing, or the sign-in wall was reported to the user.
Traps: when the user says Spotify, do not use YouTube. Never type a password, never start a Premium trial or accept an upgrade prompt. Do not add to or edit playlists unless asked. Not for: a request that names YouTube or YouTube Music, or one that names no service at all.
