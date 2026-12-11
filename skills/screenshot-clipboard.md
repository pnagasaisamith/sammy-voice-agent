---
name: screenshot-clipboard
sites: []
apps: [snippingtool.exe, screenclippingHost.exe]
triggers: [take a screenshot, screenshot of my screen, capture screen, what did i copy, what is on my clipboard, read my clipboard, copy this to clipboard, put it on the clipboard, clipboard text]
---
How it works: Windows keeps one clipboard item. A screenshot of the Sammy Browser page can be taken directly; the whole desktop needs the PC tools.
Steps that work: read clipboard = system_control clipboard_read once and quote it back; if it does not answer, say so and do not retry in a loop. Put text on it = system_control clipboard_write with text. Page screenshot = browser_screenshot and say where it was saved. Desktop screenshot to look at = computer_look_at_screen. To save a screenshot as a file, use computer_press_keys for the Windows snipping shortcut only if asked. Done when the clipboard text was quoted back, or the screenshot path was reported, or the text was confirmed written.
Traps: the clipboard may hold a password or a card number: if it looks like one, say "it holds something that looks private" and do not read it out. Never overwrite the clipboard unless asked. Do not send a screenshot anywhere. Not for: pasting into another app, sending a screenshot to someone, or screen recording.
