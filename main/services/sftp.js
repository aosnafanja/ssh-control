'use strict';

const fs = require('fs');
const path = require('path');
const { Client } = require('ssh2');

const { expandTilde } = require('./connect');
const { sshDir } = require('./keys');
const {
  matchKnownHosts,
  fingerprintSha256,
  keyTypeFromBlob,
  formatKnownHostsLine
} = require('./knownHosts');
const { joinRemotePath, normalizeRemoteDir, formatEntry, sortEntries } = require('./sftpPath');
const { resolveServerAuth } = require('./sftpAuth');

const DEFAULT_PORT = 22;
const SESSION_ID_PREFIX = 'sftp_';
const SESSION_GONE = 'SFTP-сессия не найдена — подключитесь заново';
const SFTP_IDLE_TIMEOUT_MS = 5 * 60 * 1000;
const SFTP_READY_TIMEOUT_MS = 20000;
const SFTP_KEEPALIVE_INTERVAL_MS = 0;
const IDLE_SWEEP_INTERVAL_MS = 60 * 1000;
const HOST_KEY_DECISION_TIMEOUT_MS = 60 * 1000;
const HOST_KEY_CACHE_SEPARATOR = '\u0000';

const sessions = new Map();
// #53: подписчики на закрытие сессии (sftpTransfer отменяет трансферы сессии).
const sessionCloseListeners = new Set();
// Параллельные connect к одному serverId: второй детерминированно отклоняется,
// чтобы не закрывать сессию/соединение первой попытки (§6.2 п.4).
const pendingConnects = new Map();
let seq = 0;
let eventSink = null;
let idleSweepTimer = null;

// main.js инжектит сюда функцию, отправляющую события в рендер
// (mainWindow.webContents.send). Сервис не знает про BrowserWindow.
function setEventSink(sink) {
  eventSink = typeof sink === 'function' ? sink : null;
}

function emit(channel, ...args) {
  if (typeof eventSink === 'function') eventSink(channel, ...args);
}

function onSessionClosed(listener) {
  sessionCloseListeners.add(listener);
}

// Ошибка подписчика не должна мешать закрытию сессии.
function notifySessionClosed(sessionId, reason) {
  for (const listener of sessionCloseListeners) {
    try { listener(sessionId, reason); } catch { /* подписчик не мешает закрытию */ }
  }
}

// Подсказка ssh-add для текстов ошибок: только basename ключа из данных
// сервера, никакого произвольного пути наружу не уходит.
function sshAddHint(server) {
  const keyPath = String((server && server.keyPath) || '').trim();
  return `ssh-add ~/.ssh/${keyPath ? path.basename(keyPath) : '<key>'}`;
}

function validateServer(server) {
  const s = server || {};
  if (!s.host) throw new Error('Не заполнен адрес сервера');
  if (!s.user) throw new Error('Не заполнен пользователь сервера');
  return s;
}

// Порт из данных сервера: пусто — 22, иначе только целое 1..65535. Раньше
// `-5`/`65536`/`abc` молча превращались в 22 или проходили в ssh2.
function normalizePort(port) {
  const value = port === undefined || port === null || port === '' ? DEFAULT_PORT : Number(port);
  if (!Number.isInteger(value) || value < 1 || value > 65535) throw new Error('Некорректный порт');
  return value;
}

/**
 * Чистая сборка конфига ssh2: без сети и без файловой системы.
 * @param {{host?: string, port?: number|string, user?: string, authMethod?: string, keyPath?: string}} server
 * @param {{password?: string, privateKey?: Buffer, agent?: string}} [auth]
 * @returns {object} объект для new Client().connect()
 */
