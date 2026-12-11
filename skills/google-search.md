---
name: google-search
sites: [google.com, bing.com, duckduckgo.com]
apps: []
triggers: [google, search, look up, find out, weather, news, who is, what is, where is, near me, results, link, article]
---
How it works: a search box returns a results page: sometimes an answer box or weather card on top, then ranked links, then related questions. Clicking a result leaves the search engine.
Steps that work: search = browser_search with the user's own words (fix obvious typos). Quick facts like weather, time, score or price = live_data first, it is faster and more reliable than reading a page. "Open the second article" = read the page, take the second organic result (skip ads and cards), open it. Compare or research many sources = research_topic.
Traps: top results can be ads (marked Sponsored). A cookie or consent banner may cover the page: dismiss it with the least-tracking choice. A search engine the user named (or a rule they taught) overrides the default.
