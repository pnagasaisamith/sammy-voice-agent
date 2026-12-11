---
name: excel
sites: []
apps: [excel, excel.exe, sheets]
triggers: [excel, sheet, spreadsheet, xlsx, csv, column, row, cell, formula, sum, average, total, marks, chart, table, filter, sort]
---
How it works: a grid of cells addressed by column letter and row number (B2). Formulas start with =. Ranges look like B2:B20. A workbook has several sheets as tabs.
Steps that work: read data = read_document on the file (never guess numbers). Calculate = compute from the real values, state the formula used. Create or change a file = create_document or file_write for csv and xlsx content, then open it. Drive the Excel window only when the user wants to watch (computer_read_window then computer_click).
Traps: a changed cell must be read back before you say it changed. Do not overwrite the user's original workbook: save a copy unless told otherwise. Headers are rows too: do not include them in a sum. Dates and numbers stored as text break formulas.