function buildConnectConfig(server, auth) {
  const s = validateServer(server);
  const a = auth || {};

  const config = {
    host: String(s.host),
    port: normalizePort(s.port),
    username: String(s.user),
    readyTimeout: SFTP_READY_TIMEOUT_MS,
    keepaliveInterval: SFTP_KEEPALIVE_INTERVAL_MS
  };

  if (s.authMethod === 'password') {
    if (a.password === undefined || a.password === null || a.password === '') {
      throw new Error('Нет пароля сервера');
    }
    config.password = String(a.password);
    return config;
  }

  if (s.authMethod === 'key') {
    // passphrase не принимается: парольная фраза не хранится в приложении
    // и не может пересекать IPC (AGENTS.md, PROMPT-SFTP §7.2).
    if (typeof a.agent === 'string' && a.agent.length > 0) {
      config.agent = a.agent;
    } else if (Buffer.isBuffer(a.privateKey)) {
      config.privateKey = a.privateKey;
    } else {
      throw new Error(`Ключ недоступен — загрузите в ssh-agent: ${sshAddHint(s)}`);
    }
    return config;
  }

  throw new Error('Неизвестный способ аутентификации');
}

// Путь к приватному ключу не должен выходить за границы ~/.ssh: keyPath
// приходит из данных сервера, поэтому проверяется итоговый absolute-путь.
function keyFilePath(server) {
  const keyPath = String((server && server.keyPath) || '').trim();
  if (!keyPath) throw new Error('Не выбран ключ сервера');
  const resolved = path.resolve(expandTilde(keyPath));
  const sshRoot = path.resolve(sshDir);
  if (resolved !== sshRoot && !resolved.startsWith(sshRoot + path.sep)) {
    throw new Error('Путь к ключу вне ~/.ssh');
  }
  return resolved;
}

function readPrivateKey(server) {
  const file = keyFilePath(server);
  // Чтение файла проверяется ручным smoke-тестом (PROMPT-SFTP §10.2).
  try {
    return fs.readFileSync(file);
  } catch {
    throw new Error(`Ключ недоступен — загрузите в ssh-agent: ${sshAddHint(server)}`);
  }
}

// Отказ аутентификации — единственная ошибка, после которой имеет смысл
// пробовать следующий способ авторизации (agent → ключ из файла).
function isAuthError(err) {
  const message = String((err && err.message) || '');
  return /authentication/i.test(message);
}

// Ошибки ssh2 переводятся в наши фиксированные тексты: сырой err.message
// (и любые секреты в нём) наружу не отдаётся.
function mapConnectError(err, server) {
  const message = String((err && err.message) || '');
  if (/encrypted|passphrase/i.test(message)) {
    return new Error(`Ключ защищён парольной фразой — загрузите в ssh-agent: ${sshAddHint(server)}`);
  }
  if (isAuthError(err)) {
    if (server.authMethod === 'password') return new Error('Не удалось войти: проверьте пароль сервера');
    return new Error(`Не удалось войти по ключу — загрузите его в ssh-agent: ${sshAddHint(server)}`);
  }
  if (/privatekey|parse key|parse/i.test(message)) {
    return new Error(`Не удалось прочитать ключ — проверьте файл или загрузите в ssh-agent: ${sshAddHint(server)}`);
  }
  // Отказ host key (changed/reject/таймаут решения) — отдельный безопасный текст.
  if (/host key|host denied|verification failed/i.test(message)) {
    return new Error('Host key сервера не прошёл проверку — подключение отменено');
  }
  if (/timed out|timeout/i.test(message)) return new Error('Сервер не ответил вовремя');
  return new Error('Не удалось подключиться к серверу');
}

/**
 * Упорядоченные кандидаты авторизации: connect() пробует их по одному
 * отдельным подключением, пока не сработает. Для ключа первый кандидат —
 * ssh-agent, второй — ключ из файла (PROMPT-SFTP §7.2).
 * @param {object} server данные сервера без секретов
 * @param {{password?: string, agent?: string|null, privateKey?: Buffer}} [credentials]
 * @returns {Array<object>} кандидаты для buildConnectConfig()
 */
function buildAuthCandidates(server, credentials) {
  const s = server || {};
  const creds = credentials || {};

  if (s.authMethod === 'password') {
    // Пароль приходит только из main-only API storage (#37, PROMPT-SFTP §7.2):
    // поле password в записи сервера не читается.
    const password = creds.password;
    if (password === undefined || password === null || password === '') {
      throw new Error('Нет пароля сервера');
    }
    return [{ password: String(password) }];
  }

  if (s.authMethod === 'key') {
    const candidates = [];
    if (typeof creds.agent === 'string' && creds.agent.length > 0) {
      candidates.push({ agent: creds.agent });
    }
    if (Buffer.isBuffer(creds.privateKey)) {
      candidates.push({ privateKey: creds.privateKey });
    }
    if (candidates.length === 0) {
      throw new Error(`Ключ недоступен — загрузите в ssh-agent: ${sshAddHint(s)}`);
    }
    return candidates;
  }

  throw new Error('Неизвестный способ аутентификации');
}

