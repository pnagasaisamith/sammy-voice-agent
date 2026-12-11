---
name: ai-chat-web
sites: [chatgpt.com, chat.openai.com, gemini.google.com, claude.ai, perplexity.ai]
apps: []
triggers: [ask chatgpt, ask gemini, ask perplexity, ask claude, chatgpt answer, gemini answer, cross check with chatgpt]
---
How it works: a chat page with one message box at the bottom and the answer streaming above it. The answer is finished when the stop button turns back into the send arrow.
Steps that work: browser_open the named site, browser_click on the message box, browser_type the question, press Enter once, wait, then browser_read_page and report the answer in short. If asked a plain question with no site named, do not use this: answer yourself or use gateway_ask. Done when the answer text is on screen and you have reported it in short, naming which site answered.
Traps: free tiers rate-limit and may ask to log in: if so stop and say it, do not create an account. Never paste the user's files, passwords or personal data into another chatbot without a yes. Do not accept cookie, upgrade or terms prompts that would sign the user up. Not for: a plain question with no site named, writing the answer yourself, or anything needing the user's own files.
