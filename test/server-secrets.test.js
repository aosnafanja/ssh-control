'use strict';

const { test, after } = require('node:test');
const assert = require('node:assert');
const os = require('os');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');

// Уникальная временная папка ДО require — dataDir читается на загрузке модуля.
const BASE = path.join(os.tmpdir(), 'ssh-control-server-secrets-' + crypto.randomBytes(8).toString('hex'));
process.env.SSH_CONTROL_DATA_DIR = BASE;

const storage = require('../main/services/storage');

const MASTER = 'test-master-password';
const SERVER = 'synthetic-server-password';
const SCRYPT = { N: 16384, r: 8, p: 1 };

function dataFile() {
  return path.join(BASE, 'data.json');
}

function reset() {
  storage.lock();
  fs.rmSync(BASE, { recursive: true, force: true });
}

function baseData(servers) {
  return { version: 1, servers: servers || [], keyMeta: {}, settings: { theme: 'system' }, snippets: [] };
}

function writePlainFile(data) {
  fs.mkdirSync(BASE, { recursive: true });
  fs.writeFileSync(dataFile(), JSON.stringify({ version: 1, encrypted: false, data }, null, 2));
}

function readRawFile() {
  return fs.readFileSync(dataFile(), 'utf8');
}

// Старый зашифрованный data.json: внутри ciphertext — сервер с plaintext-паролем
// (до #37 шифровался весь объект, но поле оставалось в servers).
function writeEncryptedFile(data, password) {
  const saltHex = crypto.randomBytes(16).toString('hex');
  const key = crypto.scryptSync(password, Buffer.from(saltHex, 'hex'), 32, SCRYPT);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify(data), 'utf8'), cipher.final()]);
  const raw = {
    version: 1,
    encrypted: true,
    kdf: { salt: saltHex, n: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p },
    iv: iv.toString('hex'),
    tag: cipher.getAuthTag().toString('hex'),
    ciphertext: ciphertext.toString('hex')
  };
  fs.mkdirSync(BASE, { recursive: true });
  fs.writeFileSync(dataFile(), JSON.stringify(raw, null, 2));
}

after(() => {
  storage.lock();
  fs.rmSync(BASE, { recursive: true, force: true });
});

// ---------- чистые функции: валидация ----------

test('isValidServerPassword: непустая строка в разумных пределах', () => {
  assert.strictEqual(storage.isValidServerPassword('x'), true);
  assert.strictEqual(storage.isValidServerPassword('a'.repeat(1024)), true);
  for (const bad of ['', 'a'.repeat(1025), null, undefined, 42, {}, [], true]) {
    assert.strictEqual(storage.isValidServerPassword(bad), false);
  }
});

// ---------- чистые функции: миграция legacy-секретов ----------

test('migrateLegacySecrets: servers[].password → secrets[serverId], вход не мутируется', () => {
  const input = baseData([
    { id: 'sv_1', host: 'one.example', password: SERVER },
    { id: 2, host: 'two.example' }
  ]);
  const snapshot = JSON.parse(JSON.stringify(input));

  const result = storage.migrateLegacySecrets(input);

  assert.strictEqual(result.moved, 1);
  assert.ok(!('password' in result.data.servers[0]));
  assert.deepStrictEqual(result.data.secrets, { sv_1: SERVER });
  assert.strictEqual(result.data.servers[1].id, 2);
  assert.deepStrictEqual(input, snapshot);
});

test('migrateLegacySecrets: пустое поле убирается, существующие секреты сохраняются', () => {
  const input = baseData([{ id: 'sv_1', host: 'h', password: '' }]);
  input.secrets = { sv_9: 'kept' };

  const result = storage.migrateLegacySecrets(input);

  assert.strictEqual(result.moved, 0);
  assert.ok(!('password' in result.data.servers[0]));
  assert.deepStrictEqual(result.data.secrets, { sv_9: 'kept' });
});

test('migrateLegacySecrets: без секретов блок secrets не создаётся', () => {
  const result = storage.migrateLegacySecrets(baseData([{ id: 'sv_1', host: 'h' }]));
  assert.strictEqual(result.moved, 0);
  assert.ok(!('secrets' in result.data));
});