function resolveServerId(server) {
  if (server.id) return String(server.id);
  if (server.name) return String(server.name);
  return String(server.host || '');
}

function nextSessionId() {
  seq += 1;
  return SESSION_ID_PREFIX + Date.now().toString(36) + seq.toString(36);
}

// Секреты для конфига подготавливаются один раз: пароль — из main-only API
// хранилища (пришёл в auth от sftpAuth), agent — из аргумента или
// SSH_AUTH_SOCK, ключ — читается здесь, в main. Ошибка чтения ключа не
// фатальна, если есть агент: кандидат {agent} может дать доступ без файла.
function prepareCredentials(server, auth) {
  const provided = auth || {};
  if (server.authMethod === 'password') {
    return { password: provided.password };
  }
  if (server.authMethod !== 'key') return {};

  const agent = provided.agent !== undefined ? provided.agent : process.env.SSH_AUTH_SOCK;
  const credentials = { agent };
  try {
    credentials.privateKey = readPrivateKey(server);
  } catch (err) {
    // Без агента показываем исходную ошибку: границы пути или ssh-add.
    if (typeof agent !== 'string' || agent.length === 0) throw err;
  }
  return credentials;
}

/* c8 ignore start -- чтение/запись ~/.ssh/known_hosts: ФС-слой (PROMPT-SFTP §10.2) */
function knownHostsFilePath() {
  return path.join(sshDir, 'known_hosts');
}

// Файла нет (или нет прав) — пустой список: любой хост будет unknown,
// решение принимает пользователь. Авто-принятия неизвестного ключа нет.
function readKnownHosts() {
  try {
    return fs.readFileSync(knownHostsFilePath(), 'utf8');
  } catch {
    return '';
  }
}

/**
 * Append-only запись доверенного host key: файл не переписывается и не усекается
 * (чужие строки сохраняются verbatim), запись атомарная через temp-файл в том же
 * каталоге + rename, права существующего файла сохраняются, дубли не добавляются.
 * @param {{host: string, port: number, keyType: string, rawKey: Buffer}} entry
 * @returns {boolean} true — строка добавлена, false — уже была
 */
function appendTrustedHost(entry) {
  const line = formatKnownHostsLine(entry.host, entry.port, entry.keyType, entry.rawKey);
  const target = knownHostsFilePath();

  // ~/.ssh/known_hosts иногда симлинк (dotfiles) — заменяем целевой файл,
  // а не симлинк пользователя.
  let file = target;
  try {
    file = fs.realpathSync(target);
  } catch {
    // файла ещё нет — создаём по исходному пути
  }

  let content = '';
  let mode = 0o600;
  try {
    content = fs.readFileSync(file, 'utf8');
    mode = fs.statSync(file).mode & 0o777;
  } catch (err) {
    if (!err || err.code !== 'ENOENT') throw err;
  }
  if (content.split(/\r?\n/).includes(line)) return false;

  const prefix = content.length > 0 && !content.endsWith('\n') ? `${content}\n` : content;
  const tmp = path.join(
    path.dirname(file),
    `.known_hosts.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`
  );
  let fd = null;
  try {
    fd = fs.openSync(tmp, 'wx', mode);
    // openSync применяет umask; возвращаем точные права существующего файла
    // (или 0600 для нового), чтобы не «потерять» режим при rename.
    fs.fchmodSync(fd, mode);
    fs.writeSync(fd, `${prefix}${line}\n`);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    fs.renameSync(tmp, file);
    return true;
  } catch (err) {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // дескриптор мог уже закрыться
      }
    }
    try {
      fs.unlinkSync(tmp);
    } catch {
      // temp-файл мог не создаться
    }
    throw err;
  }
}
/* c8 ignore stop */

