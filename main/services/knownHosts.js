'use strict';

// Чистый парсер/матчер/сериализатор ~/.ssh/known_hosts (issue #50).
// Файловый ввод-вывод, ssh2 и события живут в sftp.js — этот модуль ничего
// не знает про сеть и ФС, поэтому юнитится без окружения (PROMPT-SFTP §10.1).

const crypto = require('crypto');

// Формат строки OpenSSH: "hostnames keytype key [comment]". Строки с маркерами
// (@cert-authority/@revoked) в v1 пропускаем: иначе чужой ключ можно объявить
// доверенным, а @revoked требует отдельной семантики отзыва.
const HASHED_PREFIX = '|1|';
const HASHED_PARTS = 4;
const MAX_HOSTS_FILE_LINES = 200000;
const MAX_KEY_TYPE_LENGTH = 128;
const HOST_PATTERN_RE = /^[A-Za-z0-9._:\-]+$/;
const KEY_TYPE_RE = /^[A-Za-z0-9@._-]+$/;
const PRINTABLE_TEXT_RE = /^[\x20-\x7e]+$/;

function decodeBase64(value) {
  if (typeof value !== 'string' || value.length === 0) return null;
  const decoded = Buffer.from(value, 'base64');
  return decoded.length > 0 ? decoded : null;
}

/**
 * Разбирает одну строку known_hosts.
 * @param {string} line
 * @returns {{hosts: string[], keyType: string, key: string, hashed: boolean,
 *   salt?: string, hmac?: string}|null} null — пустая/комментарий/маркер/битая строка
 */
function parseKnownHostsLine(line) {
  if (typeof line !== 'string') return null;
  const trimmed = line.trim();
  if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('@')) return null;

  const fields = trimmed.split(/\s+/);
  if (fields.length < 3) return null;
  const [hostsField, keyType, key] = fields;
  if (!hostsField || !keyType || !key) return null;

  const entry = { hosts: [], keyType, key, hashed: false };
  if (hostsField.startsWith(HASHED_PREFIX)) {
    const parts = hostsField.split('|');
    if (parts.length !== HASHED_PARTS || parts[1] !== '1') return null;
    const salt = decodeBase64(parts[2]);
    const hmac = decodeBase64(parts[3]);
    if (!salt || !hmac) return null;
    entry.hashed = true;
    entry.salt = parts[2];
    entry.hmac = parts[3];
    entry.hosts = [hostsField];
    return entry;
  }

  entry.hosts = hostsField.split(',').filter((pattern) => pattern.length > 0);
  return entry.hosts.length > 0 ? entry : null;
}

// OpenSSH ищет в known_hosts строку "host" для порта 22 и "[host]:port" иначе.
// Хосты сравниваются без учёта регистра: OpenSSH нормализует hostname в нижний
// регистр (match_hostname), поэтому lookup тоже lower-case.
function hostLookup(host, port) {
  const portNumber = port === undefined || port === null || port === '' ? 22 : Number(port);
  const hostname = String(host).toLowerCase();
  return portNumber === 22 ? hostname : `[${hostname}]:${portNumber}`;
}

// known_hosts допускает шаблоны * и ? (OpenSSH match_pattern); остальные
// символы сравниваются буквально, никакой интерпретации из файла не выполняем.
function hostPatternMatches(pattern, lookup) {
  if (pattern === lookup) return true;
  if (!pattern.includes('*') && !pattern.includes('?')) return false;
  const escaped = pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const source = escaped.replace(/\\\*/g, '.*').replace(/\\\?/g, '.');
  return new RegExp(`^${source}$`).test(lookup);
}

// Семантика OpenSSH match_pattern_list для списка хостов одной строки:
// шаблон с ведущим '!' — исключение, любой негативный матч побеждает;
// иначе достаточно любого позитивного матча. Регистр шаблонов и lookup
// не важен (хосты lower-case).
function hostListMatches(patterns, lookup) {
  let positive = false;
  for (const rawPattern of patterns) {
    const negated = rawPattern.startsWith('!');
    const pattern = (negated ? rawPattern.slice(1) : rawPattern).toLowerCase();
    if (!hostPatternMatches(pattern, lookup)) continue;
    if (negated) return false;
    positive = true;
  }
  return positive;
}

/**
 * Совпадает ли запись known_hosts с хостом/портом (обычные, списки, `!`-исключения,
 * [host]:port, хэшированные |1|salt|hmac-sha1). Регистр хоста не важен.
 * @param {object|null} entry результат parseKnownHostsLine
 * @param {string} host
 * @param {number|string} [port]
 * @returns {boolean}
 */
