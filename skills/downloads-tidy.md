---
name: downloads-tidy
sites: []
apps: []
triggers: [tidy, tidy up, clean up downloads, organise downloads, organize, messy folder, clutter, sort my files, duplicates, duplicate files, free up space, declutter, downloads folder, desktop is messy]
---
How it works: Downloads and Desktop collect installers, PDFs, images and duplicate copies like "file (1).pdf". organise_folder previews a tidy plan (sort into folders by type, move duplicates aside) without changing anything.
Steps that work: organise_folder on the named folder (Downloads when none is named) to get a preview and a planId. Show the user the counts and a few examples. Only after the user says yes, organise_apply with that planId. It moves, never deletes; organise_undo puts everything back.
Traps: NEVER apply without the user's yes, and never delete files; suggest big old installers for the user to remove themselves. Do not touch folders the user did not name beyond Downloads. If the folder is in OneDrive, say so. Report how many files moved and the undo option.