/**
 * Ожидание решения по неизвестному host key. Ровно один verify() на попытку:
 * SSH-2 handshake в ssh2 замирает, пока не вызван переданный verify(allowed)
 * (проверено по lib/protocol/kex.js). Чистая часть — таймеры инжектируются.
 * @param {object} options verify/onSettled/timers/timeoutMs + метаданные ключа
 * @returns {object} request с accept()/reject()/abandon()
 */
function createHostKeyRequest(options) {
  const schedule = (options.timers && options.timers.schedule) || setTimeout;
  const cancel = (options.timers && options.timers.cancel) || clearTimeout;
  let settled = false;
  let timer = null;
  const request = {
    sessionId: options.sessionId,
    host: options.host,
    port: options.port,
    fingerprint: options.fingerprint,
    keyType: options.keyType,
    rawKey: options.rawKey,
    settled: false
  };

  function settle(allowed) {
    if (settled) return false;
    settled = true;
    request.settled = true;
    if (timer !== null) {
      cancel(timer);
      timer = null;
    }
    try {
      options.verify(allowed);
    } finally {
      if (typeof options.onSettled === 'function') options.onSettled(request, allowed);
    }
    return true;
  }

  request.accept = () => settle(true);
  request.reject = () => settle(false);
  // Соединение разорвалось, решения не будет: verify вызывать незачем.
  request.abandon = () => {
    if (settled) return false;
    settled = true;
    request.settled = true;
    if (timer !== null) {
      cancel(timer);
      timer = null;
    }
    if (typeof options.onSettled === 'function') options.onSettled(request, false);
    return true;
  };
  if (options.timeoutMs > 0) {
    timer = schedule(() => settle(false), options.timeoutMs);
  }
  return request;
}

// Решение пользователя → ровно один verify(). false — запрос уже решён,
// просрочен или решение неизвестно.
function decideHostKey(request, decision, saveTrustedKey) {
  if (!request || request.settled) return false;
  if (decision === 'accept-once') return request.accept();
  if (decision === 'reject') return request.reject();
  if (decision !== 'trust') return false;
  const accepted = request.accept();
  if (accepted && typeof saveTrustedKey === 'function') saveTrustedKey(request);
  return accepted;
}

/**
 * Контроллер host key: verifier для ssh2 hostVerifier + применение решения
 * пользователя. Сеть/ФС/события инжектируются — логика проверяется юнит-тестами.
 * Событие sftp:host-key: (sessionId, { fingerprint, keyType, host, status }).
 * @param {{emit?: Function, saveTrustedHost?: Function, timers?: object}} [options]
 */
