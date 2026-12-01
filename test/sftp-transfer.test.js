'use strict';

const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const stream = require('stream');
const Module = require('module');

// Движок трансферов (#53) — сетевой/ФС-слой, поэтому вместо ssh2-сервера
// используются фейковые SFTP-потоки, а системные диалоги подменяются. Так
// проверяются реальные ветки sftpTransfer.js: FIFO, один активный на сессию,
// прогресс, отмена active/pending, ошибка одного файла не ломает очередь,
// удаление частичного локального файла и отсутствие локальных путей в событиях.

const dialogState = {
  open: { canceled: true, filePaths: [] },
  save: { canceled: true, filePath: '' },
  openCalls: 0,
  saveCalls: 0
};

const fakeElectron = {
  dialog: {
    showOpenDialog: async () => {
      dialogState.openCalls += 1;
      return dialogState.open;
    },
    showSaveDialog: async () => {
      dialogState.saveCalls += 1;
      return dialogState.save;
    }
  }
};

const originalLoad = Module._load;
Module._load = function load(request, parent, isMain) {
  if (request === 'electron') return fakeElectron;
  return originalLoad.apply(this, arguments);
};

const sftpService = require('../main/services/sftp');
const sessions = new Map();
let sessionClosedListener = null;
// Сеть заменяется фейковыми сессиями; реальные getSession/touch/onSessionClosed
// трогать нельзя — они завязаны на ssh2/события.
sftpService.getSession = (sessionId) => sessions.get(sessionId) || null;
sftpService.touch = () => true;
sftpService.onSessionClosed = (listener) => {
  sessionClosedListener = listener;
  return () => { sessionClosedListener = null; };
};

const transfer = require('../main/services/sftpTransfer');
Module._load = originalLoad;

let tmpDir;
let events;
let remote;

transfer.setEventSink((channel, ...args) => {
  events.push({ channel, args });
});

function waitFor(predicate, timeoutMs) {
  return new Promise((resolve, reject) => {
    const startedAt = Date.now();
    const limit = timeoutMs || 3000;
    const tick = () => {
      let result;
      try {
        result = predicate();
      } catch (err) {
        reject(err);
        return;
      }
      if (result) {
        resolve(result);
        return;
      }
      if (Date.now() - startedAt > limit) {
        reject(new Error('Ожидание события/состояния не завершилось вовремя'));
        return;
      }
      setTimeout(tick, 5);
    };
    tick();
  });
}

function doneEvent(transferId) {
  return events.find((event) =>
    event.channel === 'sftp:transfer-done' && event.args[0] === transferId) || null;
}

async function waitDone(transferId) {
  const event = await waitFor(() => doneEvent(transferId));
  return event.args;
}

function progressEvents(transferId) {
  return events.filter((event) =>
    event.channel === 'sftp:progress' && event.args[0] === transferId).map((event) => event.args);
}

function fakeStats(overrides) {
  const attrs = Object.assign({ size: 0, type: 'file' }, overrides || {});
  return {
    size: attrs.size,
    isFile: () => attrs.type === 'file',
    isDirectory: () => attrs.type === 'dir',
    isSymbolicLink: () => attrs.type === 'symlink'
  };
}

function makeRemote() {
  return {
    lstat: (target, cb) => cb(null, fakeStats({ size: 0 })),
    createReadStream: null,
    createWriteStream: null
  };
}

function attachSession(sessionId, sftp) {
  sessions.set(sessionId, { sessionId, sftp, client: { end() {} } });
}

