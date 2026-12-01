'use strict';

// Трансферы SFTP (#53, PROMPT-SFTP §6.3/§9.3): системные диалоги выбора/
// сохранения, стримовые загрузка/скачивание, прогресс, отмена и FIFO-очередь
// «один трансфер на сессию». Вся сеть/ФС — в main (рендер получает только
// метаданные и события), поэтому модуль не юнитится (PROMPT-SFTP §10.2).
//
// Локальные абсолютные пути не пересекают IPC: файл выбирает/назначает
// системный диалог в main, рендер присылает лишь sessionId + удалённый dir/name.

const fs = require('fs');
const path = require('path');
const { dialog } = require('electron');

const sftpService = require('./sftp');
const { joinRemotePath, normalizeRemoteDir, validateEntryName } = require('./sftpPath');
const {
  SFTP_MAX_QUEUE,
  TRANSFER_STATUS,
  createQueue,
  isFinished,
  findItem,
  findActive,
  reduce
} = require('./sftpQueue');

// fastGet/fastPut ssh2 не дают отменяемого стрима: передача идёт через
// createReadStream/createWriteStream, прогресс — по 'data' источника, отмена —
// destroy() обоих потоков. Троттлинг прогресса не даёт заваливать IPC.
const PROGRESS_THROTTLE_MS = 150;
const TRANSFER_ID_PREFIX = 'sftp_t_';

const SESSION_GONE = 'SFTP-сессия не найдена — подключитесь заново';
const TRANSFER_FINISHED = 'Трансфер уже завершён';
const NO_SUITABLE_FILES = 'Нет подходящих файлов — передавать можно только обычные файлы';
const NOT_REGULAR_FILE = 'Передавать можно только обычные файлы';
const SYMLINK = 'Симлинки не передаются';
const DIRECTORY = 'Каталоги не передаются';
const DEFAULT_ERROR = 'Не удалось выполнить трансфер';
const LOCAL_READ_FAILED = 'Не удалось прочитать локальный файл';
const LOCAL_WRITE_FAILED = 'Не удалось записать файл на диск';
const REMOTE_READ_FAILED = 'Не удалось прочитать файл на сервере';
const REMOTE_WRITE_FAILED = 'Не удалось записать файл на сервер';
const ACCESS_DENIED = 'Отказано в доступе';
const NOT_FOUND = 'Файл или папка не найдены';

// Статусы SFTP (SSH_FX_*): 2 — нет файла, 3 — отказ в доступе.
const SFTP_NO_SUCH_FILE = 2;
const SFTP_PERMISSION_DENIED = 3;

let eventSink = null;
let queue = createQueue(SFTP_MAX_QUEUE);
// Рантайм активных/ожидающих трансферов: стримы и локальные пути живут только
// здесь, в main; элементы queue — сериализуемый снимок для редуктора/событий.
const transfers = new Map();
let seq = 0;

// main.js инжектит функцию отправки событий в рендер (webContents.send).
function setEventSink(sink) {
  eventSink = typeof sink === 'function' ? sink : null;
}

function emit(channel, ...args) {
  if (typeof eventSink === 'function') eventSink(channel, ...args);
}

function nextTransferId() {
  seq += 1;
  return TRANSFER_ID_PREFIX + Date.now().toString(36) + seq.toString(36);
}

function requireSession(sessionId) {
  const session = sftpService.getSession(sessionId);
  if (!session) throw new Error(SESSION_GONE);
  return session;
}

// Диалоги открываются в main; окно может быть уже закрыто (событие на
// закрывающемся окне) — тогда используем диалог без parent.
function showOpenDialog(win, options) {
  const window = win && typeof win.isDestroyed === 'function' && !win.isDestroyed() ? win : null;
  return window ? dialog.showOpenDialog(window, options) : dialog.showOpenDialog(options);
}

function showSaveDialog(win, options) {
  const window = win && typeof win.isDestroyed === 'function' && !win.isDestroyed() ? win : null;
  return window ? dialog.showSaveDialog(window, options) : dialog.showSaveDialog(options);
}

