'use strict';

const { test } = require('node:test');
const assert = require('node:assert');

const {
  SFTP_MAX_QUEUE,
  createQueue,
  reduce,
  findItem,
  findActive,
  unfinishedCount,
  isFinished
} = require('../main/services/sftpQueue');

// Редуктор очереди трансферов (#53, PROMPT-SFTP §10.1) — чистая функция:
// тесты не трогают сеть/ФС и проверяют инварианты, на которых держится
// sftpTransfer.js: FIFO, один активный трансфер на сессию, лимит 100.

function transfer(transferId, sessionId, overrides) {
  return Object.assign(
    { transferId, sessionId, name: `${transferId}.txt`, direction: 'upload', size: 1000 },
    overrides || {}
  );
}

function addMany(state, items) {
  return reduce(state, { type: 'add-many', items });
}

function start(state, sessionId) {
  return reduce(state, { type: 'start', sessionId });
}

function progress(state, transferId, transferred) {
  return reduce(state, { type: 'progress', transferId, transferred });
}

function done(state, transferId) {
  return reduce(state, { type: 'done', transferId });
}

function error(state, transferId, message) {
  return reduce(state, { type: 'error', transferId, error: message });
}

function cancel(state, transferId) {
  return reduce(state, { type: 'cancel', transferId });
}

function activeIds(state) {
  return state.items.filter((item) => item.status === 'active').map((item) => item.transferId);
}

test('sftpQueue: пустая очередь и лимит по умолчанию', () => {
  const state = createQueue();
  assert.strictEqual(SFTP_MAX_QUEUE, 100);
  assert.deepStrictEqual(state, { items: [], max: SFTP_MAX_QUEUE });
});

test('sftpQueue.createQueue: невалидный max заменяется лимитом по умолчанию', () => {
  for (const max of [0, -5, 1.5, NaN, '10', null, undefined]) {
    assert.strictEqual(createQueue(max).max, SFTP_MAX_QUEUE);
  }
  assert.strictEqual(createQueue(3).max, 3);
});

test('sftpQueue: addMany добавляет пачку pending в порядке вызова', () => {
  let state = createQueue();
  state = addMany(state, [transfer('t1', 's1'), transfer('t2', 's1')]);
  state = addMany(state, [transfer('t3', 's2')]);
  assert.deepStrictEqual(
    state.items.map((item) => item.transferId),
    ['t1', 't2', 't3']
  );
  assert.deepStrictEqual(state.items[0], {
    transferId: 't1',
    sessionId: 's1',
    name: 't1.txt',
    direction: 'upload',
    size: 1000,
    transferred: 0,
    status: 'pending'
  });
});

test('sftpQueue: addMany не мутирует вход и предыдущее состояние', () => {
  const first = transfer('t1', 's1');
  const batch = [first, transfer('t2', 's2')];
  const before = createQueue();
  const snapshot = JSON.stringify({ batch, before });
  const state = addMany(before, batch);
  assert.notStrictEqual(state, before);
  assert.strictEqual(before.items.length, 0);
  assert.strictEqual(JSON.stringify({ batch, before }), snapshot);
});

test('sftpQueue: addMany отклоняет дубликат transferId', () => {
  let state = addMany(createQueue(), [transfer('t1', 's1')]);
  assert.throws(() => addMany(state, [transfer('t1', 's1')]), /уже в очереди/);
  assert.throws(
    () => addMany(createQueue(), [transfer('t1', 's1'), transfer('t1', 's2')]),
    /уже в очереди/
  );
  // Отказ атомарный: после броска в очереди ничего не появилось.
  assert.strictEqual(state.items.length, 1);
});

test('sftpQueue: addMany валидирует обязательные поля трансфера', () => {
  assert.throws(() => addMany(createQueue(), [{ sessionId: 's1' }]), /Некорректный трансфер/);
  assert.throws(() => addMany(createQueue(), [transfer('t1', 's1', { direction: 'move' })]), /Некорректный трансфер/);
  assert.throws(() => addMany(createQueue(), [transfer('t1', '', {})]), /Некорректный трансфер/);
  assert.throws(() => addMany(createQueue(), [transfer('t1', 's1', { size: -10 })]), /Некорректный трансфер/);
});

test('sftpQueue: лимит 100 — сто трансферов можно, сто первый отклоняется', () => {
  const batch = Array.from({ length: SFTP_MAX_QUEUE }, (_, i) => transfer(`t${i}`, 's1'));
  let state = addMany(createQueue(), batch);
  assert.strictEqual(unfinishedCount(state), SFTP_MAX_QUEUE);
  assert.throws(() => addMany(state, [transfer('overflow', 's2')]), /Очередь трансферов заполнена/);
  assert.strictEqual(state.items.length, SFTP_MAX_QUEUE);
});