function createHostKeyDecisionController(options) {
  const opts = options || {};
  const emitEvent = typeof opts.emit === 'function' ? opts.emit : () => {};
  const saveTrustedHost = typeof opts.saveTrustedHost === 'function' ? opts.saveTrustedHost : null;
  const pending = new Map();

  function createVerifier(config) {
    const cache = config.cache instanceof Map ? config.cache : new Map();
    const timeoutMs = config.timeoutMs === undefined ? HOST_KEY_DECISION_TIMEOUT_MS : config.timeoutMs;

    // ssh2 передаёт сырой host key blob (hostHash не задаём).
    return function hostVerifier(rawKey, verify) {
      if (!Buffer.isBuffer(rawKey) || rawKey.length === 0) return false;
      const fingerprint = fingerprintSha256(rawKey);
      const keyType = keyTypeFromBlob(rawKey);
      const key = [config.host, config.port || DEFAULT_PORT, fingerprint].join(HOST_KEY_CACHE_SEPARATOR);
      // Решение, принятое на предыдущей попытке этого connect(): fallback
      // agent→privateKey не должен показывать модалку второй раз (#49).
      if (cache.has(key)) return true;

      const match = matchKnownHosts(config.knownHosts, config.host, config.port, rawKey);
      if (match.status === 'ok') return true;
      if (match.status === 'changed') {
        // Изменённый ключ — блок без «принять»: возможна MITM-атака.
        emitEvent('sftp:host-key', config.sessionId, {
          fingerprint,
          keyType,
          host: config.host,
          status: 'changed'
        });
        return false;
      }
      // Пока решение не принято, второй handshake по этой сессии не начинаем.
      if (pending.has(config.sessionId)) return false;

      const request = createHostKeyRequest({
        sessionId: config.sessionId,
        host: config.host,
        port: config.port,
        fingerprint,
        keyType,
        rawKey,
        verify,
        timeoutMs,
        timers: opts.timers,
        onSettled: (settledRequest, allowed) => {
          if (pending.get(config.sessionId) === settledRequest) pending.delete(config.sessionId);
          if (allowed) cache.set(key, true);
        }
      });
      pending.set(config.sessionId, request);
      emitEvent('sftp:host-key', config.sessionId, {
        fingerprint,
        keyType,
        host: config.host,
        status: 'unknown'
      });
      return undefined;
    };
  }

  function apply(sessionId, decision) {
    const request = pending.get(sessionId);
    if (!request) return false;
    let writeTrusted = null;
    if (decision === 'trust' && saveTrustedHost) {
      writeTrusted = (trusted) => {
        try {
          saveTrustedHost({
            host: trusted.host,
            port: trusted.port,
            keyType: trusted.keyType,
            rawKey: trusted.rawKey
          });
        } catch {
          // known_hosts недоступен для записи: соединение уже принято
          // (accept-once), пользователь получает предупреждение, сессия живёт.
          emitEvent('sftp:host-key-warning', sessionId, {
            code: 'known-hosts-write-failed',
            host: trusted.host
          });
        }
      };
    }
    const applied = decideHostKey(request, decision, writeTrusted);
    if (applied) pending.delete(sessionId);
    return applied;
  }

  function cancel(sessionId) {
    const request = pending.get(sessionId);
    if (!request) return false;
    request.abandon();
    pending.delete(sessionId);
    return true;
  }

  return { createVerifier, apply, cancel };
}

const hostKeyGate = createHostKeyDecisionController({
  emit,
  saveTrustedHost: appendTrustedHost
});

/**
 * Применяет решение пользователя по ожидающему host key. IPC-канал
 * sftp:host-key-decision регистрируется в #51.
 * @param {string} sessionId
 * @param {'accept-once'|'trust'|'reject'} decision
 * @returns {boolean} false — нет ожидающего/просроченного решения
 */
function applyHostKeyDecision(sessionId, decision) {
  return hostKeyGate.apply(String(sessionId), decision);
}

/* c8 ignore start -- сетевой слой ssh2 не покрывается unit-тестами (PROMPT-SFTP §10.2) */
// readyTimeout (20 с, решение владельца) реализован здесь, а не внутренним
// таймером ssh2: его таймер продолжает тикать, пока асинхронный hostVerifier
// ждёт решения пользователя (до 60 с), и убил бы handshake раньше. Поэтому
// внутренний таймер ssh2 отключается (buildConnectConfig по-прежнему возвращает
// readyTimeout 20 с — это контракт и решение владельца), а дедлайн ведёт
// openClient: 20 с на ответ сервера, пауза на время решения host key, затем
// снова 20 с на аутентификацию.
function openClient(config, verifyHostKey) {
  return new Promise((resolve, reject) => {
    const client = new Client();
    let settled = false;
    let deadline = null;

    const clearDeadline = () => {
      if (deadline !== null) clearTimeout(deadline);
      deadline = null;
    };

    const fail = (err) => {
      if (settled) return;
      settled = true;
      clearDeadline();
      try {
        // destroy(), а не end(): при висящем TCP-connect end() не рвёт
        // подключающийся сокет, и неудачная попытка висела бы до таймаута ОС.
        client.destroy();
      } catch {
        // сокет мог не создаться — destroy() в этом случае безопасен
      }
      reject(err);
    };

    const armDeadline = () => {
      clearDeadline();
      deadline = setTimeout(
        () => fail(new Error('Timed out while waiting for handshake')),
        SFTP_READY_TIMEOUT_MS
      );
    };

    // Внутренний таймер ssh2 не умеет паузу на время решения host key:
    // отключаем его, дедлайн ведёт armDeadline() (см. комментарий выше).
    config.readyTimeout = 0;

    // verify оборачиваем: ssh2 допускает синхронный вердикт (known_hosts/кэш)
    // и отложенный (verify вызывается после решения пользователя). undefined —
    // пауза на решение: дедлайн снят и будет взведён в колбэке verify на auth.
    // Для синхронного true/false handshake продолжается/рушится сразу — дедлайн
    // auth возвращаем здесь (при false fail() снимет его сам).
    config.hostVerifier = (key, verify) => {
      clearDeadline();
      try {
        const verdict = verifyHostKey(key, (permitted) => {
          armDeadline();
          verify(permitted);
        });
        if (verdict !== undefined) armDeadline();
        return verdict;
      } catch {
        // Любая ошибка проверки host key — fail-closed.
        return false;
      }
    };

    client.once('ready', () => {
      if (settled) return;
      settled = true;
      clearDeadline();
      resolve(client);
    });
    // Переkex (rekey) после ready тоже вызывает hostVerifier и заново взводит
    // дедлайн; снимаем его на завершении рукопожатия, иначе живая сессия
    // закрылась бы через 20 с после успешного rekey.
    client.on('handshake', () => {
      if (settled) clearDeadline();
    });
    // on, не once: после отказа клиент может эмитить второй error сокета
    // (ECONNRESET) — без слушателя это уронило бы main-процесс.
    client.on('error', fail);
    armDeadline();
    try {
      client.connect(config);
    } catch (err) {
      // ssh2 бросает синхронно ошибки разбора ключа (например, зашифрованный
      // ключ без passphrase) — их тоже нужно превратить в понятное сообщение.
      fail(err);
    }
  });
}

