'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');

const DEFAULT_DIR = process.env.SSH_CONTROL_DATA_DIR || path.join(os.homedir(), 'SSH Control');
const DATA_FILE = 'data.json';
const SCRYPT_N = 16384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const MAX_SERVER_PASSWORD_LENGTH = 1024;

const LOCKED_MESSAGE = 'Хранилище заблокировано';
const NOT_FOUND_MESSAGE = 'Сервер не найден';
const INVALID_PASSWORD_MESSAGE = 'Некорректный пароль сервера';
const PASSWORD_REQUIRED_MESSAGE =
  'Установите мастер-пароль, чтобы сохранять пароли серверов (Настройки → Безопасность)';
const UNPROTECTED_SAVE_MESSAGE =
  'Есть незащищённые пароли серверов — установите мастер-пароль в Настройках → Безопасность ' +
  'или удалите сохранённые пароли';
const REMOVE_ENCRYPTION_MESSAGE =
  'Нельзя убрать мастер-пароль: сохранены пароли серверов. Подтвердите их удаление';

let prefsPath = null;
let dataDir = DEFAULT_DIR;
let data = null;    // расшифрованные данные
let key = null;     // производный 32-байтовый ключ
let saltHex = null; // соль текущего ключа
// Секреты в памяти, которые нельзя записать без шифрования (миграция старого
// plaintext data.json при выключенном мастер-пароле). Пока флаг поднят, save
// блокируется: иначе секреты пришлось бы записать открытым текстом.
let unprotectedSecrets = false;

function defaultData() {
  return { version: 1, servers: [], keyMeta: {}, settings: { theme: 'system' }, snippets: [] };
}

function dataFilePath() {
  return path.join(dataDir, DATA_FILE);
}

function loadRaw() {
  try {
    return JSON.parse(fs.readFileSync(dataFilePath(), 'utf8'));
  } catch {
    return null;
  }
}

// Чистая проверка структуры data.json (без I/O) — вынесена отдельно для unit-тестов.
// Принимает уже распарсенный объект: version — число; далее либо открытые данные
// (encrypted !== true и объект data), либо зашифрованный блок (encrypted === true и
// объект kdf + строки iv/tag/ciphertext).
function isValidBackup(raw) {
  if (!raw || typeof raw !== 'object') return false;
  if (typeof raw.version !== 'number') return false;
  if (raw.encrypted === true) {
    return raw.kdf !== null && typeof raw.kdf === 'object' &&
      typeof raw.iv === 'string' &&
      typeof raw.tag === 'string' &&
      typeof raw.ciphertext === 'string';
  }
  return raw.data !== null && typeof raw.data === 'object';
}

/* ---------- секреты серверов: чистые функции схемы ---------- */

// serverId у записей может быть числом или строкой — ключ secrets всегда строка.
function serverKey(server) {
  if (!server || server.id === undefined || server.id === null) return '';
  return String(server.id);
}

function secretsOf(source) {
  const secrets = source && source.secrets;
  return secrets && typeof secrets === 'object' && !Array.isArray(secrets) ? secrets : {};
}

function isServerPassword(value) {
  return typeof value === 'string' && value.length > 0;
}

/**
 * Валидация нового пароля сервера: непустая строка разумной длины.
 * @param {unknown} password
 * @returns {boolean}
 */
function isValidServerPassword(password) {
  return isServerPassword(password) && password.length <= MAX_SERVER_PASSWORD_LENGTH;
}

/**
 * Чистая миграция legacy-паролей: servers[].password → secrets[serverId].
 * Возвращает новые данные, вход не мутирует. Записи без id и записи с
 * дублирующимся id не мигрируют: в первом случае секрет не к чему привязать,
 * во втором для id уже сохранён другой пароль. Legacy-поле в обоих случаях
 * остаётся только в памяти и продолжает блокировать plaintext-запись.
 * @param {object} source данные хранилища
 * @returns {{data: object, moved: number}}
 */