test('sftpQueue: превышение лимита отклоняет всю пачку (атомарно)', () => {
  const batch = Array.from({ length: 99 }, (_, i) => transfer(`t${i}`, 's1'));
  let state = addMany(createQueue(), batch);
  assert.throws(
    () => addMany(state, [transfer('a', 's2'), transfer('b', 's2')]),
    /Очередь трансферов заполнена/
  );
  assert.strictEqual(state.items.length, 99);
  assert.strictEqual(findItem(state, 'a'), null);
});

test('sftpQueue: завершённые трансферы не занимают слот лимита', () => {
  const batch = Array.from({ length: 100 }, (_, i) => transfer(`t${i}`, 's1'));
  let state = addMany(createQueue(), batch);
  state = start(state, 's1');
  state = done(state, 't0');
  assert.strictEqual(unfinishedCount(state), 99);
  state = addMany(state, [transfer('fresh', 's1')]);
  assert.strictEqual(findItem(state, 'fresh').status, 'pending');
  assert.strictEqual(unfinishedCount(state), 100);
});

test('sftpQueue: start запускает первый pending сессии (FIFO)', () => {
  let state = addMany(createQueue(), [transfer('t1', 's1'), transfer('t2', 's1')]);
  state = start(state, 's1');
  assert.deepStrictEqual(activeIds(state), ['t1']);
  assert.strictEqual(findItem(state, 't2').status, 'pending');
});

test('sftpQueue: на сессию — только один активный трансфер', () => {
  let state = addMany(createQueue(), [transfer('t1', 's1'), transfer('t2', 's1')]);
  state = start(state, 's1');
  const again = start(state, 's1');
  assert.strictEqual(again, state);
  assert.deepStrictEqual(activeIds(state), ['t1']);
});

test('sftpQueue: после done следующего pending можно запустить', () => {
  let state = addMany(createQueue(), [transfer('t1', 's1'), transfer('t2', 's1')]);
  state = start(state, 's1');
  state = done(state, 't1');
  state = start(state, 's1');
  assert.deepStrictEqual(activeIds(state), ['t2']);
});

test('sftpQueue: параллельные сессии работают независимо', () => {
  let state = addMany(createQueue(), [
    transfer('a1', 's1'),
    transfer('b1', 's2'),
    transfer('a2', 's1')
  ]);
  state = start(state, 's1');
  state = start(state, 's2');
  assert.deepStrictEqual(activeIds(state).sort(), ['a1', 'b1']);
  state = done(state, 'a1');
  state = start(state, 's1');
  assert.deepStrictEqual(activeIds(state).sort(), ['a2', 'b1']);
});

test('sftpQueue: start без pending не меняет состояние', () => {
  const state = createQueue();
  assert.strictEqual(start(state, 's1'), state);
  const withActive = start(addMany(state, [transfer('t1', 's1')]), 's1');
  assert.strictEqual(start(withActive, 's1'), withActive);
});

test('sftpQueue: progress обновляет переданные байты активного трансфера', () => {
  let state = addMany(createQueue(), [transfer('t1', 's1', { size: 500 })]);
  state = progress(state, 't1', 200);
  // pending → active (игнорируется): progress не переводит статус в active.
  assert.strictEqual(findItem(state, 't1').transferred, 0);
  state = start(state, 's1');
  state = progress(state, 't1', 200);
  assert.strictEqual(findItem(state, 't1').transferred, 200);
});

test('sftpQueue: progress не мутирует state и игнорирует завершённые', () => {
  let state = addMany(createQueue(), [transfer('t1', 's1'), transfer('t2', 's1')]);
  state = start(state, 's1');
  const before = findItem(state, 't1');
  const progressed = progress(state, 't1', 100);
  assert.notStrictEqual(progressed, state);
  assert.strictEqual(findItem(progressed, 't1').transferred, 100);
  // Прежний элемент не изменился: редуктор не мутирует вход.
  assert.strictEqual(findItem(state, 't1'), before);
  assert.strictEqual(before.transferred, 0);
  state = done(progressed, 't1');
  const afterDone = state;
  assert.strictEqual(progress(state, 't1', 500), afterDone);
  assert.strictEqual(progress(state, 'unknown', 500), afterDone);
  assert.strictEqual(progress(state, 't2', 500), afterDone);
});

test('sftpQueue: progress клампится по размеру и не уходит в минус', () => {
  let state = start(addMany(createQueue(), [transfer('t1', 's1', { size: 300 })]), 's1');
  state = progress(state, 't1', 500);
  assert.strictEqual(findItem(state, 't1').transferred, 300);
  state = progress(state, 't1', -50);
  assert.strictEqual(findItem(state, 't1').transferred, 0);
  // размер неизвестен — прогресс не клампится
  let unknown = start(addMany(createQueue(), [transfer('u1', 's2', { size: null })]), 's2');
  unknown = progress(unknown, 'u1', 777);
  assert.strictEqual(findItem(unknown, 'u1').transferred, 777);
});

