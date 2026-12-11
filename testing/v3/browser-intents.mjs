import fs from 'fs'; import vm from 'vm';
const w = { window: {}, document: { getElementById: () => null } }; vm.createContext(w); vm.runInContext(fs.readFileSync('public/browser-intents.js', 'utf8'), w);
const p = w.window.sammyIntents.parse; let bad = 0;
const T = [['open google', 'url', 'https://www.google.com'], ['Hey open YouTube please', 'url', 'https://www.youtube.com'], ['go to github.com', 'url', 'https://github.com'], ['open whatsapp web', 'url', 'https://web.whatsapp.com'], ['open 21st dot dev', 'url', 'https://21st.dev'],
  ['search for pizza near me', 'url', 'https://www.google.com/search?q=pizza%20near%20me'], ['search cats on youtube', 'url', 'https://www.youtube.com/results?search_query=cats'], ['new tab', 'newtab'], ['close this tab', 'closetab'], ['go back', 'nav'], ['refresh the page', 'nav'],
  ['open settings', 'page'], ['switch to the gmail tab', 'tabtitle'], ['tab 2', 'tabnum'], ['next tab', 'tabstep'], ['open the sidebar', 'panel'], ['bookmark this page', 'bookmark'],
  ['write me a poem about rain', null], ['what is the capital of france', null], ['play kesariya on youtube', null], ['open my college portal and check assignments', null], ['summarise this page', null]];
for (const [s, d, u] of T) { const r = p(s); const ok = d === null ? r === null : r && r.do === d && (!u || r.url === u); if (!ok) { bad++; console.log('FAIL', JSON.stringify(s), '->', JSON.stringify(r)); } }
console.log(bad ? bad + ' FAILED' : 'parser: all ' + T.length + ' cases pass');