/* ---------- подготовка файлов ---------- */

// Диалог загрузки возвращает абсолютные локальные пути. Каталоги и симлинки в
// v1 не передаются (PROMPT-SFTP §3.2/§7.4): они пропускаются с предупреждением,
// а имя проходит валидацию как удалённый сегмент пути.
async function prepareUploadFiles(filePaths, targetDir) {
  const accepted = [];
  const skipped = [];
  for (const filePath of filePaths) {
    const raw = typeof filePath === 'string' ? filePath : '';
    const name = raw ? path.basename(raw) : '';
    if (!name) {
      skipped.push({ name: '', reason: 'файл недоступен' });
      continue;
    }
    try {
      validateEntryName(name);
    } catch {
      skipped.push({ name, reason: 'недопустимое имя' });
      continue;
    }
    let stats;
    try {
      stats = await fs.promises.lstat(raw);
    } catch {
      skipped.push({ name, reason: 'файл недоступен' });
      continue;
    }
    if (stats.isSymbolicLink()) {
      skipped.push({ name, reason: 'симлинк' });
      continue;
    }
    if (!stats.isFile()) {
      skipped.push({ name, reason: 'не обычный файл' });
      continue;
    }
    accepted.push({
      name,
      size: typeof stats.size === 'number' && Number.isFinite(stats.size) ? stats.size : null,
      localPath: raw,
      remotePath: joinRemotePath(targetDir, name)
    });
  }
  return { accepted, skipped };
}

function callSftp(session, method, args) {
  return new Promise((resolve, reject) => {
    session.sftp[method](...args, (err, result) => {
      if (err) reject(mapRemoteError(err));
      else resolve(result);
    });
  });
}

function mapRemoteError(err) {
  const code = err && err.code;
  if (code === SFTP_PERMISSION_DENIED) return new Error(ACCESS_DENIED);
  if (code === SFTP_NO_SUCH_FILE) return new Error(NOT_FOUND);
  return new Error(REMOTE_READ_FAILED);
}

// Скачивать можно только обычный файл: тип и размер берём у сервера (lstat),
// а не из рендера — рендер не является доверенной границей.
async function remoteFileSize(session, remotePath) {
  const stats = await callSftp(session, 'lstat', [remotePath]);
  if (stats && typeof stats.isSymbolicLink === 'function' && stats.isSymbolicLink()) {
    throw new Error(SYMLINK);
  }
  if (stats && typeof stats.isDirectory === 'function' && stats.isDirectory()) {
    throw new Error(DIRECTORY);
  }
  if (stats && typeof stats.isFile === 'function' && !stats.isFile()) {
    throw new Error(NOT_REGULAR_FILE);
  }
  return stats && typeof stats.size === 'number' && Number.isFinite(stats.size) && stats.size >= 0
    ? stats.size
    : null;
}

/* ---------- постановка в очередь ---------- */

function createRecord(item, localPath, remotePath) {
  return {
    transferId: item.transferId,
    sessionId: item.sessionId,
    name: item.name,
    direction: item.direction,
    size: item.size,
    transferred: 0,
    localPath: localPath || '',
    remotePath: remotePath || '',
    readStream: null,
    writeStream: null,
    started: false,
    finished: false,
    canceled: false,
    localFileOpened: false,
    lastProgressAt: 0
  };
}

function createEntries(descriptors, sessionId, direction) {
  return descriptors.map((file) => {
    const item = {
      transferId: nextTransferId(),
      sessionId,
      name: file.name,
      direction,
      size: file.size
    };
    return { item, record: createRecord(item, file.localPath, file.remotePath) };
  });
}

function addToQueue(entries) {
  queue = reduce(queue, { type: 'add-many', items: entries.map((entry) => entry.item) });
  for (const entry of entries) transfers.set(entry.record.transferId, entry.record);
}

/* ---------- передача/прогресс/завершение ---------- */