// Контролируемый удалённый WriteStream: данные копятся, 'finish' наступает
// после вызова finish() — так проверяется «один активный трансфер на сессию».
function controlledRemoteWriter() {
  const state = { chunks: [], finalCb: null, finishRequested: false, stream: null };
  state.stream = new stream.Writable({
    write(chunk, encoding, callback) {
      state.chunks.push(Buffer.from(chunk));
      callback();
    },
    final(callback) {
      state.finalCb = callback;
      if (state.finishRequested) {
        state.finishRequested = false;
        callback();
      }
    }
  });
  state.finish = () => {
    if (state.finalCb) {
      const finalCb = state.finalCb;
      state.finalCb = null;
      finalCb();
      return;
    }
    // Данные ещё не дописаны — завершаем, как только поток дойдёт до _final.
    state.finishRequested = true;
  };
  state.text = () => Buffer.concat(state.chunks).toString('utf8');
  return state;
}

// ssh2 createWriteStream на реальном сервере эмитит 'close', а не 'finish'
// (проверено E2E): эмулируем это, чтобы регресс «зависший активный трансфер»
// ловился юнит-тестом.
function ssh2StyleRemoteWriter() {
  const state = { chunks: [] };
  const writable = new stream.Writable({
    write(chunk, encoding, callback) {
      state.chunks.push(Buffer.from(chunk));
      callback();
    }
  });
  const originalEmit = writable.emit.bind(writable);
  writable.emit = (event, ...args) => {
    if (event === 'finish') return originalEmit('close');
    return originalEmit(event, ...args);
  };
  state.stream = writable;
  state.text = () => Buffer.concat(state.chunks).toString('utf8');
  return state;
}

function collectingRemoteWriter() {
  const state = { chunks: [] };
  state.stream = new stream.Writable({
    write(chunk, encoding, callback) {
      state.chunks.push(Buffer.from(chunk));
      callback();
    }
  });
  state.text = () => Buffer.concat(state.chunks).toString('utf8');
  return state;
}

// Медленный Readable: отдаёт чанки по таймеру, чтобы успеть отменить трансфер.
function slowReadable(chunks, intervalMs) {
  let index = 0;
  const readable = new stream.Readable({
    read() {
      if (index >= chunks.length || readable.destroyed) return;
      const chunk = chunks[index];
      index += 1;
      setTimeout(() => {
        if (readable.destroyed) return;
        readable.push(chunk);
      }, intervalMs || 10);
    }
  });
  return readable;
}

function writeLocal(name, content) {
  const filePath = path.join(tmpDir, name);
  fs.writeFileSync(filePath, content);
  return filePath;
}

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sftp-transfer-'));
  sessions.clear();
  dialogState.open = { canceled: true, filePaths: [] };
  dialogState.save = { canceled: true, filePath: '' };
  dialogState.openCalls = 0;
  dialogState.saveCalls = 0;
  remote = makeRemote();
  events = [];
  transfer.killAll();
  events = [];
});

