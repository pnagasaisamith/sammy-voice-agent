---
name: notepad-word
sites: []
apps: [notepad, winword.exe, wordpad]
triggers: [notepad, word, document, doc, docx, write, type, text file, save as, txt, note, notes, letter, report, essay, summary, resume]
---
How it works: Notepad is a plain text editor (Save As dialog: file name box, location bar, Save). Word makes .docx documents. Text, data and documents are better created by tools than typed through the screen.
Steps that work: make a document or text file with content = create_document or file_write directly into the folder the user named (Desktop, Documents), then open it so the user sees it. Only drive the app (computer_open_app, computer_type, computer_press_keys) when the user asked to use that app visibly. Save As = Ctrl+Shift+S, type the full file name, check the location, Enter.
Traps: confirm the file exists on disk afterwards (file_info); "saved" without a file is not saved. Do not overwrite an existing file silently. Desktop may live under OneDrive: ask the system for the real path.