function emitProgress(record) {
  if (!record || record.canceled || record.finished) return;
  const now = Date.now();
  if (now - record.lastProgressAt < PROGRESS_THROTTLE_MS) return;
  record.lastProgressAt = now;
  emit(
    'sftp:progress',
    record.transferId,
    record.transferred,
    typeof record.size === 'number' ? record.size : 0
  );
}

function destroyStream(stream) {
  if (!stream || typeof stream.destroy !== 'function') return;
  try {
    stream.destroy();
  } catch {
    // поток мог уже закрыться (конец передачи/обрыв соединения)
  }
}

function stopStreams(record) {
  destroyStream(record.readStream);
  destroyStream(record.writeStream);
  record.readStream = null;
  record.writeStream = null;
}

// Частичный локальный файл удаляется только если его успели открыть на запись:
// у отменённого до старта скачивания назначенный путь мог существовать и не
// должен быть тронут. Синхронный unlink — чтобы killAll при выходе приложения
// успел убрать файл до завершения процесса.
function cleanupPartialDownload(record) {
  if (!record || record.direction !== 'download' || !record.localFileOpened) return;
  try {
    fs.unlinkSync(record.localPath);
  } catch {
    // файла уже нет или нет прав — удаление частичного файла best-effort
  }
}

// Ошибки стримов наружу не отдаются сырым message: только фиксированные тексты
// (без серверных путей и деталей ssh2). Сторона сбоя известна по направлению:
// upload — локальное чтение / удалённая запись, download — наоборот.
function mapTransferError(err, record, side) {
  const code = err && err.code;
  const upload = !!record && record.direction === 'upload';
  if (code === 'ENOSPC') return 'На диске недостаточно места';
  if (code === 'EACCES' || code === 'EPERM') return ACCESS_DENIED;
  if (code === 'EROFS') return 'Диск доступен только для чтения';
  if (code === 'ENOENT') {
    if (side === 'write') return upload ? REMOTE_WRITE_FAILED : LOCAL_WRITE_FAILED;
    return upload ? 'Локальный файл не найден' : NOT_FOUND;
  }
  if (typeof code === 'number') {
    if (code === SFTP_PERMISSION_DENIED) return ACCESS_DENIED;
    if (code === SFTP_NO_SUCH_FILE) return NOT_FOUND;
  }
  if (side === 'write') return upload ? REMOTE_WRITE_FAILED : LOCAL_WRITE_FAILED;
  return upload ? LOCAL_READ_FAILED : REMOTE_READ_FAILED;
}

function finishTransfer(record, status, message) {
  if (!record || record.finished) return;
  record.finished = true;
  const transferId = record.transferId;
  const sessionId = record.sessionId;
  if (status === TRANSFER_STATUS.DONE) {
    if (typeof record.size === 'number') record.transferred = record.size;
    stopStreams(record);
    emit('sftp:progress', transferId, record.transferred, typeof record.size === 'number' ? record.size : 0);
    queue = reduce(queue, { type: 'done', transferId });
  } else {
    stopStreams(record);
    const text = message || DEFAULT_ERROR;
    queue = reduce(queue, { type: 'error', transferId, error: text });
    cleanupPartialDownload(record);
    message = text;
  }
  transfers.delete(transferId);
  // Контракт события §6.3: статус 'ok' | 'error' | 'canceled' (в редукторе
  // успешный статус называется 'done').
  const eventStatus = status === TRANSFER_STATUS.DONE ? 'ok' : status;
  emit('sftp:transfer-done', transferId, eventStatus, status === TRANSFER_STATUS.ERROR ? message : undefined);
  startNext(sessionId);
}

/* ---------- стримы ---------- */