test('migrateLegacySecrets: дубликат id — второй пароль не теряется молча', () => {
  const input = baseData([
    { id: 'sv_1', host: 'a.example', password: 'first-secret' },
    { id: 'sv_1', host: 'b.example', password: 'second-secret' }
  ]);

  const result = storage.migrateLegacySecrets(input);

  assert.strictEqual(result.moved, 1);
  assert.deepStrictEqual(result.data.secrets, { sv_1: 'first-secret' });
  assert.ok(!('password' in result.data.servers[0]));
  // конфликт id: legacy-поле второй записи остаётся, а не удаляется молча
  assert.strictEqual(result.data.servers[1].password, 'second-secret');
});

// ---------- чистая функция: санитизация для рендера ----------

test('sanitizeForRenderer: пароли не уходят, сервер получает hasPassword', () => {
  const source = baseData([
    { id: 'sv_1', host: 'one', password: 'legacy-secret' },
    { id: 'sv_2', host: 'two' }
  ]);
  source.secrets = { sv_2: 'stored-secret' };

  const view = storage.sanitizeForRenderer(source, { unprotectedSecrets: true });

  assert.deepStrictEqual(view.servers.map((s) => s.hasPassword), [true, true]);
  assert.ok(!('password' in view.servers[0]));
  assert.ok(!('password' in view.servers[1]));
  assert.ok(!('secrets' in view));
  assert.strictEqual(view.unprotectedSecrets, true);
  const json = JSON.stringify(view);
  assert.ok(!json.includes('legacy-secret'));
  assert.ok(!json.includes('stored-secret'));
});

test('sanitizeForRenderer: структура данных и флаг по умолчанию', () => {
  const source = baseData([{ id: 'sv_1', host: 'h' }]);
  const view = storage.sanitizeForRenderer(source);
  assert.deepStrictEqual(view.servers, [{ id: 'sv_1', host: 'h', hasPassword: false }]);
  assert.strictEqual(view.version, 1);
  assert.strictEqual(view.unprotectedSecrets, false);
  assert.deepStrictEqual(view.settings, { theme: 'system' });
});

// ---------- интеграция: секреты только в main и только шифрованными ----------

test('storage: setServerPassword запрещён без мастер-пароля, plaintext не пишется', () => {
  reset();
  storage.save(baseData([{ id: 'sv_1', host: 'h', authMethod: 'password' }]));

  assert.throws(() => storage.setServerPassword('sv_1', SERVER), /Установите мастер-пароль/);

  assert.ok(!readRawFile().includes(SERVER));
  assert.ok(!('secrets' in storage.getData()));
});

test('storage: setPassword/clearPassword, save не теряет и не отдаёт секрет в рендер', () => {
  reset();
  storage.save(baseData([{ id: 'sv_1', host: 'h', name: 'One', authMethod: 'password' }]));
  storage.setMasterPassword({ next: MASTER });

  const res = storage.setServerPassword('sv_1', SERVER);
  assert.deepStrictEqual(res, { hasPassword: true, unprotectedSecrets: false });

  const view = storage.getData();
  assert.strictEqual(view.servers[0].hasPassword, true);
  assert.ok(!('secrets' in view));
  assert.ok(!JSON.stringify(view).includes(SERVER));
  assert.ok(!readRawFile().includes(SERVER));
  assert.strictEqual(storage.getServerPassword('sv_1'), SERVER);

  // изменение обычных полей не теряет секрет
  view.servers[0].name = 'Renamed';
  storage.save(view);
  assert.strictEqual(storage.getData().servers[0].name, 'Renamed');
  assert.strictEqual(storage.getServerPassword('sv_1'), SERVER);

  // рендер не может записать секрет полем password или блоком secrets
  storage.save(Object.assign(baseData([{ id: 'sv_1', host: 'h', name: 'Renamed', password: 'evil' }]), {
    secrets: { sv_1: 'evil' }
  }));
  assert.strictEqual(storage.getServerPassword('sv_1'), SERVER);
  assert.ok(!JSON.stringify(storage.getData()).includes('evil'));

  // явное удаление секрета
  assert.deepStrictEqual(storage.clearServerPassword('sv_1'), { hasPassword: false, unprotectedSecrets: false });
  assert.strictEqual(storage.getServerPassword('sv_1'), undefined);
  assert.strictEqual(storage.getData().servers[0].hasPassword, false);

  storage.lock();
  storage.unlock(MASTER);
  assert.strictEqual(storage.getServerPassword('sv_1'), undefined);
});