function migrateLegacySecrets(source) {
  const base = source && typeof source === 'object' ? source : {};
  const secrets = Object.assign({}, secretsOf(base));
  let moved = 0;

  const servers = (Array.isArray(base.servers) ? base.servers : []).map((server) => {
    if (!server || typeof server !== 'object') return server;
    const copy = Object.assign({}, server);
    if (!('password' in copy)) return copy;
    const id = serverKey(copy);
    const legacy = copy.password;
    // Нет id — привязать секрет к серверу нечем: поле остаётся в памяти и
    // блокирует plaintext-запись (штатным UI такая запись не создаётся).
    if (!id) return copy;
    if (!isValidServerPassword(legacy)) {
      delete copy.password;
      return copy;
    }
    // Дубликат server id: в secrets[id] уже лежит другой пароль. Legacy-поле
    // второй записи оставляем как есть — секрет нельзя терять молча; оно
    // поднимет unprotectedSecrets и заблокирует plaintext-запись, а после
    // установки мастер-пароля сохранится внутри шифра.
    if (isValidServerPassword(secrets[id])) return copy;
    secrets[id] = legacy;
    moved += 1;
    delete copy.password;
    return copy;
  });

  const result = Object.assign({}, base, { servers });
  if (Object.keys(secrets).length > 0) result.secrets = secrets;
  else delete result.secrets;
  return { data: result, moved };
}

function hasStoredSecrets(source) {
  const secrets = secretsOf(source);
  return Object.keys(secrets).some((id) => isValidServerPassword(secrets[id]));
}

// Plaintext-поле password в записи сервера — только повреждённые/старые данные,
// которые не удалось мигрировать (нет id или дубликат id). Пишется лишь внутри
// шифра и только до явного удаления секретов; UI-путь для таких записей — позже.
function hasLegacyPlaintextPassword(server) {
  return !!server && isValidServerPassword(server.password);
}

function hasPlaintextSecrets(source) {
  const servers = source && Array.isArray(source.servers) ? source.servers : [];
  return hasStoredSecrets(source) || servers.some(hasLegacyPlaintextPassword);
}

/**
 * Чистая санитизация данных для рендера: у серверов нет поля password,
 * вместо него hasPassword; блок secrets наружу не отдаётся никогда.
 * @param {object} source данные хранилища
 * @param {{unprotectedSecrets?: boolean}} [flags]
 * @returns {object} копия без секретов
 */
function sanitizeForRenderer(source, flags) {
  const d = source && typeof source === 'object' ? source : {};
  const secrets = secretsOf(d);
  const servers = (Array.isArray(d.servers) ? d.servers : []).map((server) => {
    if (!server || typeof server !== 'object') return server;
    const copy = Object.assign({}, server);
    const id = serverKey(copy);
    const hasPassword = (!!id && isValidServerPassword(secrets[id])) ||
      isValidServerPassword(copy.password);
    delete copy.password;
    copy.hasPassword = hasPassword;
    return copy;
  });
  return {
    version: typeof d.version === 'number' ? d.version : 1,
    servers,
    keyMeta: d.keyMeta && typeof d.keyMeta === 'object' ? d.keyMeta : {},
    settings: d.settings && typeof d.settings === 'object' ? Object.assign({ theme: 'system' }, d.settings) : { theme: 'system' },
    snippets: Array.isArray(d.snippets) ? d.snippets : [],
    unprotectedSecrets: !!(flags && flags.unprotectedSecrets)
  };
}

// Данные из рендера не являются доверенной границей: секреты сюда не пишутся,
// hasPassword — вычисляемый признак для UI, в data.json не хранится.
function stripIncomingSecrets(incoming) {
  const clean = Object.assign({}, incoming);
  delete clean.secrets;
  delete clean.unprotectedSecrets;
  clean.servers = (Array.isArray(incoming.servers) ? incoming.servers : []).map((server) => {
    if (!server || typeof server !== 'object') return server;
    const copy = Object.assign({}, server);
    delete copy.password;
    delete copy.hasPassword;
    return copy;
  });
  return clean;
}

