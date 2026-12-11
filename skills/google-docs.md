---
name: google-docs
sites: [docs.google.com, drive.google.com]
apps: []
triggers: [google doc, google docs, gdoc, doc, document, assignment, essay, notes, draft, write up, report, share link, drive, outline, heading]
---
How it works: a Doc is a page of text in the browser. The title box is at the top-left, the menus (File, Edit, Format) sit under it, and the cursor types straight into the page. Drive lists the user's docs, newest first. Everything autosaves; "Share" is the blue button at the top-right.
Steps that work: new doc = browser_navigate to docs.google.com/document/create, then browser_type the text into the page. Read an existing doc = browser_open_result from Drive search, then browser_read_page. Rename = click the title box and type. Write long content in pieces; check with browser_read_page that it landed.
Traps: if a Google sign-in page shows, stop and ask the user to log in; never type a password. NEVER press Share or change sharing, and never email a doc, without the user's yes. Do not delete docs. Pasting thousands of words at once can be cut off: verify the end of the text.