function openSftp(client) {
  return new Promise((resolve, reject) => {
    client.sftp((err, sftp) => (err ? reject(err) : resolve(sftp)));
  });
}

function readHome(sftp) {
  return new Promise((resolve) => {
    sftp.realpath('.', (err, home) => resolve(err ? '' : home));
  });
}

/**
 * Открывает SFTP-сессию: ssh2 Client → ready → SFTP-подсистема.
 * Host key всегда проверяется по ~/.ssh/known_hosts: ok — сразу, changed —
 * блок, unknown — пауза до решения пользователя (applyHostKeyDecision).
 * Сначала пробуется agent, при отказе авторизации — ключ из файла.
 * @param {object} server данные сервера из data.json
 * @param {{password?: string, agent?: string|null}} [auth] секреты из расшифрованного хранилища
 * @returns {Promise<{sessionId: string, home: string}>}
 */
async function connect(server, auth) {
  const s = validateServer(server);
  // Порт проверяется до чтения ключа/сети: невалидные данные не должны
  // приводить к подсказкам ssh-add вместо понятной ошибки.
  const port = normalizePort(s.port);
  // sessionId генерируется до handshake: событие sftp:host-key и канал
  // решения ссылаются на него, а модалка может появиться до ready.
  const sessionId = nextSessionId();
  const candidates = buildAuthCandidates(s, prepareCredentials(s, auth));
  const host = String(s.host);
  const knownHosts = readKnownHosts();
  // Решение host key кэшируется только внутри одного connect(): при
  // fallback agent→privateKey модалка не показывается дважды (#49).
  const hostVerifier = hostKeyGate.createVerifier({
    sessionId,
    host,
    port,
    knownHosts,
    cache: new Map()
  });

  let client = null;
  for (let i = 0; i < candidates.length; i += 1) {
    const config = buildConnectConfig(s, candidates[i]);
    try {
      client = await openClient(config, hostVerifier);
      break;
    } catch (err) {
      // Не оставляем ожидание решения висеть после неудачного handshake.
      hostKeyGate.cancel(sessionId);
      const hasNext = i < candidates.length - 1;
      // Отказ авторизации — пробуем следующий способ (agent → ключ из файла).
      // openClient уже закрыл неудачный клиент перед reject.
      if (isAuthError(err) && hasNext) continue;
      throw mapConnectError(err, s);
    }
  }
  if (!client) throw mapConnectError(null, s);

  let sftp;
  try {
    sftp = await openSftp(client);
  } catch {
    try {
      client.end();
    } catch {
      // соединение уже могло закрыться
    }
    hostKeyGate.cancel(sessionId);
    throw new Error('Не удалось открыть SFTP-подсистему');
  }

  const now = Date.now();
  const session = {
    sessionId,
    client,
    sftp,
    serverId: resolveServerId(s),
    connectedAt: now,
    lastAt: now
  };
  sessions.set(sessionId, session);
  watchClient(session);
  ensureIdleSweepTimer();

  return { sessionId, home: await readHome(sftp) };
}
/* c8 ignore stop */

