// The only bridge the side panel page gets: ask the panel window to change
// size (full / compact pill / hidden) or to take keyboard focus. No Node, no
// file system, no arbitrary IPC.
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('sammyPanel', {
  setMode: (m) => { if (['full', 'compact', 'hide'].includes(m)) ipcRenderer.send('assist:mode', m); },
  focus: () => ipcRenderer.send('assist:focus'),
});
