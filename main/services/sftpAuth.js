'use strict';

// Разрешение сервера и auth-материала для SFTP-подключения (#51, #37).
// Вынесено из main.js (CODE-RULES §2.2): IPC-делегат остаётся одной строкой,
// а данные сервера и пароль не покидают main-процесс. Пароль берётся из
// main-only API storage.getServerPassword — не из полей данных сервера
// (PROMPT-SFTP §7.2), поэтому в данных рендера пароля нет.

const storage = require('./storage');

const LOCKED_MESSAGE = 'Хранилище заблокировано — откройте приложение и введите мастер-пароль';
const NOT_FOUND_MESSAGE = 'Сервер не найден';

/**
 * Сервер из данных хранилища по id. id сравнивается как строка: в data.json
 * он может быть числом или строкой.
 * @param {{servers?: Array<object>}|null} data расшифрованные, санитизированные данные
 * @param {string|number} serverId
 * @returns {object|null}
 */
function findServerById(data, serverId) {
  const servers = data && Array.isArray(data.servers) ? data.servers : [];
  return servers.find((item) => item && String(item.id) === String(serverId)) || null;
}

/**
 * Сервер для SFTP-подключения. Заблокированное хранилище отличается от
 * отсутствующего сервера: пользователю нужен разный текст ошибки (#51).
 * @param {string|number} serverId
 * @param {{getState: Function, getData: Function}} [store] для тестов; по умолчанию storage
 * @returns {object} данные сервера (без секретов)
 * @throws {Error} «Хранилище заблокировано…» | «Сервер не найден»
 */
function resolveServer(serverId, store) {
  const dataStore = store || storage;
  if (dataStore.getState().locked) throw new Error(LOCKED_MESSAGE);
  const server = findServerById(dataStore.getData(), serverId);
  if (!server) throw new Error(NOT_FOUND_MESSAGE);
  return server;
}

/**
 * Auth-материал для ssh2: пароль подставляется только в main; для ключа —
 * ssh-agent (приватный ключ sftp.js при необходимости читает сам). Пустой
 * SSH_AUTH_SOCK → {}, тогда sftp.js пробует ключ из файла.
 * @param {object} server данные сервера (без секретов)
 * @param {{password?: string, env?: object}} [options] пароль из main-only API и env
 * @returns {{password?: string}|{agent?: string}|{}}
 */
function buildAuth(server, options) {
  const s = server || {};
  const opts = options || {};
  const environment = opts.env || process.env;
  if (s.authMethod === 'password') {
    return { password: opts.password === undefined ? undefined : String(opts.password) };
  }
  if (s.authMethod === 'key') {
    const agent = environment.SSH_AUTH_SOCK;
    return typeof agent === 'string' && agent.length > 0 ? { agent } : {};
  }
  return {};
}

// Пароль сервера запрашивается только у main-only API хранилища. Пустое
// значение не превращается в секрет: ошибку даст buildAuthCandidates в sftp.js.
function readServerPassword(dataStore, serverId) {
  if (typeof dataStore.getServerPassword !== 'function') return undefined;
  const value = dataStore.getServerPassword(serverId);
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

/**
 * Сервер + auth-материал для SFTP-подключения по id (IPC sftp:connect).
 * @param {string|number} serverId
 * @param {object} [store] для тестов; по умолчанию storage
 * @returns {{server: object, auth: object}}
 */
function resolveServerAuth(serverId, store) {
  const dataStore = store || storage;
  const server = resolveServer(serverId, dataStore);
  const password = server.authMethod === 'password' ? readServerPassword(dataStore, serverId) : undefined;
  return { server, auth: buildAuth(server, { password }) };
}

module.exports = {
  findServerById,
  resolveServer,
  buildAuth,
  resolveServerAuth
};
