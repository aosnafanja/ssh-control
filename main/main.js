'use strict';

const { app, BrowserWindow, ipcMain, shell, dialog, nativeTheme, Menu, clipboard } = require('electron');
const path = require('path');
const os = require('os');

const keys = require('./services/keys');
const storage = require('./services/storage');
const connect = require('./services/connect');
const sshConfig = require('./services/sshConfig');
const terminal = require('./services/terminal');
const sftp = require('./services/sftp');
const sftpTransfer = require('./services/sftpTransfer');
const keysBackup = require('./services/keysBackup');

let mainWindow = null;

// События сервисов идут в созданное окно; проверка isDestroyed обязательна —
// событие может прийти на закрывающемся окне (host key, session-closed,
// прогресс/завершение трансфера).
function sendToRenderer(channel, ...args) {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(channel, ...args);
}

// Дефолтное меню Electron вешает ⌘W на «Close Window». Оно нужно встроенному
// терминалу для закрытия активной split-панели (renderer/terminal.js), поэтому
// меню собирается явно без пункта «Close Window» — ⌘W свободно для рендера.
//
// Edit-меню тоже собирается явно (#45): выделение xterm.js не является
// DOM-выделением, поэтому нативные роли Copy/Select All его не видят. Пункты
// отправляют команду в рендер, а текст для вставки читает main — у рендера нет
// разрешения на чтение буфера обмена.
function sendEditCommand(command) {
  const win = BrowserWindow.getFocusedWindow() || mainWindow;
  if (!win || win.isDestroyed()) return;
  if (command !== 'paste') {
    win.webContents.send('edit:command', command, '');
    return;
  }
  // В Electron 45 clipboard.readText() — асинхронный (возвращает Promise).
  // Отправляем текст только после разрешения, иначе IPC-аргумент не сериализуется.
  Promise.resolve(clipboard.readText()).then((text) => {
    if (win.isDestroyed()) return;
    win.webContents.send('edit:command', 'paste', typeof text === 'string' ? text : String(text == null ? '' : text));
  });
}

function buildEditMenu() {
  return {
    label: 'Edit',
    submenu: [
      { role: 'undo' },
      { role: 'redo' },
      { type: 'separator' },
      { label: 'Cut', accelerator: 'CmdOrCtrl+X', click: () => sendEditCommand('cut') },
      { label: 'Copy', accelerator: 'CmdOrCtrl+C', click: () => sendEditCommand('copy') },
      { label: 'Paste', accelerator: 'CmdOrCtrl+V', click: () => sendEditCommand('paste') },
      { type: 'separator' },
      { label: 'Select All', accelerator: 'CmdOrCtrl+A', click: () => sendEditCommand('select-all') }
    ]
  };
}

function buildAppMenu() {
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    { role: 'appMenu' },
    buildEditMenu(),
    { role: 'viewMenu' },
    { role: 'windowMenu' }
  ]));
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1240,
    height: 800,
    minWidth: 940,
    minHeight: 600,
    titleBarStyle: 'hiddenInset',
    trafficLightPosition: { x: 18, y: 20 },
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#161618' : '#ffffff',
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false
    }
  });

  mainWindow.once('ready-to-show', () => mainWindow.show());
  mainWindow.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));
  mainWindow.on('closed', () => {
    terminal.killAll();
    // Трансферы отменяются до закрытия сессий: так удаляются частичные файлы.
    sftpTransfer.killAll();
    sftp.killAll();
    mainWindow = null;
  });
}

