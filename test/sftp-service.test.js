'use strict';

const { test } = require('node:test');
const assert = require('node:assert');

const sftp = require('../main/services/sftp');

// Операции с неизвестной/просроченной сессией и невалидными путями обязаны
// падать до сети: сервис не должен ходить в ssh2 с недоверенным вводом.
const MISSING = 'sftp_missing';

test('sftp.list: недопустимый dir отклоняется до сети', async () => {
  await assert.rejects(sftp.list(MISSING, 'relative'), /Недопустимый путь/);
  await assert.rejects(sftp.list(MISSING, '/home/../etc'), /Недопустимый путь/);
  await assert.rejects(sftp.list(MISSING, '/a//b'), /Недопустимый путь/);
  await assert.rejects(sftp.list(MISSING, '/a/\u0000b'), /Недопустимый путь/);
  await assert.rejects(sftp.list(MISSING, null), /Недопустимый путь/);
});

test('sftp.list: неизвестная сессия — понятная ошибка без деталей', async () => {
  for (const sessionId of [MISSING, undefined, null, 42]) {
    await assert.rejects(sftp.list(sessionId, '/'), /SFTP-сессия не найдена/);
  }
});

test('sftp.list: нормализованный dir не меняет ошибку неизвестной сессии', async () => {
  await assert.rejects(sftp.list(MISSING, '/home/user/'), /SFTP-сессия не найдена/);
});

test('sftp.mkdir/rmdir/unlink: недопустимое имя отклоняется до сети', async () => {
  for (const method of ['mkdir', 'rmdir', 'unlink']) {
    for (const name of ['', '.', '..', 'a/b', '/etc/passwd', 'a\u0000b', 'a\u001fb']) {
      await assert.rejects(sftp[method](MISSING, '/home/user', name), /Недопустимое имя/);
    }
    await assert.rejects(sftp[method](MISSING, 'relative', 'file'), /Недопустимый путь/);
    await assert.rejects(sftp[method](MISSING, '/home/../etc', 'file'), /Недопустимый путь/);
  }
});

test('sftp.mkdir/rmdir/unlink: неизвестная сессия — понятная ошибка', async () => {
  for (const method of ['mkdir', 'rmdir', 'unlink']) {
    await assert.rejects(sftp[method](MISSING, '/home/user', 'new-file'), /SFTP-сессия не найдена/);
  }
});

test('sftp.connectServer: невалидный сервер отклоняется до сети', async () => {
  await assert.rejects(sftp.connectServer({}, { password: 'x' }), /Не заполнен адрес сервера/);
});

test('sftp.disconnectServer: неизвестный serverId — 0, ошибки нет', () => {
  assert.strictEqual(sftp.disconnectServer('sv_missing'), 0);
  assert.strictEqual(sftp.disconnectServer(undefined), 0);
});

test('sftp.connectServer: параллельный connect к тому же серверу отклоняется', async () => {
  // сервер без host: connect падает сразу, сеть не нужна; параллельный вызов
  // должен получить детерминированный отказ, а не подменить/закрыть первую попытку.
  const first = sftp.connectServer({}, {});
  const firstResult = first.catch((err) => err);
  let duplicate = null;
  try {
    const second = sftp.connectServer({}, {});
    duplicate = await second;
  } catch (err) {
    duplicate = err;
  }
  assert.match(String(duplicate && duplicate.message), /Подключение к серверу уже выполняется/);
  assert.match(String((await firstResult).message), /Не заполнен адрес сервера/);
  // pending-подключение очищается в finally — следующий вызов снова доходит до сети.
  const retry = await sftp.connectServer({}, {}).catch((err) => err);
  assert.match(String(retry.message), /Не заполнен адрес сервера/);
});
