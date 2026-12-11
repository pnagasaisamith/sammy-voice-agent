const KEYS = ['adPlacements', 'playerAds', 'adSlots', 'adBreakHeartbeatParams'];
const prune = (o, d = 0) => { if (!o || typeof o !== 'object' || d > 3) return o; for (const k of KEYS) if (k in o) { try { delete o[k]; } catch { o[k] = undefined; } } if (o.playerResponse) prune(o.playerResponse, d + 1); if (o.response) prune(o.response, d + 1); return o; };
const has = (v) => v && typeof v === 'object' && (KEYS.some((k) => k in v) || (v.playerResponse && KEYS.some((k) => k in v.playerResponse)));
const sample = { videoDetails: { title: 'x' }, streamingData: { formats: [1] }, adPlacements: [{ a: 1 }], playerAds: [{ b: 2 }], adSlots: [3], playerResponse: { adPlacements: [1], videoDetails: { videoId: 'v' } } };
const jp = JSON.parse; const parsed = (() => { const v = jp(JSON.stringify(sample)); if (has(v)) prune(v); return v; })();
const ok = !('adPlacements' in parsed) && !('playerAds' in parsed) && !('adSlots' in parsed) && !('adPlacements' in parsed.playerResponse) && parsed.videoDetails.title === 'x' && parsed.streamingData.formats.length === 1 && parsed.playerResponse.videoDetails.videoId === 'v';
console.log(ok ? 'PASS  ad keys removed at every level; video data (details, streams) untouched' : 'FAIL ' + JSON.stringify(parsed));
