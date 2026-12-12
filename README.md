<div align="center">

<img src="assets/brand/social.png" width="100%" alt="Sammy: a free voice-first AI agent that drives your Windows PC" />

# Say "Hey Sammy". Your PC does the rest.

**A free, voice-first agent that opens apps, plays music, searches, draws in Paint and works the screen like a person. No subscription: it runs on free Groq and Gemini tiers.**

<sub>If this saves you a weekend, a ⭐ helps other people find it.</sub>

![Node](https://img.shields.io/badge/Node.js-20+-339933?logo=nodedotjs&logoColor=white)
![Windows](https://img.shields.io/badge/Windows-10%20%7C%2011-0078D6?logo=windows&logoColor=white)
![Electron](https://img.shields.io/badge/Electron-desktop-47848F?logo=electron&logoColor=white)
![Cost](https://img.shields.io/badge/runs%20on-free%20tiers-brightgreen)
![License](https://img.shields.io/badge/license-MIT-blue)

</div>

---

<div align="center">
  <img src="assets/demo.svg" width="860" alt="Example Sammy commands: opens YouTube Shorts, volume, draws in Paint, asks you to sign in, never pays on its own" />
</div>

## Why Sammy is different

- **Free to run.** No paid API: it fails over between free Groq and Gemini keys.
- **Fast first.** Everyday commands never touch a model, so they feel instant.
- **It acts, then checks.** The desktop agent reads the real UI, does one step, verifies it worked, and tries another way if not.
- **Safe by construction.** Payments, sending, deleting and captchas are stopped in code, not by a prompt.
- **Built for how people actually talk.** English, Telugu (even typed in English letters) and Hindi.

## What it does

| | |
|---|---|
| 🎙️ **Hands-free wake word** | An offline Vosk wake engine listens for "Hey Sammy"; no push-to-talk. |
| ⚡ **Instant lane** | Common commands (open/close apps, volume, brightness, media, sites) run without any model, usually well under a second. |
| 🧠 **Free model brain** | A tool-calling router over free Groq and Gemini tiers, with automatic failover between providers. |
| 🖱️ **Desktop agent** | Reads the screen through Windows UI Automation, picks one action per step, retries another way when something fails, and posts clicks without moving your mouse. |
| 🌐 **Own browser** | An Electron browser it can drive over CDP: search, read pages, play YouTube, scroll reels and Shorts. |
| 🎨 **Draws in Paint** | Draws a subject or a picture stroke by stroke with its own on-screen pen. |
| 🛑 **Safety gates in code** | Payments, sending messages, deleting and closing need your yes. Captchas are handed back to you, never bypassed. |
| 🗣️ **Multilingual** | English, Telugu (also typed in English letters) and Hindi phrasing. |
| 📱 **Phone remote** | Optional private remote screen over your own tailnet. |

## Quick start

```bash
git clone https://github.com/pnagasaisamith/sammy-voice-agent.git
cd sammy-voice-agent
npm install
copy .env.example .env      # add at least one free GROQ or GEMINI key
npm start                   # UI on http://localhost:8787
```

Optional:

```bash
npm run electron:dev        # desktop shell
npm run cli                 # terminal mode
```

The wake engine needs Python 3 and Vosk (`pip install vosk sounddevice`).

## Architecture

```
 mic ─► wake engine (Vosk, offline) ─► /api/v3/mission
                                         │
              ┌──────────────────────────┼──────────────────────────┐
              ▼                          ▼                          ▼
        instant lane              free-model brain              desktop agent
   (rules, < 1 s, no model)   (Groq/Gemini tool router)   (UIA read → act → verify)
              │                          │                          │
              └──────────► actions: apps · browser (CDP) · media · Paint · files
                                         │
                               money / send / delete gates
```

| Folder | What lives there |
|---|---|
| `agent/v3/` | Mission agent: quick lane, brain, desktop agent, browser, drawing, gates |
| `agent/actionEngine.js` | PC actions (open/close apps, volume, windows, files) |
| `voice/` | Wake engine, speech-to-text, text-to-speech |
| `electron/` | Desktop shell, Sammy Browser, the working-glow overlay |
| `public/` | Web UI |
| `tests/` | `node --test` suites |
| `testing/train/` | Offline phrase corpus and isolated flow runners |

## Make it yours

This repo is a **template**: press **Use this template** on GitHub.

- Add phrases to `testing/train/corpus-offline.json`, then check them with `node testing/train/offline.mjs`.
- Add a tool in `agent/v3/brain.js`, next to the existing `open_website` and `screen_task` tools.
- Keep keys in `.env` only. `.gitignore` already excludes it, along with `memory/` and `data/`.

## Tests

```bash
node --test --test-force-exit tests/screen-agent.test.mjs tests/open-wrong-app.test.mjs
```

## Honest limits

- Windows only. The desktop agent relies on UI Automation.
- Free tiers are rate-limited, and a slow network makes model steps slower.
- Sites that require sign-in stop and ask you to sign in. Sammy never types your passwords.

## License

MIT. Built by [Samith](https://github.com/pnagasaisamith).
