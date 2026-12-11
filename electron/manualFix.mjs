// Main-process side of Phase 26 manual-fix learning: forwards a user click in a Sammy Browser tab to the local server,
// which decides (lessons on? recent failed task on the same site? no Sammy task running?) whether it teaches Sammy anything.
export function registerManualFix(ipcMain, serverUrl, { fetchImpl = fetch } = {}) {
  let last = 0;
  ipcMain.on('manual:click', (_e, d) => {
    if (!d || typeof d.what !== 'string' || typeof d.url !== 'string' || !/^https?:\/\//.test(d.url)) return;
    if (Date.now() - last < 1000) return; last = Date.now();
    fetchImpl(`${serverUrl}/api/brain/manual-click`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ what: d.what.slice(0, 80), url: d.url.slice(0, 300) }), signal: AbortSignal.timeout(4000) }).catch(() => {});
  });
}