function wireStreams(record, readStream, writeStream) {
  if (record.direction === 'download') {
    writeStream.on('open', () => {
      record.localFileOpened = true;
    });
  }
  readStream.on('data', (chunk) => {
    if (record.canceled || record.finished) return;
    record.transferred += chunk && typeof chunk.length === 'number' ? chunk.length : 0;
    sftpService.touch(record.sessionId);
    emitProgress(record);
  });
  readStream.on('error', (err) => {
    if (record.canceled || record.finished) return;
    finishTransfer(record, TRANSFER_STATUS.ERROR, mapTransferError(err, record, 'read'));
  });
  writeStream.on('error', (err) => {
    if (record.canceled || record.finished) return;
    finishTransfer(record, TRANSFER_STATUS.ERROR, mapTransferError(err, record, 'write'));
  });
  // ssh2 createWriteStream (upload) не эмитит 'finish' — только 'close' после
  // закрытия handle (проверено E2E на локальном SFTP-сервере); fs-поток
  // скачивания эмитит 'finish'. Слушаем оба, завершение идемпотентно по
  // record.finished, поэтому двойного transfer-done не будет.
  const onWriteComplete = () => {
    if (record.canceled || record.finished) return;
    finishTransfer(record, TRANSFER_STATUS.DONE);
  };
  writeStream.on('finish', onWriteComplete);
  writeStream.on('close', onWriteComplete);
}

function openStreams(record) {
  const session = sftpService.getSession(record.sessionId);
  if (!session) {
    finishTransfer(record, TRANSFER_STATUS.ERROR, SESSION_GONE);
    return;
  }
  sftpService.touch(record.sessionId);
  let readStream;
  let writeStream;
  try {
    if (record.direction === 'upload') {
      readStream = fs.createReadStream(record.localPath);
      writeStream = session.sftp.createWriteStream(record.remotePath);
    } else {
      readStream = session.sftp.createReadStream(record.remotePath);
      writeStream = fs.createWriteStream(record.localPath);
    }
  } catch {
    finishTransfer(record, TRANSFER_STATUS.ERROR, DEFAULT_ERROR);
    return;
  }
  record.readStream = readStream;
  record.writeStream = writeStream;
  wireStreams(record, readStream, writeStream);
  readStream.pipe(writeStream);
}

// Запуск следующего pending этой сессии: редуктор держит инвариант «один
// активный трансфер на sessionId», здесь только стартуем отмеченный элемент.
function startNext(sessionId) {
  queue = reduce(queue, { type: 'start', sessionId });
  const item = findActive(queue, sessionId);
  if (!item) return;
  const record = transfers.get(item.transferId);
  if (!record || record.started) return;
  record.started = true;
  openStreams(record);
}

/* ---------- публичный API (IPC-делегаты) ---------- */

/**
 * Загрузка выбранных файлов в удалённый каталог: диалог multiSelections в main,
 * каталоги/симлинки пропускаются, файлы добавляются в очередь одним пакетом.
 * @param {string} sessionId
 * @param {string} dir текущий удалённый каталог
 * @param {object} [win] BrowserWindow для parent-диалога (передаёт main.js)
 * @returns {Promise<{transfers: Array<{transferId: string, name: string, size: number|null}>,
 *   skipped: Array<{name: string, reason: string}>}|{canceled: true}>}
 */
async function upload(sessionId, dir, win) {
  const targetDir = normalizeRemoteDir(dir);
  const session = requireSession(sessionId);
  const dialogResult = await showOpenDialog(win, {
    title: 'Выберите файлы для загрузки',
    buttonLabel: 'Загрузить',
    properties: ['openFile', 'multiSelections']
  });
  if (!dialogResult || dialogResult.canceled || !Array.isArray(dialogResult.filePaths)
    || dialogResult.filePaths.length === 0) {
    return { canceled: true };
  }
  const { accepted, skipped } = await prepareUploadFiles(dialogResult.filePaths, targetDir);
  if (accepted.length === 0) throw new Error(NO_SUITABLE_FILES);

  const entries = createEntries(accepted, session.sessionId, 'upload');
  addToQueue(entries);
  startNext(session.sessionId);
  return {
    transfers: entries.map((entry) => ({
      transferId: entry.item.transferId,
      name: entry.item.name,
      size: entry.item.size
    })),
    skipped
  };
}