// Секреты удалённых серверов не остаются висеть в хранилище.
function retainSecretsForServers(secrets, servers) {
  const source = secrets || {};
  const retained = {};
  for (const server of Array.isArray(servers) ? servers : []) {
    const id = serverKey(server);
    if (id && isValidServerPassword(source[id])) retained[id] = source[id];
  }
  return retained;
}

function withoutPassword(server) {
  const copy = Object.assign({}, server);
  delete copy.password;
  return copy;
}

function withoutAllSecrets(source) {
  const clean = Object.assign({}, source);
  delete clean.secrets;
  delete clean.unprotectedSecrets;
  clean.servers = (Array.isArray(source.servers) ? source.servers : []).map((server) => {
    if (!server || typeof server !== 'object') return server;
    return withoutPassword(server);
  });
  return clean;
}

function findServer(source, serverId) {
  const id = serverId === undefined || serverId === null ? '' : String(serverId);
  const servers = source && Array.isArray(source.servers) ? source.servers : [];
  return servers.find((server) => server && serverKey(server) === id) || null;
}

/* c8 ignore start */
function savePrefs() {
  try {
    fs.mkdirSync(path.dirname(prefsPath), { recursive: true });
    fs.writeFileSync(prefsPath, JSON.stringify({ dataDir }, null, 2));
  } catch {}
}

function init(userDataPath) {
  prefsPath = path.join(userDataPath, 'prefs.json');
  try {
    const p = JSON.parse(fs.readFileSync(prefsPath, 'utf8'));
    if (p.dataDir) dataDir = p.dataDir;
  } catch {}
}

/* c8 ignore stop */
function getState() {
  const raw = loadRaw();
  return {
    dataDir,
    hasData: !!raw,
    encrypted: !!(raw && raw.encrypted),
    locked: !!(raw && raw.encrypted && !data)
  };
}

// Внутренние данные main (с секретами). null — зашифрованное хранилище заблокировано.
function loadData() {
  if (data) return data;
  const raw = loadRaw();
  if (raw && raw.encrypted) return null;
  data = (raw && raw.data) || defaultData();
  applySecretMigration();
  return data;
}

// Миграция выполняется один раз при загрузке/разблокировке. Переписываем
// data.json только когда действительно перенесли секреты: уже мигрированный
// блок secrets не должен менять mtime при каждом unlock. Если шифрование
// выключено — держим секреты в памяти и блокируем save до установки
// мастер-пароля/удаления.
function applySecretMigration() {
  if (!data) return 0;
  const result = migrateLegacySecrets(data);
  data = result.data;
  if (key) {
    if (result.moved > 0) {
      // Сбой записи (read-only диск) не должен ломать data:unlock: данные и
      // ключ уже опубликованы согласованно, мигрированные секреты живут в
      // памяти, а запись повторится при следующем save. На диске секрет
      // остаётся внутри шифра — открытым текстом он не появляется.
      try {
        writeData();
      } catch {
        // миграция останется в памяти до следующего успешного сохранения
      }
    }
    unprotectedSecrets = false;
  } else {
    unprotectedSecrets = hasPlaintextSecrets(data);
  }
  return result.moved;
}

function getData() {
  const internal = loadData();
  if (!internal) return null;
  return sanitizeForRenderer(internal, { unprotectedSecrets });
}

function unlock(password) {
  const raw = loadRaw();
  unprotectedSecrets = false;
  if (!raw) {
    data = defaultData();
    return getData();
  }
  if (!raw.encrypted) {
    data = raw.data || defaultData();
    applySecretMigration();
    return getData();
  }
  const { salt, n, r, p } = raw.kdf;
  const derived = crypto.scryptSync(String(password || ''), Buffer.from(salt, 'hex'), 32, { N: n, r, p });
  let decrypted;
  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', derived, Buffer.from(raw.iv, 'hex'));
    decipher.setAuthTag(Buffer.from(raw.tag, 'hex'));
    const dec = Buffer.concat([decipher.update(Buffer.from(raw.ciphertext, 'hex')), decipher.final()]);
    decrypted = JSON.parse(dec.toString('utf8'));
  } catch {
    return null;
  }
  // Публикуем данные и ключ только после полностью проверенной расшифровки:
  // при неверном пароле data/key остаются сброшенными и UI согласованно
  // «заблокирован». Миграция секретов выполняется уже после публикации —
  // сбой её записи не должен ломать unlock (см. applySecretMigration).
  data = decrypted;
  key = derived;
  saltHex = salt;
  applySecretMigration();
  return getData();
}

