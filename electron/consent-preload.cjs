const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('sammyConsent', {
  get: () => ipcRenderer.invoke('consent:get'),
  save: (answers) => ipcRenderer.invoke('consent:save', answers),
});