test('storage: удаление сервера убирает его секрет', () => {
  reset();
  storage.save(baseData([{ id: 'sv_1', host: 'h' }, { id: 'sv_2', host: 'h2' }]));
  storage.setMasterPassword({ next: MASTER });
  storage.setServerPassword('sv_1', SERVER);
  storage.setServerPassword('sv_2', SERVER + '-2');

  const view = storage.getData();
  view.servers = view.servers.filter((s) => s.id !== 'sv_1');
  storage.save(view);

  assert.strictEqual(storage.getServerPassword('sv_1'), undefined);
  assert.strictEqual(storage.getServerPassword('sv_2'), SERVER + '-2');
});

test('storage: setServerPassword валидирует сервер и пароль без утечки значения', () => {
  reset();
  storage.save(baseData([{ id: 'sv_1', host: 'h' }]));
  storage.setMasterPassword({ next: MASTER });

  assert.throws(() => storage.setServerPassword('missing', SERVER), /Сервер не найден/);
  assert.throws(() => storage.clearServerPassword('missing'), /Сервер не найден/);
  for (const bad of ['', null, 42, 'a'.repeat(2048)]) {
    let error = null;
    try {
      storage.setServerPassword('sv_1', bad);
    } catch (err) {
      error = err;
    }
    assert.ok(error);
    assert.match(error.message, /Некорректный пароль/);
    assert.ok(!error.message.includes('aaaa'));
  }
});

// ---------- интеграция: миграция legacy-записей ----------

test('storage: plaintext legacy-пароль мигрирует в память и блокирует save', () => {
  reset();
  writePlainFile(baseData([{ id: 'sv_1', host: 'h', authMethod: 'password', password: SERVER }]));

  const view = storage.getData();
  assert.strictEqual(view.servers[0].hasPassword, true);
  assert.strictEqual(view.unprotectedSecrets, true);
  assert.ok(!JSON.stringify(view).includes(SERVER));

  // без шифрования файл не перезаписывается: plaintext уходит только
  // после установки мастер-пароля или явного удаления секретов
  assert.ok(readRawFile().includes(SERVER));
  assert.throws(() => storage.save(view), /незащищённые пароли/);
  assert.throws(() => storage.setServerPassword('sv_1', 'new-password'), /Установите мастер-пароль/);

  // установка мастер-пароля защищает секрет и вычищает plaintext
  storage.setMasterPassword({ next: MASTER });
  assert.strictEqual(storage.getData().unprotectedSecrets, false);
  assert.strictEqual(storage.getServerPassword('sv_1'), SERVER);
  const raw = readRawFile();
  assert.ok(!raw.includes(SERVER));
  assert.strictEqual(JSON.parse(raw).encrypted, true);

  // перезапуск: зашифрованная миграция читается без потери
  storage.lock();
  const unlocked = storage.unlock(MASTER);
  assert.strictEqual(unlocked.servers[0].hasPassword, true);
  assert.strictEqual(unlocked.unprotectedSecrets, false);
  assert.strictEqual(storage.getServerPassword('sv_1'), SERVER);
});

test('storage: явное удаление незащищённых legacy-секретов разблокирует save', () => {
  reset();
  writePlainFile(baseData([{ id: 'sv_1', host: 'h', password: SERVER }]));

  assert.strictEqual(storage.getData().unprotectedSecrets, true);
  const cleared = storage.clearServerPassword('sv_1');

  assert.deepStrictEqual(cleared, { hasPassword: false, unprotectedSecrets: false });
  assert.ok(!readRawFile().includes(SERVER));

  // сохранение снова доступно и не возвращает секрет
  storage.save(baseData([{ id: 'sv_1', host: 'h-new' }]));
  assert.strictEqual(storage.getData().servers[0].host, 'h-new');
  assert.strictEqual(storage.getData().unprotectedSecrets, false);
});

