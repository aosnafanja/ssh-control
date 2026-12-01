'use strict';

// Очередь трансферов раздела «Файлы» (#53): зеркало событий sftp:progress /
// sftp:transfer-done, панель #files-queue, кнопки «Загрузить» (multi-upload) и
// «Скачать». Реальная очередь и стримы живут в main (main/services/sftpTransfer.js),
// здесь только UI-состояние — нет сети/ФС.
//
// Прогресс в main троттлится (~150 мс), поэтому рендер события progress не
// перерисовывает очередь: обновляется только DOM-элемент строки. Список
// перерисовывается на смене статуса (done/error/canceled), а не на каждом байте.

(function () {
  const bridge = window.api;

  const FINISHED = new Set(['done', 'error', 'canceled']);
  const STATUS_TEXT = {
    pending: 'Ожидание',
    active: 'Передача…',
    done: 'Готово',
    error: 'Ошибка',
    canceled: 'Отменено'
  };
  const DIRECTION_TEXT = { upload: 'Загрузка', download: 'Скачивание' };
  const DIRECTION_ARROW = { upload: '↑', download: '↓' };
  const SIZE_UNITS = ['КБ', 'МБ', 'ГБ', 'ТБ'];
  const MAX_EARLY_EVENTS = 200;

  // Строки очереди в порядке появления (transferId выдаёт main).
  const rows = [];
  // События трансфера могут прийти раньше ответа invoke: main добавляет его в
  // очередь и запускает стрим до возврата результата. Такие события копим и
  // применяем к строке в момент её появления.
  const early = new Map();
  let pendingAdds = 0;
  let helpers = {};
  let listingRefreshTimer = null;

  function displayName(value) {
    return typeof helpers.displayName === 'function'
      ? helpers.displayName(value)
      : String(value == null ? '' : value);
  }

  function humanize(err) {
    return typeof helpers.humanizeError === 'function'
      ? helpers.humanizeError(err)
      : 'Не удалось выполнить операцию';
  }

  function toastError(message) {
    if (typeof toast === 'function') toast(message, 'error');
  }

  function formatBytes(bytes) {
    if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) return '—';
    if (bytes < 1024) return `${Math.round(bytes)} Б`;
    let value = bytes / 1024;
    let unit = 0;
    while (value >= 1024 && unit < SIZE_UNITS.length - 1) {
      value /= 1024;
      unit += 1;
    }
    return `${value.toFixed(1).replace(/\.0$/, '')} ${SIZE_UNITS[unit]}`;
  }

  function sizeText(row) {
    if (typeof row.size !== 'number') return formatBytes(row.transferred);
    if (row.size === 0) return '0 Б';
    return `${formatBytes(row.transferred)} / ${formatBytes(row.size)}`;
  }

  function percentOf(row) {
    if (typeof row.size !== 'number' || row.size < 0) return null;
    if (row.size === 0) return 100;
    return Math.max(0, Math.min(100, Math.round((row.transferred / row.size) * 100)));
  }

  function rowByTransferId(transferId) {
    return rows.find((row) => row.transferId === transferId) || null;
  }

  function internalStatus(status) {
    if (status === 'ok') return 'done';
    if (status === 'error' || status === 'canceled') return status;
    return '';
  }

  function rememberEarly(transferId, patch) {
    // Без ожидающего invoke событие относится к уже очищенной очереди (сессия
    // закрыта/очередь сброшена) — такие события просто игнорируются.
    if (pendingAdds <= 0 || early.size >= MAX_EARLY_EVENTS) return;
    early.set(transferId, Object.assign(early.get(transferId) || {}, patch));
  }

  /* ---------- данные очереди ---------- */

  function addTransfers(transfers, direction) {
    if (!Array.isArray(transfers) || transfers.length === 0) return;
    let added = 0;
    for (const transfer of transfers) {
      if (!transfer || typeof transfer.transferId !== 'string' || rowByTransferId(transfer.transferId)) continue;
      const row = {
        transferId: transfer.transferId,
        direction: direction === 'download' ? 'download' : 'upload',
        name: typeof transfer.name === 'string' ? transfer.name : '',
        size: typeof transfer.size === 'number' && Number.isFinite(transfer.size) ? transfer.size : null,
        transferred: 0,
        status: 'pending',
        error: ''
      };
      const buffered = early.get(row.transferId);
      if (buffered) {
        early.delete(row.transferId);
        if (typeof buffered.total === 'number' && buffered.total > 0) row.size = buffered.total;
        if (typeof buffered.transferred === 'number') row.transferred = buffered.transferred;
        if (buffered.status) row.status = buffered.status;
        if (buffered.error) row.error = buffered.error;
        if (row.status === 'done' && typeof row.size === 'number') row.transferred = row.size;
      }
      rows.push(row);
      added += 1;
    }
    if (added > 0) renderList();
  }

  function clearFinished() {
    for (let index = rows.length - 1; index >= 0; index -= 1) {
      if (FINISHED.has(rows[index].status)) rows.splice(index, 1);
    }
    renderList();
  }

  function reset() {
    rows.length = 0;
    early.clear();
    if (listingRefreshTimer !== null) {
      clearTimeout(listingRefreshTimer);
      listingRefreshTimer = null;
    }
    renderList();
  }

  function isSessionActive(sessionId) {
    return typeof helpers.isSessionActive !== 'function' || helpers.isSessionActive(sessionId);
  }

  // Загрузка меняет листинг сервера: после пачки завершённых upload просим
  // files.js обновить текущий каталог (один запрос на пачку, не на файл).
  function scheduleListingRefresh() {
    if (typeof helpers.onUploadDone !== 'function' || listingRefreshTimer !== null) return;
    listingRefreshTimer = setTimeout(() => {
      listingRefreshTimer = null;
      helpers.onUploadDone();
    }, 400);
  }

  /* ---------- рендер очереди ---------- */

  function findRowElement(transferId) {
    const list = $('#files-queue-list');
    if (!list) return null;
    return Array.from(list.querySelectorAll('.files-transfer'))
      .find((element) => element.dataset.transferId === transferId) || null;
  }

  function progressHtml(row, name, direction) {
    const percent = percentOf(row);
    const label = `Прогресс: ${esc(DIRECTION_TEXT[row.direction].toLowerCase())} ${esc(name)}`;
    if (percent === null) {
      return `<div class="files-progress files-progress-unknown" role="progressbar"
        aria-valuemin="0" aria-valuemax="100" aria-label="${label}"></div>`;
    }
    // Ширина — измеряемое состояние, а не оформление: остальное — токенами CSS.
    return `<div class="files-progress" role="progressbar" aria-valuemin="0" aria-valuemax="100"
      aria-valuenow="${percent}" aria-valuetext="${percent}% — ${esc(sizeText(row))}"
      aria-label="${label}"><span class="files-progress-fill" style="width:${percent}%"></span></div>`;
  }

  function rowHtml(row) {
    const name = displayName(row.name);
    const safeName = esc(name);
    const direction = DIRECTION_TEXT[row.direction];
    const status = STATUS_TEXT[row.status] || row.status;
    const finished = FINISHED.has(row.status);
    const cancel = finished
      ? ''
      : `<button class="icon-btn files-transfer-cancel" data-action="files-transfer-cancel"
           data-transfer-id="${esc(row.transferId)}" title="Отменить" aria-label="Отменить ${direction.toLowerCase()}: ${safeName}">×</button>`;
    const error = row.status === 'error' && row.error
      ? `<div class="files-transfer-error" role="alert">${esc(displayName(row.error))}</div>`
      : '';
    return `
      <div class="files-transfer" data-transfer-id="${esc(row.transferId)}" data-status="${row.status}">
        <span class="files-transfer-dir" role="img" aria-label="${direction}">${DIRECTION_ARROW[row.direction]}</span>
        <div class="files-transfer-info">
          <div class="files-transfer-name" title="${safeName}">${safeName}</div>
          ${progressHtml(row, name, direction)}
        </div>
        <span class="files-transfer-size">${esc(sizeText(row))}</span>
        <span class="files-transfer-status">${esc(status)}</span>
        ${cancel}
        ${error}
      </div>`;
  }

  function renderList() {
    const list = $('#files-queue-list');
    if (!list) return;
    if (rows.length === 0) {
      list.innerHTML = '<div class="files-queue-empty">Трансферов нет</div>';
    } else {
      list.innerHTML = rows.map(rowHtml).join('');
    }
    const clearButton = $('#files-queue-clear');
    if (clearButton) clearButton.disabled = !rows.some((row) => FINISHED.has(row.status));
  }

  // Точечное обновление прогресса: не пересоздаёт строки (фокус/кнопки на месте).
  function patchRow(row) {
    const element = findRowElement(row.transferId);
    if (!element) return;
    const percent = percentOf(row);
    const bar = element.querySelector('.files-progress');
    if (bar && percent !== null) {
      const fill = bar.querySelector('.files-progress-fill');
      if (!fill) {
        // Размер стал известен уже после появления строки — перерисовываем
        // список (редкий случай), иначе полоска осталась бы без заливки.
        renderList();
        return;
      }
      bar.setAttribute('aria-valuenow', String(percent));
      bar.setAttribute('aria-valuetext', `${percent}% — ${sizeText(row)}`);
      fill.style.width = `${percent}%`;
    }
    const size = element.querySelector('.files-transfer-size');
    if (size) size.textContent = sizeText(row);
  }

  /* ---------- события main ---------- */

  function onProgress(transferId, transferred, total) {
    const id = String(transferId == null ? '' : transferId);
    const row = rowByTransferId(id);
    if (!row) {
      rememberEarly(id, {
        transferred: typeof transferred === 'number' ? transferred : 0,
        total: typeof total === 'number' ? total : null
      });
      return;
    }
    if (FINISHED.has(row.status)) return;
    if (typeof transferred === 'number' && Number.isFinite(transferred) && transferred >= 0) {
      row.transferred = transferred;
    }
    if (typeof total === 'number' && total > 0) row.size = total;
    patchRow(row);
  }

  function applyDone(row, status, errorMessage) {
    row.status = status;
    if (status === 'done' && typeof row.size === 'number') row.transferred = row.size;
    if (status === 'error') {
      row.error = typeof errorMessage === 'string' && errorMessage
        ? errorMessage
        : 'Не удалось выполнить трансфер';
      toastError(`${DIRECTION_TEXT[row.direction]} «${displayName(row.name)}»: ${row.error}`);
    }
    if (status === 'done' && row.direction === 'upload') scheduleListingRefresh();
    renderList();
  }

  function onTransferDone(transferId, status, errorMessage) {
    const id = String(transferId == null ? '' : transferId);
    const normalized = internalStatus(status);
    if (!normalized) return;
    const row = rowByTransferId(id);
    if (!row) {
      rememberEarly(id, { status: normalized, error: errorMessage || '' });
      return;
    }
    if (FINISHED.has(row.status)) return;
    applyDone(row, normalized, errorMessage);
  }

  /* ---------- действия ---------- */

  async function upload(sessionId, dir) {
    if (!sessionId) return;
    pendingAdds += 1;
    try {
      const result = await bridge.sftpUpload(sessionId, dir);
      if (!result || result.canceled) return;
      // Пока был открыт диалог, сессию могли закрыть — очередь такой сессии уже
      // сброшена, строки для неё не добавляем.
      if (!isSessionActive(sessionId)) return;
      addTransfers(result.transfers, 'upload');
      const skipped = Array.isArray(result.skipped) ? result.skipped : [];
      if (skipped.length > 0) {
        toastError(`Пропущено файлов: ${skipped.length} — передавать можно только обычные файлы`);
      }
    } catch (err) {
      toastError(humanize(err));
    } finally {
      pendingAdds -= 1;
      if (pendingAdds === 0) early.clear();
    }
  }

  async function download(sessionId, dir, entry) {
    if (!sessionId || !entry || typeof entry.name !== 'string') return;
    pendingAdds += 1;
    try {
      const result = await bridge.sftpDownload(sessionId, dir, entry.name);
      if (!result || result.canceled || typeof result.transferId !== 'string') return;
      if (!isSessionActive(sessionId)) return;
      addTransfers(
        [{ transferId: result.transferId, name: entry.name, size: entry.size }],
        'download'
      );
    } catch (err) {
      toastError(humanize(err));
    } finally {
      pendingAdds -= 1;
      if (pendingAdds === 0) early.clear();
    }
  }

  async function cancel(transferId) {
    if (!transferId) return;
    try {
      await bridge.sftpCancel(transferId);
    } catch (err) {
      toastError(humanize(err));
    }
  }

  function handleAction(action, target) {
    const transferId = target && target.dataset ? String(target.dataset.transferId || '') : '';
    if (action === 'files-transfer-cancel') void cancel(transferId);
    else if (action === 'files-transfer-clear') clearFinished();
  }

  /* ---------- инициализация ---------- */

  function init(options) {
    helpers = options && typeof options === 'object' ? options : {};
    bridge.onSftpProgress(onProgress);
    bridge.onSftpTransferDone(onTransferDone);
    renderList();
  }

  window.FilesTransfer = { init, addTransfers, reset, upload, download, handleAction };
})();
