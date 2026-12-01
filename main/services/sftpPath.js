'use strict';

// Чистые функции SFTP-листинга (issue #51, PROMPT-SFTP §10.1): posix-пути,
// валидация имён, форматирование размера/прав/даты и сортировка. Модуль не
// ходит в сеть и ФС, не знает про ssh2/electron — поэтому юнитится node:test.

const path = require('path');

const INVALID_NAME = 'Недопустимое имя';
const INVALID_PATH = 'Недопустимый путь';
const UNKNOWN = '—';
const SIZE_UNITS = ['КБ', 'МБ', 'ГБ', 'ТБ'];
const CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/;

// Биты типа файла в st_mode (SFTP permissions). ssh2 отдаёт их в attrs.mode
// прямо из READDIR, поэтому тип записи в листинге не требует lstat на каждый файл.
const UNIX_FILE_TYPE = Object.freeze({
  mask: 0o170000,
  dir: 0o040000,
  symlink: 0o120000,
  file: 0o100000
});

/**
 * Имя записи — ровно один сегмент пути: без `/`, `.`/`..`, управляющих символов
 * и пустым быть не может (имя приходит из рендера, то есть недоверенно).
 * @param {unknown} name
 * @returns {string} проверенное имя
 * @throws {Error} «Недопустимое имя»
 */
function validateEntryName(name) {
  if (typeof name !== 'string') throw new Error(INVALID_NAME);
  if (name.length === 0 || name === '.' || name === '..') throw new Error(INVALID_NAME);
  if (name.includes('/') || CONTROL_CHARS_RE.test(name)) throw new Error(INVALID_NAME);
  return name;
}

/**
 * Абсолютный нормализованный posix-каталог. Отвергаем `..`-сегменты, `//`,
 * NUL и управляющие символы: путь приходит из рендера, а не из системного
 * диалога (PROMPT-SFTP §7.3). Одиночные `.` нормализуются.
 * @param {unknown} dir
 * @returns {string} нормализованный абсолютный путь
 * @throws {Error} «Недопустимый путь»
 */
function normalizeRemoteDir(dir) {
  if (typeof dir !== 'string' || dir.length === 0) throw new Error(INVALID_PATH);
  if (!dir.startsWith('/') || dir.includes('//') || CONTROL_CHARS_RE.test(dir)) {
    throw new Error(INVALID_PATH);
  }
  if (dir.split('/').includes('..')) throw new Error(INVALID_PATH);
  // posix.normalize сохраняет хвостовой слэш — убираем его (кроме корня),
  // чтобы joinRemotePath не склеивал `//`.
  return path.posix.normalize(dir).replace(/\/+$/, '') || '/';
}

/**
 * posix-join каталога и одного имени: без `..`/`//`/`\0` и без выхода за `dir`.
 * @param {unknown} dir абсолютный каталог
 * @param {unknown} name один сегмент имени
 * @returns {string}
 */
function joinRemotePath(dir, name) {
  const base = normalizeRemoteDir(dir);
  const segment = validateEntryName(name);
  return base === '/' ? `/${segment}` : `${base}/${segment}`;
}

function isHidden(name) {
  return typeof name === 'string' && name.startsWith('.');
}

/**
 * Человекочитаемый размер: байты, затем КБ/МБ/ГБ/ТБ с одним знаком после точки.
 * Для каталогов размер не выводится — это решает formatEntry (`sizeText: '—'`).
 * @param {unknown} bytes
 * @returns {string} например `12.3 КБ`; `—` для неизвестного размера
 */