/**
 * Скачивание одного файла: диалог сохранения в main, затем стрим в очередь.
 * @param {string} sessionId
 * @param {string} dir удалённый каталог
 * @param {string} name имя файла (один сегмент пути)
 * @param {object} [win] BrowserWindow для parent-диалога (передаёт main.js)
 * @returns {Promise<{transferId: string}|{canceled: true}>}
 */
async function download(sessionId, dir, name, win) {
  const remotePath = joinRemotePath(dir, name);
  const session = requireSession(sessionId);
  const size = await remoteFileSize(session, remotePath);
  const dialogResult = await showSaveDialog(win, {
    title: 'Куда сохранить файл?',
    defaultPath: String(name),
    buttonLabel: 'Скачать'
  });
  if (!dialogResult || dialogResult.canceled || !dialogResult.filePath) return { canceled: true };

  const entries = createEntries(
    [{ name: String(name), size, localPath: dialogResult.filePath, remotePath }],
    session.sessionId,
    'download'
  );
  addToQueue(entries);
  startNext(session.sessionId);
  return { transferId: entries[0].item.transferId };
}

/**
 * Отмена трансфера: активный — destroy стримов + удаление частичного локального
 * файла, ожидающий — просто снимается с очереди. Следующий стартует сам.
 * @param {string} transferId
 * @returns {boolean} true — отменён
 * @throws {Error} «Трансфер уже завершён» для завершённого/неизвестного id
 */
function cancel(transferId) {
  const id = typeof transferId === 'string' ? transferId : '';
  const item = findItem(queue, id);
  if (!item || isFinished(item.status)) throw new Error(TRANSFER_FINISHED);
  const record = transfers.get(id);

  if (item.status === TRANSFER_STATUS.PENDING) {
    queue = reduce(queue, { type: 'cancel', transferId: id });
    transfers.delete(id);
    emit('sftp:transfer-done', id, TRANSFER_STATUS.CANCELED);
    return true;
  }

  queue = reduce(queue, { type: 'cancel', transferId: id });
  if (record) {
    record.canceled = true;
    stopStreams(record);
    cleanupPartialDownload(record);
    transfers.delete(id);
  }
  emit('sftp:transfer-done', id, TRANSFER_STATUS.CANCELED);
  startNext(item.sessionId);
  return true;
}

/**
 * Отмена всех трансферов сессии (disconnect/разрыв/idle-закрытие): очередь
 * сессии очищается, частичные локальные файлы удаляются. События не нужны —
 * рендер сбрасывает очередь по sftp:session-closed.
 * @param {string} [sessionId] без аргумента — все сессии (killAll)
 * @returns {number} сколько активных/ожидающих отменено
 */
function cancelAll(sessionId) {
  const id = typeof sessionId === 'string' && sessionId ? sessionId : null;
  let canceled = 0;
  for (const item of queue.items.slice()) {
    if (id !== null && item.sessionId !== id) continue;
    if (!isFinished(item.status)) {
      queue = reduce(queue, { type: 'cancel', transferId: item.transferId });
      canceled += 1;
    }
    const record = transfers.get(item.transferId);
    if (record) {
      record.canceled = true;
      stopStreams(record);
      cleanupPartialDownload(record);
      transfers.delete(item.transferId);
    }
  }
  queue = id === null
    ? createQueue(SFTP_MAX_QUEUE)
    : { items: queue.items.filter((item) => item.sessionId !== id), max: queue.max };
  return canceled;
}

// Закрытие окна/выход приложения (main.js): отменить всё и не оставить файлов.
function killAll() {
  return cancelAll(null);
}

// Трансферы принадлежат сессии: её закрытие (disconnect, разрыв, idle) отменяет
// очередь этой сессии, не трогая другие подключения.
sftpService.onSessionClosed((sessionId) => {
  cancelAll(sessionId);
});

module.exports = {
  setEventSink,
  upload,
  download,
  cancel,
  cancelAll,
  killAll
};
