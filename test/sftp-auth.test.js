'use strict';

const { test } = require('node:test');
const assert = require('node:assert');

// RED: сервиса sftpAuth ещё нет — модуль появится в реализации #51 (ревью V4-Pro).
const sftpAuth = require('../main/services/sftpAuth');

const AGENT = '/private/tmp/ssh-agent.sock';

// Данные сервера в том же виде, в каком их хранит data.json.
function server(overrides) {
  return Object.assign({
    id: 'sv_1',
    name: 'Тестовый сервер',
    host: 'example.com',
    port: 22,
    user: 'root',
    authMethod: 'password',
    password: 'server-password'
  }, overrides);
}

function fakeStore(state, data) {
  return {
    getState: () => state,
    getData: () => data
  };
}

const DATA = {
  version: 1,
  servers: [
    { id: 'sv_1', host: 'example.com' },
    { id: 2, host: 'example.org' }
  ]
};

// ---------- buildAuth (чистая функция) ----------

test('buildAuth: password — только пароль, agent не подставляется', () => {
  assert.deepStrictEqual(
    sftpAuth.buildAuth(server(), { SSH_AUTH_SOCK: AGENT }),
    { password: 'server-password' }
  );
});

test('buildAuth: key + SSH_AUTH_SOCK — только agent', () => {
  assert.deepStrictEqual(
    sftpAuth.buildAuth(server({ authMethod: 'key' }), { SSH_AUTH_SOCK: AGENT }),
    { agent: AGENT }
  );
});

test('buildAuth: key без агента — пустой объект (ключ прочитает sftp.js)', () => {
  assert.deepStrictEqual(sftpAuth.buildAuth(server({ authMethod: 'key' }), {}), {});
  assert.deepStrictEqual(sftpAuth.buildAuth(server({ authMethod: 'key' }), { SSH_AUTH_SOCK: '' }), {});
  assert.deepStrictEqual(sftpAuth.buildAuth(server({ authMethod: 'key' }), { SSH_AUTH_SOCK: null }), {});
});

test('buildAuth: по умолчанию читает process.env (и не мутирует его)', () => {
  const saved = process.env.SSH_AUTH_SOCK;
  try {
    delete process.env.SSH_AUTH_SOCK;
    assert.deepStrictEqual(sftpAuth.buildAuth(server({ authMethod: 'key' })), {});
    process.env.SSH_AUTH_SOCK = AGENT;
    assert.deepStrictEqual(sftpAuth.buildAuth(server({ authMethod: 'key' })), { agent: AGENT });
  } finally {
    if (saved === undefined) delete process.env.SSH_AUTH_SOCK;
    else process.env.SSH_AUTH_SOCK = saved;
  }
});

test('buildAuth: неизвестный authMethod/пустые данные — пустой объект', () => {
  assert.deepStrictEqual(sftpAuth.buildAuth(server({ authMethod: 'agent' }), { SSH_AUTH_SOCK: AGENT }), {});
  assert.deepStrictEqual(sftpAuth.buildAuth({}, {}), {});
  assert.deepStrictEqual(sftpAuth.buildAuth(null, {}), {});
});

test('buildAuth: password без пароля не бросает — ошибку даст buildAuthCandidates', () => {
  assert.strictEqual(sftpAuth.buildAuth(server({ password: undefined }), {}).password, undefined);
});

// ---------- findServerById (чистая функция) ----------

test('findServerById: поиск по id, id сравнивается как строка', () => {
  assert.strictEqual(sftpAuth.findServerById(DATA, 'sv_1'), DATA.servers[0]);
  assert.strictEqual(sftpAuth.findServerById(DATA, 2), DATA.servers[1]);
  assert.strictEqual(sftpAuth.findServerById(DATA, '2'), DATA.servers[1]);
});

test('findServerById: нет данных/сервера — null', () => {
  assert.strictEqual(sftpAuth.findServerById(null, 'sv_1'), null);
  assert.strictEqual(sftpAuth.findServerById(undefined, 'sv_1'), null);
  assert.strictEqual(sftpAuth.findServerById({}, 'sv_1'), null);
  assert.strictEqual(sftpAuth.findServerById({ servers: 'nope' }, 'sv_1'), null);
  assert.strictEqual(sftpAuth.findServerById({ servers: [null, { name: 'no-id' }] }, 'sv_1'), null);
  assert.strictEqual(sftpAuth.findServerById(DATA, 'missing'), null);
});

// ---------- resolveServer ----------

test('resolveServer: находит сервер в расшифрованном хранилище', () => {
  const store = fakeStore({ locked: false }, DATA);
  assert.strictEqual(sftpAuth.resolveServer('sv_1', store), DATA.servers[0]);
  assert.strictEqual(sftpAuth.resolveServer(2, store), DATA.servers[1]);
});

test('resolveServer: заблокированное хранилище — отдельный понятный текст', () => {
  // getData при заблокированном хранилище не вызывается вовсе.
  const store = {
    getState: () => ({ locked: true }),
    getData: () => {
      throw new Error('getData при locked не должен вызываться');
    }
  };
  assert.throws(
    () => sftpAuth.resolveServer('sv_1', store),
    /Хранилище заблокировано — откройте приложение и введите мастер-пароль/
  );
});

test('resolveServer: неизвестный serverId и пустые данные — «Сервер не найден»', () => {
  assert.throws(
    () => sftpAuth.resolveServer('missing', fakeStore({ locked: false }, DATA)),
    /Сервер не найден/
  );
  assert.throws(
    () => sftpAuth.resolveServer('sv_1', fakeStore({ locked: false }, null)),
    /Сервер не найден/
  );
});