function formatSize(bytes) {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) return UNKNOWN;
  if (bytes < 1024) return `${Math.round(bytes)} Б`;
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < SIZE_UNITS.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value.toFixed(1).replace(/\.0$/, '')} ${SIZE_UNITS[unit]}`;
}

function permissionBits(mode, bits) {
  return {
    read: (mode & (bits << 2)) !== 0,
    write: (mode & (bits << 1)) !== 0,
    exec: (mode & bits) !== 0
  };
}

// setuid/setgid/sticky упрощены до замены x на s/t (без учёта S/T-поведения).
function execChar(exec, special, letter) {
  if (!special) return exec ? 'x' : '-';
  return exec ? letter : letter.toUpperCase();
}

/**
 * `drwxr-xr-x`-представление st_mode (тип d/-/l + права rwx).
 * @param {unknown} mode
 * @returns {string} 10 символов; `—` для неизвестного mode
 */
function formatMode(mode) {
  if (typeof mode !== 'number' || !Number.isFinite(mode)) return UNKNOWN;
  const typeBits = mode & UNIX_FILE_TYPE.mask;
  const type = typeBits === UNIX_FILE_TYPE.dir ? 'd' : typeBits === UNIX_FILE_TYPE.symlink ? 'l' : '-';
  const user = permissionBits(mode, 0o100);
  const group = permissionBits(mode, 0o010);
  const other = permissionBits(mode, 0o001);
  const chars = [
    type,
    user.read ? 'r' : '-', user.write ? 'w' : '-', execChar(user.exec, (mode & 0o4000) !== 0, 's'),
    group.read ? 'r' : '-', group.write ? 'w' : '-', execChar(group.exec, (mode & 0o2000) !== 0, 's'),
    other.read ? 'r' : '-', other.write ? 'w' : '-', execChar(other.exec, (mode & 0o1000) !== 0, 't')
  ];
  return chars.join('');
}

function pad2(value) {
  return String(value).padStart(2, '0');
}

/**
 * Короткая дата изменения `ДД.ММ.ГГГГ ЧЧ:ММ` без зависимости от локали.
 * По умолчанию — локальное время пользователя; `timeZone: 'UTC'` нужен для
 * детерминированных тестов.
 * @param {unknown} epochSec секунды Unix
 * @param {'UTC'|undefined} [timeZone]
 * @returns {string} `—` для неизвестного/нулевого времени
 */
function formatMtime(epochSec, timeZone) {
  if (typeof epochSec !== 'number' || !Number.isFinite(epochSec) || epochSec <= 0) return UNKNOWN;
  const date = new Date(epochSec * 1000);
  if (Number.isNaN(date.getTime())) return UNKNOWN;
  const utc = timeZone === 'UTC';
  const day = utc ? date.getUTCDate() : date.getDate();
  const month = (utc ? date.getUTCMonth() : date.getMonth()) + 1;
  const year = utc ? date.getUTCFullYear() : date.getFullYear();
  const hours = utc ? date.getUTCHours() : date.getHours();
  const minutes = utc ? date.getUTCMinutes() : date.getMinutes();
  return `${pad2(day)}.${pad2(month)}.${pad2(year)} ${pad2(hours)}:${pad2(minutes)}`;
}

/**
 * Тип записи листинга по битам mode (SFTP READDIR attrs).
 * @param {unknown} mode
 * @returns {'file'|'dir'|'symlink'}
 */
function fileTypeFromMode(mode) {
  if (typeof mode !== 'number' || !Number.isFinite(mode)) return 'file';
  const typeBits = mode & UNIX_FILE_TYPE.mask;
  if (typeBits === UNIX_FILE_TYPE.dir) return 'dir';
  if (typeBits === UNIX_FILE_TYPE.symlink) return 'symlink';
  return 'file';
}

/**
 * Запись листинга в контракт IPC §6.3: никакого сырого st_mode, только готовая
 * к показу строка. `size` в байтах остаётся для UI/трансферов (#52–53).
 * @param {unknown} name имя из READDIR (недоверенное)
 * @param {{size?: number, mode?: number, mtime?: number}|null} [attrs]
 * @returns {{name: string, type: 'file'|'dir'|'symlink', size: number|null,
 *   sizeText: string, modeText: string, mtimeText: string, hidden: boolean}}
 */
function formatEntry(name, attrs) {
  const a = attrs || {};
  const entryName = typeof name === 'string' ? name : name == null ? '' : String(name);
  const type = fileTypeFromMode(a.mode);
  const size = typeof a.size === 'number' && Number.isFinite(a.size) ? a.size : null;
  return {
    name: entryName,
    type,
    size,
    sizeText: type === 'dir' ? UNKNOWN : formatSize(size),
    modeText: formatMode(a.mode),
    mtimeText: formatMtime(a.mtime),
    hidden: isHidden(entryName)
  };
}

function compareNames(left, right) {
  const a = left.toLowerCase();
  const b = right.toLowerCase();
  if (a !== b) return a < b ? -1 : 1;
  // Регистр стал одинаковым — детерминированный порядок по исходной строке.
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

/**
 * Порядок листинга: каталоги первыми, затем по имени без учёта регистра.
 * Не мутирует вход; результат — новый массив.
 * @param {Array<{name?: string, type?: string}>|null} entries
 * @returns {Array<object>}
 */
function sortEntries(entries) {
  const list = Array.isArray(entries) ? entries.slice() : [];
  return list.sort((left, right) => {
    const leftDir = left && left.type === 'dir' ? 0 : 1;
    const rightDir = right && right.type === 'dir' ? 0 : 1;
    if (leftDir !== rightDir) return leftDir - rightDir;
    const leftName = String((left && left.name) || '');
    const rightName = String((right && right.name) || '');
    return compareNames(leftName, rightName);
  });
}

module.exports = {
  UNIX_FILE_TYPE,
  validateEntryName,
  normalizeRemoteDir,
  joinRemotePath,
  isHidden,
  formatSize,
  formatMode,
  formatMtime,
  fileTypeFromMode,
  formatEntry,
  sortEntries
};
