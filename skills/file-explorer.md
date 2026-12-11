---
name: file-explorer
sites: []
apps: [explorer, explorer.exe]
triggers: [file, files, folder, pdf, find, search my, downloads, documents, desktop, rename, move, copy, delete, resume, cv, photo, zip, onedrive, where is]
---
How it works: the user's files live in Desktop, Documents, Downloads, Pictures and OneDrive. File names rarely match how the user remembers them; type and date are better clues than words.
Steps that work: find a file = file_search by name pieces and file type in the likely folders, then file_info to confirm size and date. Look inside = read_document. Organise = file_make_folder then file_move, one folder at a time. Open it for the user = computer_open_app with the path.
Traps: Desktop and Documents may be redirected into OneDrive, so check both. NEVER delete or overwrite without the user's yes, and prefer the Recycle Bin. Say how many files you moved and where. Never open or read password, key or wallet files.