app.whenReady().then(() => {
  storage.init(app.getPath('userData'));
  buildAppMenu();
  registerIpc();
  createWindow();
  // События SFTP и трансферов идут в созданное окно (sendToRenderer).
  sftp.setEventSink(sendToRenderer);
  sftpTransfer.setEventSink(sendToRenderer);

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('before-quit', () => {
  terminal.killAll();
  sftpTransfer.killAll();
  sftp.killAll();
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

function registerIpc() {
  // ---- Keys ----
  ipcMain.handle('keys:scan', () => keys.scanKeys());
  ipcMain.handle('keys:create', (_e, opts) => keys.createKey(opts));
  ipcMain.handle('keys:rename', (_e, opts) => keys.renameKey(opts));
  ipcMain.handle('keys:delete', (_e, name) => keys.deleteKey(name));
  ipcMain.handle('keys:reveal', (_e, name) => shell.showItemInFolder(keys.keyPath(name)));
  ipcMain.handle('keys:openSshFolder', () => shell.openPath(keys.sshDir));

  // ---- SSH config / aliases ----
  ipcMain.handle('sshconfig:list', () => sshConfig.listHosts());
  ipcMain.handle('sshconfig:get', (_e, name) => sshConfig.getHost(name));
  ipcMain.handle('sshconfig:save', (_e, record) => sshConfig.saveHost(record));
  ipcMain.handle('sshconfig:delete', (_e, name) => sshConfig.deleteHost(name));
  ipcMain.handle('sshconfig:reveal', () => shell.showItemInFolder(sshConfig.configPath()));
  ipcMain.handle('sshconfig:open', () => shell.openPath(sshConfig.configPath()));
  ipcMain.handle('sshconfig:command', (_e, alias) => connect.buildAliasCommand(alias));
  ipcMain.handle('sshconfig:connect', async (_e, alias) => {
    const cmd = connect.buildAliasCommand(alias);
    await connect.runCommand(cmd);
    return cmd;
  });

  // ---- Storage / data ----
  ipcMain.handle('data:getState', () => storage.getState());
  ipcMain.handle('data:get', () => storage.getData());
  ipcMain.handle('data:unlock', (_e, password) => storage.unlock(password));
  ipcMain.handle('data:lock', () => storage.lock());
  ipcMain.handle('data:setMasterPassword', (_e, payload) => storage.setMasterPassword(payload));
  ipcMain.handle('data:save', (_e, data) => storage.save(data));
  ipcMain.handle('data:openDir', () => shell.openPath(storage.dataDir));

  // ---- Server secrets (#37): в рендер отдаётся только hasPassword;
  // сами пароли живут в main и сохраняются только зашифрованными. ----
  ipcMain.handle('servers:setPassword', (_e, serverId, password) =>
    storage.setServerPassword(serverId, password));
  ipcMain.handle('servers:clearPassword', (_e, serverId) => storage.clearServerPassword(serverId));

  ipcMain.handle('data:exportBackup', async () => {
    const res = await dialog.showSaveDialog(mainWindow, {
      title: 'Куда сохранить резервную копию?',
      defaultPath: path.join(os.homedir(), 'Downloads', 'ssh-control-backup.json')
    });
    if (res.canceled) return null;
    return storage.exportBackup(res.filePath);
  });

  ipcMain.handle('data:restoreBackup', async () => {
    const res = await dialog.showOpenDialog(mainWindow, {
      title: 'Выберите резервную копию',
      properties: ['openFile'],
      filters: [{ name: 'JSON', extensions: ['json'] }]
    });
    if (res.canceled) return null;
    return storage.restoreBackup(res.filePaths[0]);
  });

  ipcMain.handle('data:changeDir', async () => {
    const res = await dialog.showOpenDialog(mainWindow, {
      properties: ['openDirectory', 'createDirectory'],
      title: 'Выберите папку для хранения данных'
    });
    if (res.canceled) return null;
    return storage.changeDir(res.filePaths[0]);
  });

  // ---- Keys backup ----
  ipcMain.handle('keysbackup:export', async (_e, password) => {
    const res = await dialog.showSaveDialog(mainWindow, {
      title: 'Куда сохранить копию ключей?',
      defaultPath: path.join(os.homedir(), 'Downloads', 'ssh-control-keys-backup.json'),
      filters: [{ name: 'JSON', extensions: ['json'] }]
    });
    if (res.canceled) return null;
    return keysBackup.exportKeysBackup(res.filePath, password);
  });

  // ---- Connect ----
  ipcMain.handle('connect:command', (_e, server) => connect.buildCommand(server));
  ipcMain.handle('connect:run', (_e, server) => connect.run(server));

  // ---- Terminal ----
  terminal.setEventSink((channel, ...args) => {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(channel, ...args);
  });
  ipcMain.handle('term:create', (_e, payload) => terminal.createSession(payload));
  ipcMain.handle('term:write', (_e, id, data) => terminal.write(id, data));
  ipcMain.handle('term:resize', (_e, id, cols, rows) => terminal.resize(id, cols, rows));
  ipcMain.handle('term:kill', (_e, id) => terminal.kill(id));

  // ---- SFTP (контракт PROMPT-SFTP §6.3; логика — в services/sftp*.js) ----
  ipcMain.handle('sftp:connect', (_e, payload) => sftp.connectServerById(payload && payload.serverId));
  ipcMain.handle('sftp:disconnect', (_e, sessionId) => sftp.disconnect(sessionId));
  ipcMain.handle('sftp:list', (_e, sessionId, dir) => sftp.list(sessionId, dir));
  ipcMain.handle('sftp:mkdir', (_e, sessionId, dir, name) => sftp.mkdir(sessionId, dir, name));
  ipcMain.handle('sftp:rmdir', (_e, sessionId, dir, name) => sftp.rmdir(sessionId, dir, name));
  ipcMain.handle('sftp:unlink', (_e, sessionId, dir, name) => sftp.unlink(sessionId, dir, name));
  ipcMain.handle('sftp:upload', (_e, sessionId, dir) => sftpTransfer.upload(sessionId, dir, mainWindow));
  ipcMain.handle('sftp:download', (_e, sessionId, dir, name) =>
    sftpTransfer.download(sessionId, dir, name, mainWindow));
  ipcMain.handle('sftp:cancel', (_e, transferId) => sftpTransfer.cancel(transferId));
  ipcMain.handle('sftp:host-key-decision', (_e, sessionId, decision) =>
    sftp.applyHostKeyDecision(sessionId, decision));

  // ---- Misc ----
  ipcMain.handle('app:home', () => os.homedir());
}
