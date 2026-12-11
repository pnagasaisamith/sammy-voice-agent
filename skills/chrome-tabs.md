---
name: chrome-tabs
sites: []
apps: [chrome, msedge, sammy]
triggers: [tabs, tab, open tabs, close tab, duplicate, too many tabs, which tab, find the tab, switch to, tab with, group, clean up tabs, clutter]
---
How it works: the browser has many tabs; each has a title and a web address. Titles tell you the topic, addresses tell you the site. Two tabs with the same address are duplicates.
Steps that work: list = browser_tabs and read the titles and addresses. Find the tab with X = match X against titles and addresses in that list, then browser_switch_tab to it. Duplicates or groups by topic = report them as a short list first. Close only after the user says which: browser_switch_tab to the tab, then browser_close_tab.
Traps: browser_close_tab closes the CURRENT tab, so switch first and confirm the title. Never close a tab with unsent text, a video call, a form or an upload in progress. Do not close the user's whole set at once; offer the duplicate list and wait for the yes.