function hostMatches(entry, host, port) {
  if (!entry || !host) return false;
  const lookup = hostLookup(host, port);

  if (entry.hashed) {
    const salt = decodeBase64(entry.salt);
    const expected = decodeBase64(entry.hmac);
    if (!salt || !expected) return false;
    // OpenSSH хэширует hostname в нижнем регистре (и "[host]:port" для не-22).
    const actual = crypto.createHmac('sha1', salt).update(lookup).digest();
    return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
  }

  if (!Array.isArray(entry.hosts)) return false;
  return hostListMatches(entry.hosts, lookup);
}

function knownHostLines(textOrLines) {
  if (Array.isArray(textOrLines)) {
    return textOrLines.filter((line) => typeof line === 'string').slice(0, MAX_HOSTS_FILE_LINES);
  }
  if (typeof textOrLines !== 'string') return [];
  return textOrLines.split(/\r?\n/).slice(0, MAX_HOSTS_FILE_LINES);
}

function keyEqualsEntry(rawKey, entry) {
  const known = decodeBase64(entry.key);
  return known !== null && known.length === rawKey.length && crypto.timingSafeEqual(known, rawKey);
}

/**
 * Ищет host key в known_hosts.
 * @param {string|string[]} textOrLines содержимое файла или массив строк
 * @param {string} host
 * @param {number|string} [port]
 * @param {Buffer} rawKey сырой host key blob от ssh2
 * @returns {{status: 'ok'|'changed'|'unknown', entry?: object}}
 *   ok — хост найден и ключ совпал; changed — хост найден, ключ другой;
 *   unknown — хоста нет (решение принимает пользователь)
 */
function matchKnownHosts(textOrLines, host, port, rawKey) {
  if (!Buffer.isBuffer(rawKey) || rawKey.length === 0) return { status: 'unknown' };

  let changed = null;
  for (const line of knownHostLines(textOrLines)) {
    const entry = parseKnownHostsLine(line);
    if (!entry || !hostMatches(entry, host, port)) continue;
    if (keyEqualsEntry(rawKey, entry)) return { status: 'ok', entry };
    if (!changed) changed = entry;
  }
  return changed ? { status: 'changed', entry: changed } : { status: 'unknown' };
}

/**
 * Отпечаток в формате OpenSSH: "SHA256:" + base64(sha256(blob)) без хвостовых '='.
 * @param {Buffer} rawKey
 * @returns {string} пустая строка для невалидного входа
 */
function fingerprintSha256(rawKey) {
  if (!Buffer.isBuffer(rawKey) || rawKey.length === 0) return '';
  const digest = crypto.createHash('sha256').update(rawKey).digest('base64');
  return `SHA256:${digest.replace(/=+$/, '')}`;
}

/**
 * Алгоритм ключа из сырого SSH blob (первая SSH-строка: uint32 длина + строка).
 * @param {Buffer} rawKey
 * @returns {string} например 'ssh-ed25519'; пустая строка для битого blob
 */
function keyTypeFromBlob(rawKey) {
  if (!Buffer.isBuffer(rawKey) || rawKey.length < 5) return '';
  const length = rawKey.readUInt32BE(0);
  if (length === 0 || length > MAX_KEY_TYPE_LENGTH || length + 4 > rawKey.length) return '';
  const value = rawKey.subarray(4, 4 + length).toString('utf8');
  return PRINTABLE_TEXT_RE.test(value) ? value : '';
}

/**
 * Строка для append в known_hosts: "host keytype base64(blob)" или
 * "[host]:port keytype base64(blob)". Небезопасные host/keyType/port
 * отклоняются: host приходит из данных сервера и не должен дописывать
 * произвольные строки в известный файл.
 * @returns {string}
 */
function formatKnownHostsLine(host, port, keyType, rawKey) {
  const rawHostname = String(host === undefined || host === null ? '' : host).trim();
  if (!rawHostname || !HOST_PATTERN_RE.test(rawHostname)) {
    throw new Error('Недопустимый адрес сервера для known_hosts');
  }
  const portNumber = port === undefined || port === null || port === '' ? 22 : Number(port);
  if (!Number.isInteger(portNumber) || portNumber < 1 || portNumber > 65535) {
    throw new Error('Недопустимый порт для known_hosts');
  }
  if (typeof keyType !== 'string' || !KEY_TYPE_RE.test(keyType)) {
    throw new Error('Недопустимый тип ключа для known_hosts');
  }
  if (!Buffer.isBuffer(rawKey) || rawKey.length === 0) {
    throw new Error('Недопустимый ключ для known_hosts');
  }
  // OpenSSH хранит хосты в нижнем регистре (format_host_entry): пишем так же,
  // чтобы следующая проверка не зависела от регистра в данных сервера.
  const hostname = rawHostname.toLowerCase();
  const hostField = portNumber === 22 ? hostname : `[${hostname}]:${portNumber}`;
  return `${hostField} ${keyType} ${rawKey.toString('base64')}`;
}

module.exports = {
  parseKnownHostsLine,
  hostMatches,
  matchKnownHosts,
  fingerprintSha256,
  keyTypeFromBlob,
  formatKnownHostsLine
};
