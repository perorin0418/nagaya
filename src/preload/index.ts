/**
 * リモート接続の設定の窓（トレイから開く）に公開する API（window.nagayaSettings）。
 * PC の nagaya の画面はこの窓だけ（セッションの操作はブラウザで行う）
 */
import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron'
import type { SettingsApi } from '@shared/api'
import type { RemoteStatus } from '@shared/types'

const api: SettingsApi = {
  getRemoteStatus: () => ipcRenderer.invoke('remote:status'),
  remoteLogin: (input) => ipcRenderer.invoke('remote:login', input),
  remoteLogout: () => ipcRenderer.invoke('remote:logout'),
  setRemoteEnabled: (enabled) => ipcRenderer.invoke('remote:enabled', enabled),
  setPassphrase: (passphrase) => ipcRenderer.invoke('remote:passphrase', passphrase),
  openSite: () => ipcRenderer.send('remote:open-site'),
  setLocal: (opts) => ipcRenderer.invoke('remote:local', opts),
  openLocal: (url) => ipcRenderer.send('remote:open-local', url),
  getOyaStatus: () => ipcRenderer.invoke('oya:status'),
  setOyaPassphrase: (passphrase) => ipcRenderer.invoke('oya:passphrase', passphrase),
  reviewOya: () => ipcRenderer.send('oya:review'),
  setOyaDesk: (d) => ipcRenderer.invoke('oya:desk', d),
  onRemoteStatus: (cb) => {
    const listener = (_e: IpcRendererEvent, s: RemoteStatus): void => cb(s)
    ipcRenderer.on('remote:status', listener)
    return () => ipcRenderer.removeListener('remote:status', listener)
  },
}

contextBridge.exposeInMainWorld('nagayaSettings', api)