function closeSession(session, reason) {
  if (!session || !sessions.delete(session.sessionId)) return false;
  stopIdleSweepTimer();
  try {
    session.sftp.end();
  } catch {
    // канал SFTP мог уже закрыться вместе с соединением
  }
  try {
    session.client.end();
  } catch {
    // соединение могло разорваться раньше
  }
  emit('sftp:session-closed', session.sessionId, reason || 'closed');
  notifySessionClosed(session.sessionId, reason || 'closed');
  return true;
}

function watchClient(session) {
  const onGone = (reason) => {
    if (sessions.has(session.sessionId)) closeSession(session, reason);
  };
  session.client.on('close', () => onGone('closed'));
  session.client.on('error', () => onGone('error'));
}

function sweepIdle(now = Date.now()) {
  let closed = 0;
  for (const session of Array.from(sessions.values())) {
    if (isSessionIdle(session, now)) {
      closeSession(session, 'idle');
      closed += 1;
    }
  }
  return closed;
}

// Таймер нужен, чтобы простаивающая сессия закрывалась без операций в UI.
// unref — чтобы таймер не держал процесс при выходе приложения.
function ensureIdleSweepTimer() {
  if (idleSweepTimer || sessions.size === 0) return;
  idleSweepTimer = setInterval(() => sweepIdle(), IDLE_SWEEP_INTERVAL_MS);
  if (typeof idleSweepTimer.unref === 'function') idleSweepTimer.unref();
}

function stopIdleSweepTimer() {
  if (idleSweepTimer && sessions.size === 0) {
    clearInterval(idleSweepTimer);
    idleSweepTimer = null;
  }
}

// Активность «продлевает» сессию: touch() вызывается трансферами и операциями,
// поэтому idle-таймаут не рвёт активную передачу.
function isSessionIdle(session, now = Date.now()) {
  if (!session) return false;
  return now - Number(session.lastAt || 0) >= SFTP_IDLE_TIMEOUT_MS;
}

function getSession(sessionId) {
  const session = sessions.get(sessionId);
  if (!session) return null;
  if (isSessionIdle(session)) {
    closeSession(session, 'idle');
    return null;
  }
  return session;
}

function touch(sessionId) {
  const session = sessions.get(sessionId);
  if (!session) return false;
  session.lastAt = Date.now();
  return true;
}

function disconnect(sessionId) {
  const session = sessions.get(sessionId);
  if (!session) return false;
  return closeSession(session, 'closed');
}

// Операции требуют живую сессию: просроченная закрывается здесь же, а наружу
// уходит один безопасный текст без sessionId и серверных путей.
function requireSession(sessionId) {
  const session = getSession(sessionId);
  if (!session) throw new Error(SESSION_GONE);
  return session;
}

// §6.2 п.4: повторный connect к тому же серверу закрывает предыдущую сессию.
function disconnectServer(serverId) {
  const id = String(serverId);
  let closed = 0;
  for (const session of Array.from(sessions.values())) {
    if (session.serverId === id && closeSession(session, 'closed')) closed += 1;
  }
  return closed;
}

// Параллельный connect к тому же серверу отклоняется детерминированно: второй
// запрос не подменяет и не закрывает сессию первого. Старая сессия этого
// сервера закрывается перед подключением (§6.2 п.4).
function connectServer(server, auth) {
  const serverId = resolveServerId(server || {});
  if (pendingConnects.has(serverId)) throw new Error('Подключение к серверу уже выполняется');
  disconnectServer(serverId);
  pendingConnects.set(serverId, true);
  return connect(server, auth).finally(() => pendingConnects.delete(serverId));
}

