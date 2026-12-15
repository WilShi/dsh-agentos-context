const { contextBridge, ipcRenderer } = require('electron')
contextBridge.exposeInMainWorld('agentosDesktop', {
  rpc: (method, payload) => ipcRenderer.invoke('agentos-context:rpc', { method, payload }),
  close: () => ipcRenderer.invoke('agentos-context:close'),
  pickDirectories: input => ipcRenderer.invoke('agentos-directory:pick', input),
})
