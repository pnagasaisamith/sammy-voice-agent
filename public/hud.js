// public/hud.js: the voice HUD page logic (public/hud.html + hud.css). Kept out of the HTML: the server CSP allows no
// inline script. Cards are drawn by public/sammy-cards.js (shared with the app's chat).
(() => {
  const S = window.SammyCards;
  const $ = (id) => document.getElementById(id);
  function h(tag, cls, text) { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = String(text); return e; }
  const fmtMs = (ms) => (ms == null ? '' : ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(ms < 10000 ? 1 : 0)} s`);
  const LABEL = { weather: 'Weather now', quote: 'Live price', list: 'Latest', media: 'Music & video', answer: 'Answer', ask: 'Needs your OK', error: 'Couldn’t do that' };
  const wave = $('wave');
  for (let i = 0; i < 36; i++) { const b = h('i'); b.style.setProperty('--h', `${8 + Math.round(26 * Math.abs(Math.sin(i * 1.7)) * (0.45 + 0.55 * Math.sin((i / 35) * Math.PI)))}px`); b.style.animationDelay = `${(-(i * 0.083) % 1.1).toFixed(2)}s`; wave.appendChild(b); }

  let lastSeq = -1; let shownTurn = null;
  window.hud = (s) => {
    if (!s || s.seq === lastSeq) return; lastSeq = s.seq;
    const hud = $('hud');
    const visible = s.phase && s.phase !== 'idle';
    hud.classList.toggle('show', Boolean(visible));
    if (!visible) return;                                       // keep the last content while it fades out
    hud.dataset.phase = s.phase;
    const c = s.card && S.has(s.card.type) ? s.card : null;
    // Live details for the media card already showing: repaint it where it stands.
    const md = $('body').querySelector('.md');
    if (s.phase === 'result' && c?.type === 'media' && md && shownTurn === s.turn && s.turn != null) { S.paintMedia([md, $('body').querySelector('.pg'), $('body').querySelector('.hint')], c); return; }
    shownTurn = s.phase === 'result' ? s.turn : null;
    const tone = s.phase !== 'result' ? '' : c?.type === 'ask' ? 'warn' : (c?.type === 'error' || (s.ok === false && !c)) ? 'bad' : 'good';
    hud.dataset.tone = tone;
    $('orb').firstElementChild.innerHTML = s.phase === 'listening' ? S.icon('mic') : s.phase === 'result' ? S.icon(tone === 'bad' ? 'error' : tone === 'warn' ? 'ask' : 'check') : '';
    $('phase').textContent = s.phase === 'listening' ? 'Listening' : s.phase === 'thinking' ? (s.long ? 'Still working — this one takes longer' : 'Working on it')
      : (c && LABEL[c.type]) || (tone === 'bad' ? 'Couldn’t do that' : 'Done');
    const heard = $('heard'); heard.textContent = s.heard || ''; heard.classList.toggle('q', Boolean(s.heard));
    $('ms').textContent = s.phase === 'result' ? fmtMs(s.ms) : '';
    const body = $('body'); body.replaceChildren();
    if (s.phase === 'result' && c) body.append(...S.render(c, s.reply));
    autoScroll(body.querySelector('.ans'));
    $('reply').textContent = s.phase === 'result' && !c && s.reply ? s.reply : '';
  };

  // A long answer reads itself down: a pause to start, then a steady scroll a person can read along with, then it rests at the end.
  let scrollRun = 0;
  function autoScroll(el) {
    const run = ++scrollRun;
    if (!el) return;
    requestAnimationFrame(() => {
      const max = el.scrollHeight - el.clientHeight;
      if (max <= 4) return;
      el.classList.add('more');
      let t0 = 0;
      const step = (t) => {
        if (run !== scrollRun) return;
        t0 = t0 || t;
        const y = Math.min(max, Math.max(0, (t - t0 - 2500) * 0.022));   // 22 px a second after 2.5 s
        el.scrollTop = y;
        if (y >= max) { el.classList.add('end'); return; }
        requestAnimationFrame(step);
      };
      requestAnimationFrame(step);
    });
  }

  // --- outside the desktop shell: poll the server ourselves; ?demo cycles every card with sample data ---
  const params = new URLSearchParams(location.search);
  if (params.has('demo')) {
    document.body.classList.add('demo');
    const D = [
      { phase: 'listening', heard: '' },
      { phase: 'thinking', heard: 'aaj hyderabad ka weather kaisa hai' },
      { phase: 'result', ok: true, ms: 2310, heard: 'aaj hyderabad ka weather kaisa hai', reply: 'Hyderabad mein abhi 23°C hai aur badal hain. Hawa thodi kharab hai, AQI 144.',
        card: { type: 'weather', place: 'Hyderabad', temp: 23, feels: 24, desc: 'Overcast', high: 30, low: 20, humidity: 54, rain: 0, wind: 11, windDir: 'E', aqi: { value: 144, band: 'Unhealthy for sensitive groups' }, tomorrow: { max: 31, min: 20, desc: 'Light rain', rain: 60 }, sunset: '17:42' } },
      { phase: 'result', ok: true, ms: 1420, heard: 'bitcoin ka price kya hai', reply: 'Bitcoin abhi $46,932 pe hai, 24 ghante mein 7.3% upar.', card: { type: 'quote', items: [{ label: 'Bitcoin', tag: 'Crypto · 24h', value: '$46,932', sub: '₹43.61 lakh', change: 7.29 }] } },
      { phase: 'result', ok: true, ms: 2010, heard: 'reliance share price', card: { type: 'quote', items: [{ label: 'Reliance Industries', tag: 'NSE · Today', value: '₹1,342', change: -3.02, range: { low: '₹1,323', high: '₹1,387', at: 0.3 } }] } },
      { phase: 'result', ok: true, ms: 1610, heard: 'bitcoin ethereum solana', card: { type: 'quote', items: [{ label: 'Bitcoin', tag: 'Crypto · 24h', value: '$46,932', sub: '₹43.61 lakh', change: 7.29 }, { label: 'Ethereum', tag: 'Crypto · 24h', value: '$2,480', sub: '₹2.3 lakh', change: -1.12 }, { label: 'Solana', tag: 'Crypto · 24h', value: '$118', sub: '₹10,960', change: 3.4 }] } },
      { phase: 'result', ok: true, ms: 2290, heard: 'kesariya chalao', card: { type: 'media', title: 'Kesariya', sub: 'Brahmāstra · Ranbir Kapoor, Alia Bhatt', source: 'YouTube', thumb: 'https://i.ytimg.com/vi/BddP6PYo2gs/hqdefault.jpg', state: 'playing', position: 71, duration: 268 } },
      { phase: 'result', ok: true, ms: 420, heard: 'volume 40 kar do', card: { type: 'level', what: 'Volume', value: 40 } },
      { phase: 'result', ok: true, ms: 880, heard: 'battery kitni hai', card: { type: 'level', what: 'Battery', value: 86, charging: true } },
      { phase: 'result', ok: true, ms: 900, heard: 'bluetooth chalu karo', card: { type: 'toggle', what: 'Bluetooth', on: true } },
      { phase: 'result', ok: true, ms: 903, heard: 'battery aur bluetooth aur wifi', card: { type: 'steps', items: [{ type: 'level', what: 'Battery', value: 100, charging: true }, { type: 'toggle', what: 'Bluetooth', on: true }, { type: 'toggle', what: 'Wi-Fi', on: true }] } },
      { phase: 'result', ok: true, ms: 2400, heard: 'awaz badha do aur calculator band karo', card: { type: 'steps', items: [{ type: 'level', what: 'Volume', value: 60 }, { type: 'action', icon: 'close', text: 'Closed Calculator.' }] } },
      { phase: 'result', ok: true, ms: 1900, heard: 'notepad kholo', card: { type: 'action', icon: 'open', text: 'Opened Notepad.' } },
      { phase: 'result', ok: false, ms: 640, heard: 'rahul ko message bhejo', card: { type: 'ask', text: 'Send “on my way” to Rahul on WhatsApp? Say yes to go ahead.' } },
      { phase: 'result', ok: true, ms: 1100, heard: 'capital of australia kya hai', card: { type: 'answer', text: 'Canberra is the capital of Australia. It was picked as a compromise between Sydney and Melbourne.' } },
      { phase: 'result', ok: true, ms: 1800, heard: 'aaj ki news', card: { type: 'list', title: 'Headlines', items: ['RBI holds repo rate at 6.5% for the ninth time in a row', 'India beat Australia by 6 wickets in the second ODI', 'Monsoon session of Parliament to begin on July 21'] } },
      { phase: 'result', ok: true, ms: 300, heard: 'pause the song', card: { type: 'media', title: 'Blinding Lights', sub: 'The Weeknd', source: 'Spotify', state: 'paused', position: 113, duration: 200 } },
      { phase: 'result', ok: false, ms: 700, heard: 'printer on karo', card: { type: 'error', text: 'I could not find a printer on this PC.' } },
    ];
    const pick = params.get('demo');
    if (pick && /^\d+$/.test(pick)) window.hud({ seq: 1, ...D[Number(pick)] });
    else { let i = 0; const step = () => { window.hud({ seq: i + 1, ...D[i % D.length] }); i++; }; step(); setInterval(step, 3400); }
  } else if (!params.has('shell')) {
    const poll = async () => { try { window.hud(await (await fetch('/api/v3/hud', { cache: 'no-store' })).json()); } catch { /* server away */ } setTimeout(poll, 200); };
    poll();
  }
})();
