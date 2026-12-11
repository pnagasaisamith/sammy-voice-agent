---
name: video-summary
sites: [youtube.com, youtu.be]
apps: []
triggers: [summarise video, summarize this video, summary of video, gist of this video, what is this video about, transcript, tldr, lecture notes, notes from video, key points, explain this lecture, main points]
---
How it works: a YouTube watch page has the title, channel, description (often with chapters and timestamps) and sometimes comments. A transcript exists for many videos but its button is often missing or hidden, so do not depend on it.
Steps that work: be on the watch page (browser_search + browser_open_result, or browser_navigate to a watch URL). browser_read_page, then browser_click_control "more" once to expand the description and browser_read_page again. Summarise from title + description + chapters: a one-line gist, then 5 to 8 key points. Try "Show transcript" AT MOST ONCE (browser_click_control); if it is not there, stop looking and finish.
Traps: never loop hunting for the transcript button. Without a transcript say plainly the summary is from the title, description and chapters, not from watching it; never invent quotes or details. If the user named no video and several fit, pick the top official or university upload and say which. For study notes offer create_document.