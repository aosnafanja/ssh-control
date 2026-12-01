'use strict';

// Чистый редуктор очереди трансферов (#53, PROMPT-SFTP §9.3/§10.1): без сети,
// ФС и таймеров. Состояние очереди меняется только через reduce(), поэтому
// инварианты (FIFO, один активный на сессию, лимит 100) проверяются node:test.
//
// Статусы трансфера: pending → active → done | error | canceled. Слот лимита
// занимает незавершённый трансфер (pending/active): done/error/cancel освобождают
// место, поэтому история завершённых не блокирует новые загрузки.

const SFTP_MAX_QUEUE = 100;
const QUEUE_FULL_MESSAGE = 'Очередь трансферов заполнена — дождитесь завершения';
const INVALID_TRANSFER_MESSAGE = 'Некорректный трансфер';
const DUPLICATE_TRANSFER_MESSAGE = 'Трансфер уже в очереди';
const DEFAULT_ERROR_MESSAGE = 'Не удалось выполнить трансфер';

const TRANSFER_STATUS = Object.freeze({
  PENDING: 'pending',
  ACTIVE: 'active',
  DONE: 'done',
  ERROR: 'error',
  CANCELED: 'canceled'
});

const FINISHED_STATUSES = Object.freeze([
  TRANSFER_STATUS.DONE,
  TRANSFER_STATUS.ERROR,
  TRANSFER_STATUS.CANCELED
]);
const FINISHED = new Set(FINISHED_STATUSES);
const DIRECTIONS = new Set(['upload', 'download']);

/** @returns {{items: Array<object>, max: number}} пустая очередь */
function createQueue(max) {
  const limit = Number.isInteger(max) && max > 0 ? max : SFTP_MAX_QUEUE;
  return { items: [], max: limit };
}

function isFinished(status) {
  return FINISHED.has(status);
}

/** Число трансферов, занимающих слоты лимита (pending + active). */
function unfinishedCount(state) {
  const items = state && Array.isArray(state.items) ? state.items : [];
  return items.reduce((count, item) => (isFinished(item.status) ? count : count + 1), 0);
}

function findItem(state, transferId) {
  const items = state && Array.isArray(state.items) ? state.items : [];
  return items.find((item) => item.transferId === transferId) || null;
}

/** Активный трансфер сессии (их не может быть больше одного) или null. */
function findActive(state, sessionId) {
  const items = state && Array.isArray(state.items) ? state.items : [];
  return items.find((item) => item.sessionId === sessionId && item.status === TRANSFER_STATUS.ACTIVE) || null;
}

// Нормализация входа: поля трансфера приходят из main (не из IPC), но редуктор
// остаётся единственной точкой, где рождается элемент очереди, поэтому
// проверяет обязательные поля сам.
function normalizeItem(input) {
  const item = input && typeof input === 'object' ? input : {};
  const transferId = typeof item.transferId === 'string' ? item.transferId : '';
  const sessionId = typeof item.sessionId === 'string' ? item.sessionId : '';
  if (!transferId || !sessionId) throw new Error(INVALID_TRANSFER_MESSAGE);
  if (!DIRECTIONS.has(item.direction)) throw new Error(INVALID_TRANSFER_MESSAGE);
  let size = null;
  if (item.size !== null && item.size !== undefined) {
    if (typeof item.size !== 'number' || !Number.isFinite(item.size) || item.size < 0) {
      throw new Error(INVALID_TRANSFER_MESSAGE);
    }
    size = item.size;
  }
  return {
    transferId,
    sessionId,
    name: typeof item.name === 'string' ? item.name : '',
    direction: item.direction,
    size,
    transferred: 0,
    status: TRANSFER_STATUS.PENDING
  };
}

// Новый state и новые объекты изменённых элементов; вход не мутируется.
function replaceItem(state, transferId, update) {
  const items = state.items.map((item) =>
    (item.transferId === transferId ? Object.assign({}, item, update) : item));
  return { items, max: state.max };
}

