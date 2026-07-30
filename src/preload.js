'use strict';
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('api', {
  listScanners:  ()      => ipcRenderer.invoke('list-scanners'),
  scan:          (opts)  => ipcRenderer.invoke('scan', opts),
  captureBackground: (opts) => ipcRenderer.invoke('capture-background', opts),
  getBackgroundReference: (opts) => ipcRenderer.invoke('get-background-reference', opts),
  previewDetection: (opts) => ipcRenderer.invoke('preview-detection', opts),
  crop:          (opts)  => ipcRenderer.invoke('crop', opts),
  createDocumentPdf: (opts) => ipcRenderer.invoke('create-document-pdf', opts),
  openFolder:    (p)     => ipcRenderer.invoke('open-folder', p),
  browseFolder:  (p)     => ipcRenderer.invoke('browse-folder', p),
  defaultOutput: ()      => ipcRenderer.invoke('default-output'),
  onProgress: (cb) => {
    ipcRenderer.on('progress', (_e, data) => cb(data));
  },
  offProgress: () => {
    ipcRenderer.removeAllListeners('progress');
  },
  onScanLivePreview: (cb) => {
    ipcRenderer.on('scan-live-preview', (_e, data) => cb(data));
  },
  offScanLivePreview: () => {
    ipcRenderer.removeAllListeners('scan-live-preview');
  },
});