function lock() {
  data = null;
  key = null;
  saltHex = null;
  unprotectedSecrets = false;
  return true;
}

function writeData() {
  // Инвариант #37: без мастер-пароля секреты не пишутся ни в каком виде.
  if (!key && hasPlaintextSecrets(data)) throw new Error(PASSWORD_REQUIRED_MESSAGE);
  fs.mkdirSync(dataDir, { recursive: true });
  let out;
  if (key) {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    const ciphertext = Buffer.concat([cipher.update(JSON.stringify(data), 'utf8'), cipher.final()]);
    out = {
      version: 1,
      encrypted: true,
      kdf: { salt: saltHex, n: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P },
      iv: iv.toString('hex'),
      tag: cipher.getAuthTag().toString('hex'),
      ciphertext: ciphertext.toString('hex')
    };
  } else {
    out = { version: 1, encrypted: false, data };
  }
  const tmp = dataFilePath() + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(out, null, 2));
  fs.renameSync(tmp, dataFilePath());
}

function save(newData) {
  if (!newData || typeof newData !== 'object') throw new Error('Некорректные данные');
  const raw = loadRaw();
  if (raw && raw.encrypted && !data) throw new Error(LOCKED_MESSAGE);
  const internal = loadData();
  if (!internal) throw new Error(LOCKED_MESSAGE);
  if (unprotectedSecrets) throw new Error(UNPROTECTED_SAVE_MESSAGE);

  const clean = stripIncomingSecrets(newData);
  const secrets = retainSecretsForServers(secretsOf(internal), clean.servers);
  data = Object.assign(clean, Object.keys(secrets).length > 0 ? { secrets } : {});
  writeData();
  return true;
}

/**
 * Main-only API для сервисов: пароль сервера из хранилища. Наружу (в IPC)
 * не выставляется; рендер знает только hasPassword.
 * @param {string|number} serverId
 * @returns {string|undefined}
 */
function getServerPassword(serverId) {
  const internal = loadData();
  if (!internal) return undefined;
  const id = serverId === undefined || serverId === null ? '' : String(serverId);
  if (!id) return undefined;
  const secrets = secretsOf(internal);
  if (isValidServerPassword(secrets[id])) return secrets[id];
  const legacy = findServer(internal, id);
  return legacy && isValidServerPassword(legacy.password) ? legacy.password : undefined;
}

/**
 * Сохранить пароль сервера. Разрешено только при установленном мастер-пароле:
 * незашифрованного хранения секретов нет.
 * @param {string|number} serverId
 * @param {string} password
 * @returns {{hasPassword: boolean, unprotectedSecrets: boolean}}
 */
function setServerPassword(serverId, password) {
  const internal = loadData();
  if (!internal) throw new Error(LOCKED_MESSAGE);
  const server = findServer(internal, serverId);
  if (!server) throw new Error(NOT_FOUND_MESSAGE);
  if (!isValidServerPassword(password)) throw new Error(INVALID_PASSWORD_MESSAGE);
  if (!key) throw new Error(PASSWORD_REQUIRED_MESSAGE);

  const secrets = Object.assign({}, secretsOf(internal));
  secrets[serverKey(server)] = password;
  data = Object.assign({}, internal, { secrets });
  unprotectedSecrets = false;
  writeData();
  return { hasPassword: true, unprotectedSecrets: false };
}

/**
 * Удалить сохранённый пароль сервера. Работает и без мастер-пароля — это
 * явный путь очистки незащищённых секретов; после последнего такого секрета
 * файл перезаписывается без plaintext.
 * @param {string|number} serverId
 * @returns {{hasPassword: boolean, unprotectedSecrets: boolean}}
 */