// IPC-делегат sftp:connect: поиск сервера и auth (пароль из main-only API
// storage) — в sftpAuth; main.js остаётся тонким (#37, PROMPT-SFTP §7.2).
function connectServerById(serverId) {
  const { server, auth } = resolveServerAuth(serverId);
  return connectServer(server, auth);
}

function killAll() {
  for (const session of Array.from(sessions.values())) closeSession(session, 'closed');
}

/* c8 ignore start -- сетевые SFTP-операции: ssh2 не юнитится (PROMPT-SFTP §10.2) */
const SFTP_STATUS = { NO_SUCH_FILE: 2, PERMISSION_DENIED: 3 };

// Сырой message ssh2 содержит серверные пути и текст сервера: наружу отдаём
// только фиксированные тексты своих ошибок.
function mapSftpError(err, fallback) {
  const code = err && typeof err.code === 'number' ? err.code : 0;
  if (code === SFTP_STATUS.PERMISSION_DENIED) return new Error('Отказано в доступе');
  if (code === SFTP_STATUS.NO_SUCH_FILE) return new Error('Файл или папка не найдены');
  return new Error(fallback);
}

function callSftp(sftp, method, args, fallback) {
  return new Promise((resolve, reject) => {
    sftp[method](...args, (err, result) => {
      if (err) reject(mapSftpError(err, fallback));
      else resolve(result);
    });
  });
}

// Часть серверов не присылает permissions в READDIR. Тогда тип записи
// досчитывается lstat-ом — только для таких записей, без N+1 на весь листинг.
async function resolveMissingTypes(sftp, dir, items, entries) {
  for (let index = 0; index < items.length; index += 1) {
    const attrs = items[index].attrs;
    if (attrs && typeof attrs.mode === 'number') continue;
    try {
      const stat = await callSftp(sftp, 'lstat', [joinRemotePath(dir, entries[index].name)], '');
      entries[index] = formatEntry(entries[index].name, stat);
    } catch {
      // lstat тоже недоступен — запись остаётся типом file по умолчанию
    }
  }
}

/**
 * Листинг каталога: dir валидируется и нормализуется, записи сортируются.
 * @param {string} sessionId
 * @param {string} dir абсолютный posix-каталог
 * @returns {Promise<{dir: string, entries: Array<object>}>}
 */
async function list(sessionId, dir) {
  const target = normalizeRemoteDir(dir);
  const session = requireSession(sessionId);
  touch(sessionId);
  const raw = await callSftp(session.sftp, 'readdir', [target], 'Не удалось прочитать папку');
  const items = raw.filter((item) => item && typeof item.filename === 'string');
  const entries = items.map((item) => formatEntry(item.filename, item.attrs));
  await resolveMissingTypes(session.sftp, target, items, entries);
  return { dir: target, entries: sortEntries(entries) };
}

async function mkdir(sessionId, dir, name) {
  const target = joinRemotePath(dir, name);
  const session = requireSession(sessionId);
  touch(sessionId);
  await callSftp(session.sftp, 'mkdir', [target], 'Не удалось создать папку');
  return { name };
}

async function rmdir(sessionId, dir, name) {
  const target = joinRemotePath(dir, name);
  const session = requireSession(sessionId);
  touch(sessionId);
  await callSftp(session.sftp, 'rmdir', [target], 'Не удалось удалить папку');
  return true;
}

async function unlink(sessionId, dir, name) {
  const target = joinRemotePath(dir, name);
  const session = requireSession(sessionId);
  touch(sessionId);
  await callSftp(session.sftp, 'unlink', [target], 'Не удалось удалить файл');
  return true;
}
/* c8 ignore stop */

module.exports = {
  setEventSink,
  buildConnectConfig,
  buildAuthCandidates,
  isAuthError,
  mapConnectError,
  createHostKeyDecisionController,
  applyHostKeyDecision,
  connect,
  connectServer,
  connectServerById,
  disconnect,
  disconnectServer,
  killAll,
  list,
  mkdir,
  rmdir,
  unlink,
  touch,
  getSession,
  onSessionClosed,
  isSessionIdle
};