test('storage: encrypted legacy-пароль внутри servers мигрирует и перешифровывается', () => {
  reset();
  writeEncryptedFile(baseData([{ id: 'sv_1', host: 'h', authMethod: 'password', password: SERVER }]), MASTER);

  const unlocked = storage.unlock(MASTER);

  assert.strictEqual(unlocked.servers[0].hasPassword, true);
  assert.strictEqual(storage.getServerPassword('sv_1'), SERVER);
  const raw = readRawFile();
  assert.strictEqual(JSON.parse(raw).encrypted, true);
  assert.ok(!raw.includes(SERVER));
});

test('storage: unlock уже мигрированного хранилища не перезаписывает data.json', () => {
  reset();
  storage.save(baseData([{ id: 'sv_1', host: 'h' }]));
  storage.setMasterPassword({ next: MASTER });
  storage.setServerPassword('sv_1', SERVER);

  const before = readRawFile();
  storage.lock();
  assert.ok(storage.unlock(MASTER));

  // миграции нет (result.moved === 0) — файл и его mtime не трогаем
  assert.strictEqual(readRawFile(), before);
  assert.strictEqual(storage.getServerPassword('sv_1'), SERVER);
});

test('storage: сбой записи при миграции не ломает unlock, данные остаются в памяти', () => {
  reset();
  writeEncryptedFile(baseData([{ id: 'sv_1', host: 'h', password: SERVER }]), MASTER);

  const rename = fs.renameSync;
  fs.renameSync = () => { throw new Error('read-only filesystem'); };
  let unlocked;
  try {
    unlocked = storage.unlock(MASTER);
  } finally {
    fs.renameSync = rename;
  }

  // unlock не бросил: main разблокирован согласованно, миграция в памяти
  assert.ok(unlocked);
  assert.strictEqual(unlocked.servers[0].hasPassword, true);
  assert.strictEqual(storage.getServerPassword('sv_1'), SERVER);

  // следующая успешная запись фиксирует миграцию зашифрованной
  storage.setMasterPassword({ current: MASTER, next: MASTER });
  assert.strictEqual(JSON.parse(readRawFile()).encrypted, true);
  assert.ok(!readRawFile().includes(SERVER));
});

// ---------- интеграция: снятие шифрования ----------

test('storage: дубликат id с legacy-паролем не теряет второй секрет', () => {
  reset();
  writePlainFile(baseData([
    { id: 'sv_1', host: 'a.example', password: 'first-secret' },
    { id: 'sv_1', host: 'b.example', password: 'second-secret' }
  ]));

  const view = storage.getData();
  assert.deepStrictEqual(view.servers.map((s) => s.hasPassword), [true, true]);
  assert.strictEqual(view.unprotectedSecrets, true);
  assert.throws(() => storage.save(view), /незащищённые пароли/);
  assert.ok(readRawFile().includes('second-secret')); // ничего не записали и не потеряли

  // при установке мастер-пароля второй секрет сохраняется внутри шифра
  storage.setMasterPassword({ next: MASTER });
  const raw = readRawFile();
  assert.strictEqual(JSON.parse(raw).encrypted, true);
  assert.ok(!raw.includes('first-secret'));
  assert.ok(!raw.includes('second-secret'));
  storage.lock();
  const unlocked = storage.unlock(MASTER);
  assert.deepStrictEqual(unlocked.servers.map((s) => s.hasPassword), [true, true]);
});

test('storage: снятие мастер-пароля при секретах — отказ без confirmRemoveSecrets', () => {
  reset();
  storage.save(baseData([{ id: 'sv_1', host: 'h' }]));
  storage.setMasterPassword({ next: MASTER });
  storage.setServerPassword('sv_1', SERVER);

  assert.throws(
    () => storage.setMasterPassword({ current: MASTER, next: '' }),
    /Нельзя убрать мастер-пароль/
  );

  // секреты не потеряны, файл всё ещё зашифрован
  assert.strictEqual(storage.getServerPassword('sv_1'), SERVER);
  assert.strictEqual(JSON.parse(readRawFile()).encrypted, true);
});