function clearServerPassword(serverId) {
  const internal = loadData();
  if (!internal) throw new Error(LOCKED_MESSAGE);
  const server = findServer(internal, serverId);
  if (!server) throw new Error(NOT_FOUND_MESSAGE);

  const id = serverKey(server);
  const secrets = Object.assign({}, secretsOf(internal));
  const hadSecret = isValidServerPassword(secrets[id]);
  const hadLegacy = hasLegacyPlaintextPassword(server);
  if (!hadSecret && !hadLegacy) return { hasPassword: false, unprotectedSecrets };

  if (hadSecret) delete secrets[id];
  const nextServers = hadLegacy
    ? internal.servers.map((item) => (item === server ? withoutPassword(item) : item))
    : internal.servers;
  const nextData = Object.assign({}, internal, { servers: nextServers });
  if (Object.keys(secrets).length > 0) nextData.secrets = secrets;
  else delete nextData.secrets;
  data = nextData;

  const remaining = hasPlaintextSecrets(data);
  unprotectedSecrets = !key && remaining;
  if (key || !remaining) writeData();
  return { hasPassword: false, unprotectedSecrets };
}

function setMasterPassword({ current, next, confirmRemoveSecrets } = {}) {
  const raw = loadRaw();
  if (raw && raw.encrypted && !data) {
    if (!current) throw new Error('Введите текущий пароль');
    if (!unlock(current)) throw new Error('Неверный текущий пароль');
  }
  const internal = loadData();
  if (!internal) throw new Error(LOCKED_MESSAGE);

  if (!next) {
    const hasSecrets = hasPlaintextSecrets(internal);
    if (hasSecrets && confirmRemoveSecrets !== true) throw new Error(REMOVE_ENCRYPTION_MESSAGE);
    data = withoutAllSecrets(internal);
    key = null;
    saltHex = null;
    unprotectedSecrets = false;
    writeData();
    return { encrypted: false, secretsCleared: hasSecrets };
  }

  saltHex = crypto.randomBytes(16).toString('hex');
  key = crypto.scryptSync(String(next), Buffer.from(saltHex, 'hex'), 32, { N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P });
  unprotectedSecrets = false;
  writeData();
  return { encrypted: true, secretsCleared: false };
}

/* c8 ignore start */
function changeDir(newDir) {
  if (!newDir) return dataDir;
  const src = dataFilePath();
  if (fs.existsSync(src)) {
    fs.mkdirSync(newDir, { recursive: true });
    fs.copyFileSync(src, path.join(newDir, DATA_FILE));
  }
  dataDir = newDir;
  savePrefs();
  return dataDir;
}

function exportBackup(destPath) {
  if (!destPath) throw new Error('Не указан путь для резервной копии');
  const src = dataFilePath();
  if (!fs.existsSync(src)) {
    writeData();
  }
  fs.copyFileSync(dataFilePath(), destPath);
  return destPath;
}

function restoreBackup(srcPath) {
  if (!srcPath) throw new Error('Не указан путь резервной копии');
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(srcPath, 'utf8'));
  } catch {
    throw new Error('Файл не является корректным JSON');
  }
  if (!isValidBackup(raw)) throw new Error('Неверный формат резервной копии');
  fs.mkdirSync(dataDir, { recursive: true });
  const tmp = dataFilePath() + '.tmp';
  fs.copyFileSync(srcPath, tmp);
  fs.renameSync(tmp, dataFilePath());
  lock();
  return true;
}

/* c8 ignore stop */
module.exports = {
  defaultData,
  isValidBackup,
  isValidServerPassword,
  migrateLegacySecrets,
  sanitizeForRenderer,
  init,
  getState,
  getData,
  getServerPassword,
  setServerPassword,
  clearServerPassword,
  unlock,
  lock,
  save,
  setMasterPassword,
  changeDir,
  exportBackup,
  restoreBackup,
  get dataDir() { return dataDir; }
};
