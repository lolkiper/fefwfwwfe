const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('electronAPI', {
  getConfig: () => ipcRenderer.invoke('get-config'),
  pickTitlesFile: () => ipcRenderer.invoke('pick-titles-file'),
  readTitlesFile: (filePath) => ipcRenderer.invoke('read-titles-file', filePath),
  setFarmMode: (mode, snapshot) => ipcRenderer.invoke('set-farm-mode', { mode, snapshot }),
  startFarm: (guiConfig) => ipcRenderer.invoke('start-farm', guiConfig),
  stopFarm: () => ipcRenderer.invoke('stop-farm'),
  clearPublicationData: () => ipcRenderer.invoke('clear-publication-data'),
  cleanupCycle: (snapshot) => ipcRenderer.invoke('cleanup-cycle', snapshot),
  onLogMessage: (callback) => {
    ipcRenderer.on('farm-log', (_event, data) => callback(data));
  },
});