test('storage: снятие мастер-пароля с confirmRemoveSecrets удаляет секреты явно', () => {
  reset();
  storage.save(baseData([{ id: 'sv_1', host: 'h' }]));
  storage.setMasterPassword({ next: MASTER });
  storage.setServerPassword('sv_1', SERVER);

  const res = storage.setMasterPassword({ current: MASTER, next: '', confirmRemoveSecrets: true });

  assert.strictEqual(res.encrypted, false);
  assert.strictEqual(res.secretsCleared, true);
  assert.strictEqual(storage.getServerPassword('sv_1'), undefined);
  assert.strictEqual(storage.getData().servers[0].hasPassword, false);
  const raw = readRawFile();
  assert.strictEqual(JSON.parse(raw).encrypted, false);
  assert.ok(!raw.includes(SERVER));
});

test('storage: заблокированное хранилище не отдаёт секреты и не принимает их', () => {
  reset();
  storage.save(baseData([{ id: 'sv_1', host: 'h' }]));
  storage.setMasterPassword({ next: MASTER });
  storage.setServerPassword('sv_1', SERVER);
  storage.lock();

  assert.strictEqual(storage.getData(), null);
  assert.strictEqual(storage.getServerPassword('sv_1'), undefined);
  assert.throws(() => storage.setServerPassword('sv_1', 'other'), /заблокировано/);
  assert.throws(() => storage.clearServerPassword('sv_1'), /заблокировано/);
});

// ---------- служебные пути хранилища, которые затрагивает схема секретов ----------

test('storage: unlock из незашифрованного файла и без файла', () => {
  reset();
  const empty = storage.unlock('irrelevant');
  assert.deepStrictEqual(empty.servers, []);
  assert.strictEqual(empty.unprotectedSecrets, false);

  writePlainFile(baseData([{ id: 'sv_1', host: 'h' }]));
  const loaded = storage.unlock('irrelevant');
  assert.strictEqual(loaded.servers[0].host, 'h');
  assert.strictEqual(loaded.servers[0].hasPassword, false);
  assert.strictEqual(loaded.unprotectedSecrets, false);
});

test('storage: setMasterPassword на заблокированном хранилище требует текущий пароль', () => {
  reset();
  storage.save(baseData([{ id: 'sv_1', host: 'h' }]));
  storage.setMasterPassword({ next: MASTER });
  storage.lock();

  assert.throws(() => storage.setMasterPassword({ next: 'another' }), /Введите текущий пароль/);
  assert.throws(() => storage.setMasterPassword({ current: 'wrong', next: 'another' }), /Неверный текущий пароль/);

  assert.strictEqual(storage.setMasterPassword({ current: MASTER, next: 'another' }).encrypted, true);
  storage.lock();
  assert.ok(storage.unlock('another'));
});

test('storage: getState отражает наличие, шифрование и блокировку', () => {
  reset();
  let st = storage.getState();
  assert.strictEqual(st.dataDir, BASE);
  assert.strictEqual(st.hasData, false);
  assert.strictEqual(st.encrypted, false);
  assert.strictEqual(st.locked, false);

  storage.save(baseData([{ id: 'sv_1', host: 'h' }]));
  st = storage.getState();
  assert.strictEqual(st.hasData, true);
  assert.strictEqual(st.encrypted, false);
  assert.strictEqual(st.locked, false);

  storage.setMasterPassword({ next: MASTER });
  assert.strictEqual(storage.getState().encrypted, true);
  assert.strictEqual(storage.getState().locked, false);

  storage.lock();
  assert.strictEqual(storage.getState().locked, true);
});

test('storage: save отклоняет некорректные данные', () => {
  reset();
  assert.throws(() => storage.save(null), /Некорректные данные/);
  assert.throws(() => storage.save('nope'), /Некорректные данные/);
});
