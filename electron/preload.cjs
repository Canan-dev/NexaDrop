const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('nexaElectron', {
  isElectron: true,
  platform: process.platform,

  // Server & system info
  getSystemInfo: () => ipcRenderer.invoke('system:info'),

  // Persistent userData profile
  loadProfile: () => ipcRenderer.invoke('profile:load'),
  saveProfile: (profile) => ipcRenderer.invoke('profile:save', profile),
  clearProfile: () => ipcRenderer.invoke('profile:clear'),

  // Downloads folder management
  getDownloadDir: () => ipcRenderer.invoke('downloads:getDir'),
  chooseDownloadDir: () => ipcRenderer.invoke('downloads:chooseDir'),
  openPath: (targetPath) => ipcRenderer.invoke('shell:openPath', targetPath),
  showItemInFolder: (targetPath) => ipcRenderer.invoke('shell:showItemInFolder', targetPath),

  // Native file / folder picker for disk-to-disk TCP transfers
  pickFiles: () => ipcRenderer.invoke('dialog:pickFiles'),
  pickFolder: () => ipcRenderer.invoke('dialog:pickFolder'),

  // TCP high-speed engine
  tcpAuthorizeOffer: (payload) => ipcRenderer.invoke('tcp:authorize', payload),
  tcpRevokeOffer: (offerId) => ipcRenderer.invoke('tcp:revoke', offerId),
  tcpSendFiles: (payload) => ipcRenderer.invoke('tcp:sendFiles', payload),
  getTcpStatus: () => ipcRenderer.invoke('tcp:status'),

  // Native desktop notification
  showNotification: (payload) => ipcRenderer.invoke('notify:show', payload),

  // Windows native helpers
  checkFirewall: () => ipcRenderer.invoke('win:checkFirewall'),
  addFirewallRule: () => ipcRenderer.invoke('win:addFirewall'),
  getHotspotStatus: () => ipcRenderer.invoke('win:hotspotStatus'),
  setHotspotEnabled: (enable) => ipcRenderer.invoke('win:hotspotToggle', enable),

  // BLE Radar
  getBleStatus: () => ipcRenderer.invoke('ble:status'),

  // Event subscriptions
  onTcpProgress: (cb) => {
    const handler = (_e, data) => cb(data);
    ipcRenderer.on('tcp:progress', handler);
    return () => ipcRenderer.removeListener('tcp:progress', handler);
  },
  onTcpComplete: (cb) => {
    const handler = (_e, data) => cb(data);
    ipcRenderer.on('tcp:complete', handler);
    return () => ipcRenderer.removeListener('tcp:complete', handler);
  },
  onTcpError: (cb) => {
    const handler = (_e, data) => cb(data);
    ipcRenderer.on('tcp:error', handler);
    return () => ipcRenderer.removeListener('tcp:error', handler);
  },
  onTcpStatus: (cb) => {
    const handler = (_e, data) => cb(data);
    ipcRenderer.on('tcp:status', handler);
    return () => ipcRenderer.removeListener('tcp:status', handler);
  }
});
