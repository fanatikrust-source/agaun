const { contextBridge, ipcRenderer } = require('electron');

let latestActivity = null;
const listeners = new Set();

ipcRenderer.on('activity', (_event, activity) => {
  latestActivity = activity;
  for (const listener of listeners) {
    try { listener(activity); } catch {}
  }
});

contextBridge.exposeInMainWorld('momy', {
  onActivity(callback) {
    listeners.add(callback);
    if (latestActivity !== null) callback(latestActivity);
    return () => listeners.delete(callback);
  },
  getActivity() {
    return latestActivity;
  },
  setServer(url) {
    return ipcRenderer.invoke('momy:set-server', url);
  },
  getServer() {
    return ipcRenderer.invoke('momy:get-server');
  }
});