function addMany(state, list) {
  if (!Array.isArray(list) || list.length === 0) return state;
  const batch = list.map(normalizeItem);

  const known = new Set(state.items.map((item) => item.transferId));
  for (const item of batch) {
    if (known.has(item.transferId)) throw new Error(DUPLICATE_TRANSFER_MESSAGE);
    known.add(item.transferId);
  }
  // Отказ атомарный: при превышении лимита не добавляется ни один трансфер.
  if (unfinishedCount(state) + batch.length > state.max) throw new Error(QUEUE_FULL_MESSAGE);

  return { items: state.items.concat(batch), max: state.max };
}

// FIFO и один активный на сессию: запускается только первый pending этой
// сессии и только если у неё нет активного трансфера.
function start(state, sessionId) {
  const id = typeof sessionId === 'string' ? sessionId : '';
  if (!id || findActive(state, id)) return state;
  const index = state.items.findIndex((item) =>
    item.sessionId === id && item.status === TRANSFER_STATUS.PENDING);
  if (index < 0) return state;
  const items = state.items.slice();
  items[index] = Object.assign({}, items[index], { status: TRANSFER_STATUS.ACTIVE });
  return { items, max: state.max };
}

function progress(state, transferId, transferred) {
  const item = findItem(state, transferId);
  if (!item || item.status !== TRANSFER_STATUS.ACTIVE) return state;
  const value = typeof transferred === 'number' && Number.isFinite(transferred) ? transferred : 0;
  let next = Math.max(0, Math.floor(value));
  if (typeof item.size === 'number') next = Math.min(item.size, next);
  if (next === item.transferred) return state;
  return replaceItem(state, transferId, { transferred: next });
}

function done(state, transferId) {
  const item = findItem(state, transferId);
  if (!item || item.status !== TRANSFER_STATUS.ACTIVE) return state;
  const transferred = typeof item.size === 'number' ? item.size : item.transferred;
  return replaceItem(state, transferId, { status: TRANSFER_STATUS.DONE, transferred });
}

function fail(state, transferId, message) {
  const item = findItem(state, transferId);
  if (!item || item.status !== TRANSFER_STATUS.ACTIVE) return state;
  const text = typeof message === 'string' && message.trim() ? message.trim() : DEFAULT_ERROR_MESSAGE;
  return replaceItem(state, transferId, { status: TRANSFER_STATUS.ERROR, error: text });
}

function cancel(state, transferId) {
  const item = findItem(state, transferId);
  if (!item || isFinished(item.status)) return state;
  return replaceItem(state, transferId, { status: TRANSFER_STATUS.CANCELED });
}

function clearFinished(state) {
  const items = state.items.filter((item) => !isFinished(item.status));
  if (items.length === state.items.length) return state;
  return { items, max: state.max };
}

/**
 * Единственная точка изменения очереди.
 * @param {{items: Array<object>, max: number}} state
 * @param {{type: string}} action
 * @returns {{items: Array<object>, max: number}} новое состояние (вход не мутируется)
 */
function reduce(state, action) {
  if (!state || !Array.isArray(state.items) || !action || typeof action !== 'object') return state;
  switch (action.type) {
    case 'add-many':
      return addMany(state, action.items);
    case 'start':
      return start(state, action.sessionId);
    case 'progress':
      return progress(state, action.transferId, action.transferred);
    case 'done':
      return done(state, action.transferId);
    case 'error':
      return fail(state, action.transferId, action.error);
    case 'cancel':
      return cancel(state, action.transferId);
    case 'clear':
      return clearFinished(state);
    default:
      return state;
  }
}

module.exports = {
  SFTP_MAX_QUEUE,
  QUEUE_FULL_MESSAGE,
  TRANSFER_STATUS,
  FINISHED_STATUSES,
  createQueue,
  isFinished,
  unfinishedCount,
  findItem,
  findActive,
  reduce
};
