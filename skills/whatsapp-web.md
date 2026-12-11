---
name: whatsapp-web
sites: [web.whatsapp.com, whatsapp.com]
apps: [whatsapp]
triggers: [whatsapp, message, msg, chat, text, send, reply, ping, group, contact, voice note, status, unread]
---
How it works: a left list of chats with a search box on top; the open chat is on the right with a message box at the bottom. Unread chats show a green count. The first load may ask for a QR code scan.
Steps that work: open a chat = type the contact's name in the search box and click the exact match. Read messages = browser_read_page. Write a message = browser_type into the message box, then show the user the text.
Traps: SENDING A MESSAGE ALWAYS NEEDS THE USER'S YES (to whom, and the exact text). Never send to a name that matched more than one contact; ask which. Never reply on someone's behalf from guessed content. A QR screen means the user must scan it themselves.
