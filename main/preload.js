'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('api', {
  // Keys
  scanKeys: () => ipcRenderer.invoke('keys:scan'),
  createKey: (opts) => ipcRenderer.invoke('keys:create', opts),
  renameKey: (opts) => ipcRenderer.invoke('keys:rename', opts),
  deleteKey: (name) => ipcRenderer.invoke('keys:delete', name),
  revealKey: (name) => ipcRenderer.invoke('keys:reveal', name),
  openSshFolder: () => ipcRenderer.invoke('keys:openSshFolder'),

  // Aliases / SSH config
  listHosts: () => ipcRenderer.invoke('sshconfig:list'),
  getHost: (name) => ipcRenderer.invoke('sshconfig:get', name),
  saveHost: (record) => ipcRenderer.invoke('sshconfig:save', record),
  deleteHost: (name) => ipcRenderer.invoke('sshconfig:delete', name),
  revealConfig: () => ipcRenderer.invoke('sshconfig:reveal'),
  openConfig: () => ipcRenderer.invoke('sshconfig:open'),
  aliasCommand: (alias) => ipcRenderer.invoke('sshconfig:command', alias),
  connectAlias: (alias) => ipcRenderer.invoke('sshconfig:connect', alias),

  // Data / storage
  getState: () => ipcRenderer.invoke('data:getState'),
  getData: () => ipcRenderer.invoke('data:get'),
  unlock: (password) => ipcRenderer.invoke('data:unlock', password),
  lock: () => ipcRenderer.invoke('data:lock'),
  setMasterPassword: (payload) => ipcRenderer.invoke('data:setMasterPassword', payload),
  save: (data) => ipcRenderer.invoke('data:save', data),
  openDataDir: () => ipcRenderer.invoke('data:openDir'),
  exportBackup: () => ipcRenderer.invoke('data:exportBackup'),
  restoreBackup: () => ipcRenderer.invoke('data:restoreBackup'),
  exportKeysBackup: (password) => ipcRenderer.invoke('keysbackup:export', password),
  changeDataDir: () => ipcRenderer.invoke('data:changeDir'),

  // Server secrets (#37): пароль не возвращается, только признак hasPassword.
  setServerPassword: (serverId, password) => ipcRenderer.invoke('servers:setPassword', serverId, password),
  clearServerPassword: (serverId) => ipcRenderer.invoke('servers:clearPassword', serverId),

  // Connect
  buildCommand: (server) => ipcRenderer.invoke('connect:command', server),
  connect: (server) => ipcRenderer.invoke('connect:run', server),

  // Terminal
  createTerminal: (payload) => ipcRenderer.invoke('term:create', payload),
  writeTerminal: (id, data) => ipcRenderer.invoke('term:write', id, data),
  resizeTerminal: (id, cols, rows) => ipcRenderer.invoke('term:resize', id, cols, rows),
  killTerminal: (id) => ipcRenderer.invoke('term:kill', id),
  onTermData: (cb) => { ipcRenderer.on('term:data', (_e, id, data) => cb(id, data)); },
  onTermExit: (cb) => { ipcRenderer.on('term:exit', (_e, id, code) => cb(id, code)); },

  // SFTP (PROMPT-SFTP §6.3): invoke-методы + подписки на события
  sftpConnect: (serverId) => ipcRenderer.invoke('sftp:connect', { serverId }),
  sftpDisconnect: (sessionId) => ipcRenderer.invoke('sftp:disconnect', sessionId),
  sftpList: (sessionId, dir) => ipcRenderer.invoke('sftp:list', sessionId, dir),
  sftpMkdir: (sessionId, dir, name) => ipcRenderer.invoke('sftp:mkdir', sessionId, dir, name),
  sftpRmdir: (sessionId, dir, name) => ipcRenderer.invoke('sftp:rmdir', sessionId, dir, name),
  sftpUnlink: (sessionId, dir, name) => ipcRenderer.invoke('sftp:unlink', sessionId, dir, name),
  sftpUpload: (sessionId, dir) => ipcRenderer.invoke('sftp:upload', sessionId, dir),
  sftpDownload: (sessionId, dir, name) => ipcRenderer.invoke('sftp:download', sessionId, dir, name),
  sftpCancel: (transferId) => ipcRenderer.invoke('sftp:cancel', transferId),
  sftpHostKeyDecision: (sessionId, decision) =>
    ipcRenderer.invoke('sftp:host-key-decision', sessionId, decision),
  onSftpProgress: (cb) => {
    ipcRenderer.on('sftp:progress', (_e, transferId, transferred, total) =>
      cb(transferId, transferred, total));
  },
  onSftpTransferDone: (cb) => {
    ipcRenderer.on('sftp:transfer-done', (_e, transferId, status, errorMessage) =>
      cb(transferId, status, errorMessage));
  },
  onSftpSessionClosed: (cb) => {
    ipcRenderer.on('sftp:session-closed', (_e, sessionId, reason) => cb(sessionId, reason));
  },
  onSftpHostKey: (cb) => {
    ipcRenderer.on('sftp:host-key', (_e, sessionId, info) => cb(sessionId, info));
  },
  onSftpHostKeyWarning: (cb) => {
    ipcRenderer.on('sftp:host-key-warning', (_e, sessionId, info) => cb(sessionId, info));
  },

  // Edit-команды из главного меню (xterm не видит нативные copy/selectAll, #45)
  onEditCommand: (cb) => { ipcRenderer.on('edit:command', (_e, command, text) => cb(command, text)); },

  // Misc
  getHome: () => ipcRenderer.invoke('app:home'),

  platform: process.platform
});
