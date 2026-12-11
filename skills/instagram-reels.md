---
name: instagram-reels
sites: [instagram.com]
apps: []
triggers: [reel, reels, like, heart, love, next, scroll, unmute, mute, save, share, comment, follow, profile, dm, message, story, auto scroll]
---
How it works: one reel fills the screen. Actions are icons down the right side (heart = like, speech bubble = comment, paper plane = share, bookmark = save, three dots = more). The sound toggle sits on the video, usually bottom-right. The feed is vertical: one step = one reel.
Steps that work: like = media_like (reads the state first; never click the like COUNT, it opens the Likes list). Next or previous reel = feed_step (never browser_scroll). "Scroll after each reel" or "watch N reels" = media_watch_feed. Mute or unmute = media_control. Any other icon = browser_controls then browser_click_control by its name.
Traps: the number under the heart opens a dialog of who liked it. A double-tap only ever likes and can never unlike. Reels loop, so one full loop counts as watched. If logged out, a login wall covers the page: tell the user, never type a password.
