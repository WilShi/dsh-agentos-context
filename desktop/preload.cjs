const { contextBridge, ipcRenderer } = require('electron')
contextBridge.exposeInMainWorld('agentosDesktop', {
  rpc: (method, payload) => ipcRenderer.invoke('agentos-context:rpc', { method, payload }),
  backup: () => ipcRenderer.invoke('agentos-context:ops-backup'),
  close: () => ipcRenderer.invoke('agentos-context:close'),
  pickDirectories: input => ipcRenderer.invoke('agentos-directory:pick', input),
})