test('sftpQueue: done освобождает слот и выставляет transferred = size', () => {
  let state = start(addMany(createQueue(), [transfer('t1', 's1', { size: 1000 })]), 's1');
  state = progress(state, 't1', 640);
  state = done(state, 't1');
  const item = findItem(state, 't1');
  assert.strictEqual(item.status, 'done');
  assert.strictEqual(item.transferred, 1000);
  assert.strictEqual(unfinishedCount(state), 0);
  assert.strictEqual(findActive(state, 's1'), null);
});

test('sftpQueue: error сохраняет безопасный текст и не ломает очередь', () => {
  let state = addMany(createQueue(), [transfer('t1', 's1'), transfer('t2', 's1')]);
  state = start(state, 's1');
  state = error(state, 't1', 'Не удалось записать файл на сервер');
  assert.strictEqual(findItem(state, 't1').status, 'error');
  assert.strictEqual(findItem(state, 't1').error, 'Не удалось записать файл на сервер');
  state = start(state, 's1');
  assert.deepStrictEqual(activeIds(state), ['t2']);
  state = done(state, 't2');
  assert.strictEqual(findItem(state, 't2').status, 'done');
});

test('sftpQueue: error без текста получает понятное сообщение', () => {
  let state = start(addMany(createQueue(), [transfer('t1', 's1')]), 's1');
  state = error(state, 't1', '');
  assert.strictEqual(findItem(state, 't1').error, 'Не удалось выполнить трансфер');
});

test('sftpQueue: cancel активного освобождает слот, следующий стартует', () => {
  let state = addMany(createQueue(), [transfer('t1', 's1'), transfer('t2', 's1')]);
  state = start(state, 's1');
  state = cancel(state, 't1');
  assert.strictEqual(findItem(state, 't1').status, 'canceled');
  assert.strictEqual(unfinishedCount(state), 1);
  state = start(state, 's1');
  assert.deepStrictEqual(activeIds(state), ['t2']);
});

test('sftpQueue: cancel pending не трогает активный трансфер', () => {
  let state = addMany(createQueue(), [transfer('t1', 's1'), transfer('t2', 's1')]);
  state = start(state, 's1');
  state = cancel(state, 't2');
  assert.strictEqual(findItem(state, 't2').status, 'canceled');
  assert.strictEqual(findItem(state, 't1').status, 'active');
  assert.strictEqual(findActive(state, 's1').transferId, 't1');
});

test('sftpQueue: cancel завершённого — no-op', () => {
  let state = start(addMany(createQueue(), [transfer('t1', 's1')]), 's1');
  state = done(state, 't1');
  assert.strictEqual(cancel(state, 't1'), state);
  assert.strictEqual(cancel(state, 'missing'), state);
});

test('sftpQueue: clear удаляет только завершённые', () => {
  let state = addMany(createQueue(), [
    transfer('t1', 's1'),
    transfer('t2', 's1'),
    transfer('t3', 's2')
  ]);
  state = start(state, 's1');
  state = done(state, 't1');
  state = start(state, 's1');
  state = start(state, 's2');
  state = error(state, 't3', 'Сбой');
  state = reduce(state, { type: 'clear' });
  assert.deepStrictEqual(state.items.map((item) => item.transferId), ['t2']);
  assert.strictEqual(findItem(state, 't2').status, 'active');
});

test('sftpQueue: clear без завершённых не меняет состояние', () => {
  const state = addMany(createQueue(), [transfer('t1', 's1')]);
  assert.deepStrictEqual(reduce(state, { type: 'clear' }), state);
});

test('sftpQueue: reduce с неизвестным действием возвращает то же состояние', () => {
  const state = addMany(createQueue(), [transfer('t1', 's1')]);
  assert.strictEqual(reduce(state, { type: 'unknown' }), state);
  assert.strictEqual(reduce(state, null), state);
});

test('sftpQueue: инвариант «один активный на сессию» держится на длинной серии', () => {
  const batch = Array.from({ length: 10 }, (_, i) => transfer(`t${i}`, 's1'));
  let state = addMany(createQueue(), batch);
  for (const item of batch) {
    state = start(state, 's1');
    const active = state.items.filter((entry) => entry.sessionId === 's1' && entry.status === 'active');
    assert.strictEqual(active.length, 1);
    assert.strictEqual(active[0].transferId, item.transferId);
    if (item.transferId === 't3') state = cancel(state, item.transferId);
    else if (item.transferId === 't7') state = error(state, item.transferId, 'Сбой');
    else state = done(state, item.transferId);
    assert.strictEqual(unfinishedCount(state), batch.length - batch.indexOf(item) - 1);
  }
  assert.strictEqual(findActive(state, 's1'), null);
  assert.deepStrictEqual(
    state.items.filter((item) => isFinished(item.status)).map((item) => item.status),
    ['done', 'done', 'done', 'canceled', 'done', 'done', 'done', 'error', 'done', 'done']
  );
});