afterEach(() => {
  transfer.killAll();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('sftpTransfer.upload: файл уходит на сервер, progress/transfer-done ok', async () => {
  const local = writeLocal('a.txt', 'hello world');
  const writer = collectingRemoteWriter();
  remote.createWriteStream = (target) => {
    assert.strictEqual(target, '/home/user/a.txt');
    return writer.stream;
  };
  attachSession('s1', remote);
  dialogState.open = { canceled: false, filePaths: [local] };

  const result = await transfer.upload('s1', '/home/user');
  assert.strictEqual(result.canceled, undefined);
  assert.deepStrictEqual(result.skipped, []);
  assert.strictEqual(result.transfers.length, 1);
  const transferId = result.transfers[0].transferId;
  assert.strictEqual(result.transfers[0].name, 'a.txt');
  assert.strictEqual(result.transfers[0].size, 11);

  const done = await waitDone(transferId);
  assert.strictEqual(done[1], 'ok');
  assert.strictEqual(writer.text(), 'hello world');
  const progress = progressEvents(transferId);
  assert.ok(progress.length >= 1);
  assert.strictEqual(progress[progress.length - 1][1], 11);
  assert.strictEqual(progress[progress.length - 1][2], 11);
  // Локальные абсолютные пути не пересекают IPC (события).
  assert.ok(!JSON.stringify(events).includes(tmpDir));
});

test('sftpTransfer.upload: ssh2-стрим завершается по close, а не finish (регресс E2E)', async () => {
  const local = writeLocal('ssh2-close.txt', 'close instead of finish');
  const writer = ssh2StyleRemoteWriter();
  remote.createWriteStream = () => writer.stream;
  attachSession('s1', remote);
  dialogState.open = { canceled: false, filePaths: [local] };

  const result = await transfer.upload('s1', '/home/user');
  const done = await waitDone(result.transfers[0].transferId);
  assert.strictEqual(done[1], 'ok');
  assert.strictEqual(writer.text(), 'close instead of finish');
});

test('sftpTransfer.upload: диалог отменён — { canceled: true }, событий нет', async () => {
  attachSession('s1', remote);
  dialogState.open = { canceled: true, filePaths: [] };
  const result = await transfer.upload('s1', '/home/user');
  assert.deepStrictEqual(result, { canceled: true });
  assert.strictEqual(events.length, 0);
});

test('sftpTransfer.upload: каталоги и симлинки пропускаются с причиной', async () => {
  const file = writeLocal('ok.txt', 'data');
  const dir = path.join(tmpDir, 'sub');
  fs.mkdirSync(dir);
  const link = path.join(tmpDir, 'link.txt');
  fs.symlinkSync(file, link);
  const writer = collectingRemoteWriter();
  remote.createWriteStream = () => writer.stream;
  attachSession('s1', remote);
  dialogState.open = { canceled: false, filePaths: [dir, link, file] };

  const result = await transfer.upload('s1', '/home/user');
  assert.strictEqual(result.transfers.length, 1);
  assert.strictEqual(result.transfers[0].name, 'ok.txt');
  assert.deepStrictEqual(
    result.skipped.map((entry) => entry.reason).sort(),
    ['не обычный файл', 'симлинк']
  );
  await waitDone(result.transfers[0].transferId);
  assert.strictEqual(writer.text(), 'data');
});

test('sftpTransfer.upload: только каталоги — ошибка до постановки в очередь', async () => {
  const dir = path.join(tmpDir, 'sub');
  fs.mkdirSync(dir);
  attachSession('s1', remote);
  dialogState.open = { canceled: false, filePaths: [dir] };
  await assert.rejects(transfer.upload('s1', '/home/user'), /Нет подходящих файлов/);
  assert.strictEqual(events.length, 0);
});

test('sftpTransfer: FIFO и только один активный трансфер на сессию', async () => {
  const first = writeLocal('first.txt', 'first');
  const second = writeLocal('second.txt', 'second');
  const writers = new Map();
  const created = [];
  remote.createWriteStream = (target) => {
    const writer = controlledRemoteWriter();
    writers.set(target, writer);
    created.push(target);
    return writer.stream;
  };
  attachSession('s1', remote);
  dialogState.open = { canceled: false, filePaths: [first, second] };

  const result = await transfer.upload('s1', '/home/user');
  assert.strictEqual(result.transfers.length, 2);
  await waitFor(() => writers.has('/home/user/first.txt'));
  // Пока первый не завершён, второй поток не открывается.
  assert.deepStrictEqual(created, ['/home/user/first.txt']);

  writers.get('/home/user/first.txt').finish();
  await waitFor(() => writers.has('/home/user/second.txt'));
  writers.get('/home/user/second.txt').finish();

  const firstDone = await waitDone(result.transfers[0].transferId);
  const secondDone = await waitDone(result.transfers[1].transferId);
  assert.strictEqual(firstDone[1], 'ok');
  assert.strictEqual(secondDone[1], 'ok');
  assert.deepStrictEqual(created, ['/home/user/first.txt', '/home/user/second.txt']);
});

test('sftpTransfer.upload: ошибка первого файла не ломает очередь', async () => {
  const first = writeLocal('first.txt', 'first');
  const second = writeLocal('second.txt', 'second');
  const writers = new Map();
  remote.createWriteStream = (target) => {
    if (target === '/home/user/first.txt') {
      // Ошибка сервера без валидного ответа: код SFTP-статуса 3.
      return new stream.Writable({
        write(chunk, encoding, callback) {
          const error = new Error('raw server text');
          error.code = 3; // SSH_FX_PERMISSION_DENIED
          callback(error);
        }
      });
    }
    const writer = controlledRemoteWriter();
    writers.set(target, writer);
    return writer.stream;
  };
  attachSession('s1', remote);
  dialogState.open = { canceled: false, filePaths: [first, second] };

  const result = await transfer.upload('s1', '/home/user');
  const firstDone = await waitDone(result.transfers[0].transferId);
  assert.strictEqual(firstDone[1], 'error');
  assert.strictEqual(firstDone[2], 'Отказано в доступе');
  // Сырой текст ssh2 наружу не отдаётся.
  assert.ok(!JSON.stringify(events).includes('raw server text'));

  await waitFor(() => writers.has('/home/user/second.txt'));
  writers.get('/home/user/second.txt').finish();
  const secondDone = await waitDone(result.transfers[1].transferId);
  assert.strictEqual(secondDone[1], 'ok');
});

test('sftpTransfer.download: файл сохраняется, progress/transfer-done ok', async () => {
  const target = path.join(tmpDir, 'out.bin');
  remote.lstat = (remotePath, cb) => cb(null, fakeStats({ size: 5, type: 'file' }));
  remote.createReadStream = (remotePath) => {
    assert.strictEqual(remotePath, '/home/user/file.txt');
    return stream.Readable.from([Buffer.from('hello')]);
  };
  attachSession('s1', remote);
  dialogState.save = { canceled: false, filePath: target };

  const result = await transfer.download('s1', '/home/user', 'file.txt');
  const done = await waitDone(result.transferId);
  assert.strictEqual(done[1], 'ok');
  assert.strictEqual(fs.readFileSync(target, 'utf8'), 'hello');
  const progress = progressEvents(result.transferId);
  assert.strictEqual(progress[progress.length - 1][1], 5);
  assert.ok(!JSON.stringify(events).includes(tmpDir));
});

test('sftpTransfer.download: диалог отменён — { canceled: true }, событий нет', async () => {
  remote.lstat = (remotePath, cb) => cb(null, fakeStats({ size: 1, type: 'file' }));
  attachSession('s1', remote);
  dialogState.save = { canceled: true, filePath: '' };
  const result = await transfer.download('s1', '/home/user', 'file.txt');
  assert.deepStrictEqual(result, { canceled: true });
  assert.strictEqual(events.length, 0);
});

test('sftpTransfer.download: отмена активного удаляет частичный файл', async () => {
  const target = path.join(tmpDir, 'partial.bin');
  const chunks = [Buffer.alloc(64 * 1024, 97), Buffer.alloc(64 * 1024, 98)];
  remote.lstat = (remotePath, cb) => cb(null, fakeStats({ size: 128 * 1024, type: 'file' }));
  remote.createReadStream = () => slowReadable(chunks, 20);
  attachSession('s1', remote);
  dialogState.save = { canceled: false, filePath: target };

  const result = await transfer.download('s1', '/home/user', 'big.bin');
  await waitFor(() => fs.existsSync(target));
  await waitFor(() => progressEvents(result.transferId).length > 0);
  assert.strictEqual(await transfer.cancel(result.transferId), true);

  const done = await waitDone(result.transferId);
  assert.strictEqual(done[1], 'canceled');
  await waitFor(() => !fs.existsSync(target));
  // Отменённый — уже завершён для API (cancel бросает синхронно).
  await assert.rejects(async () => transfer.cancel(result.transferId), /Трансфер уже завершён/);
});

test('sftpTransfer: отмена pending не трогает активный трансфер', async () => {
  const first = writeLocal('first.txt', 'first');
  const second = writeLocal('second.txt', 'second');
  const writers = new Map();
  remote.createWriteStream = (target) => {
    const writer = controlledRemoteWriter();
    writers.set(target, writer);
    return writer.stream;
  };
  attachSession('s1', remote);
  dialogState.open = { canceled: false, filePaths: [first, second] };

  const result = await transfer.upload('s1', '/home/user');
  await waitFor(() => writers.has('/home/user/first.txt'));
  assert.strictEqual(await transfer.cancel(result.transfers[1].transferId), true);
  const canceledDone = await waitDone(result.transfers[1].transferId);
  assert.strictEqual(canceledDone[1], 'canceled');
  assert.strictEqual(doneEvent(result.transfers[0].transferId), null);

  writers.get('/home/user/first.txt').finish();
  const firstDone = await waitDone(result.transfers[0].transferId);
  assert.strictEqual(firstDone[1], 'ok');
});

test('sftpTransfer: закрытие сессии отменяет её трансферы и чистит частичный файл', async () => {
  const target = path.join(tmpDir, 'partial.bin');
  remote.lstat = (remotePath, cb) => cb(null, fakeStats({ size: 128 * 1024, type: 'file' }));
  remote.createReadStream = () => slowReadable([Buffer.alloc(64 * 1024, 97)], 20);
  attachSession('s1', remote);
  dialogState.save = { canceled: false, filePath: target };

  const result = await transfer.download('s1', '/home/user', 'big.bin');
  await waitFor(() => fs.existsSync(target));
  assert.strictEqual(typeof sessionClosedListener, 'function');
  sessionClosedListener('s1');
  await waitFor(() => !fs.existsSync(target));
  await assert.rejects(async () => transfer.cancel(result.transferId), /Трансфер уже завершён/);
});

test('sftpTransfer: валидация до диалога/сети', async () => {
  attachSession('s1', remote);
  await assert.rejects(transfer.upload('s1', 'relative'), /Недопустимый путь/);
  assert.strictEqual(dialogState.openCalls, 0);

  await assert.rejects(transfer.upload('missing', '/home/user'), /SFTP-сессия не найдена/);
  assert.strictEqual(dialogState.openCalls, 0);

  await assert.rejects(transfer.download('s1', '/home/user', '../etc'), /Недопустимое имя/);
  await assert.rejects(transfer.download('missing', '/home/user', 'file.txt'), /SFTP-сессия не найдена/);
  assert.strictEqual(dialogState.saveCalls, 0);

  remote.lstat = (remotePath, cb) => cb(null, fakeStats({ size: 0, type: 'symlink' }));
  await assert.rejects(transfer.download('s1', '/home/user', 'link'), /Симлинки не передаются/);
  remote.lstat = (remotePath, cb) => cb(null, fakeStats({ size: 0, type: 'dir' }));
  await assert.rejects(transfer.download('s1', '/home/user', 'folder'), /Каталоги не передаются/);
  assert.strictEqual(dialogState.saveCalls, 0);
});

test('sftpTransfer.download: ошибка локальной записи — понятный текст', async () => {
  const brokenTarget = path.join(tmpDir, 'missing-dir', 'out.bin');
  remote.lstat = (remotePath, cb) => cb(null, fakeStats({ size: 5, type: 'file' }));
  remote.createReadStream = () => stream.Readable.from([Buffer.from('hello')]);
  attachSession('s1', remote);
  dialogState.save = { canceled: false, filePath: brokenTarget };

  const result = await transfer.download('s1', '/home/user', 'file.txt');
  const done = await waitDone(result.transferId);
  assert.strictEqual(done[1], 'error');
  assert.strictEqual(done[2], 'Не удалось записать файл на диск');
});

test('sftpTransfer: неизвестный transferId и killAll идемпотентны', () => {
  assert.throws(() => transfer.cancel('unknown'), /Трансфер уже завершён/);
  assert.strictEqual(transfer.killAll(), 0);
  assert.strictEqual(transfer.killAll(), 0);
});
