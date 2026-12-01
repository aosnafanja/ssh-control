'use strict';

// Операции с каталогами раздела «Файлы» (#54, PROMPT-SFTP §3.1 п.6): модалка
// «Новая папка» и подтверждение удаления файла/пустой папки. Сеть, проверка
// пути и сами rmdir/unlink живут в main (#51); здесь только UI: клиентское
// зеркало validateEntryName, экранирование имён, блокировка кнопок на время
// запроса и запрос на перечитывание листинга. Симлинки в v1 не удаляются (§7.4).

(function () {
  const bridge = window.api;

  const CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/;
  // Подсказки к ошибкам main: он отдаёт фиксированные тексты без серверных
  // деталей, поэтому причину «занято/не пусто» уточняем на клиенте. Тексты
  // отказов ниже — контракт mapSftpError (main/services/sftp.js).
  const ACCESS_DENIED = 'Отказано в доступе';
  const NOT_FOUND = 'Файл или папка не найдены';
  const MKDIR_HINT = 'Проверьте, что папки с таким именем ещё нет.';
  const RMDIR_HINT = 'Удалить можно только пустую папку и при наличии прав.';

  // Состоянием раздела владеет files.js: он передаёт геттеры и колбэк
  // обновления, модуль каталогов остаётся только UI операций.
  let helpers = {};
  // Запрос mkdir/rmdir/unlink в полёте: защита от двойного клика/Enter и от
  // второго параллельного запроса, если модалку закрыли до ответа main.
  let inFlight = false;

  function sessionContext() {
    const getSession = typeof helpers.getSession === 'function' ? helpers.getSession : null;
    const session = getSession ? getSession() : null;
    return session && typeof session === 'object' ? session : {};
  }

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

  function toastMessage(message, type) {
    if (typeof toast === 'function') toast(message, type);
  }

  // Зеркало validateEntryName (main/services/sftpPath.js): ровно один сегмент
  // пути, не '.'/'..', без '/' и C0-управляющих символов. Доверенная граница —
  // main; клиент повторяет правило, чтобы не гонять заведомо неверный запрос.
  function nameError(name) {
    if (typeof name !== 'string' || name.length === 0) return 'Введите имя папки';
    if (name === '.' || name === '..') return 'Имя «' + name + '» использовать нельзя';
    if (name.includes('/')) return 'Имя не может содержать «/»';
    if (CONTROL_CHARS_RE.test(name)) return 'Имя содержит недопустимые символы';
    return '';
  }

  function withHint(message, hint) {
    return hint ? message + ' ' + hint : message;
  }

  // «Занятое имя» main отдаёт общим «Не удалось создать папку», поэтому
  // подсказку добавляем только к неоднозначным ошибкам: у явного отказа прав
  // или «не найдено» причина уже названа.
  function mkdirHint(message) {
    return message === ACCESS_DENIED || message === NOT_FOUND ? '' : MKDIR_HINT;
  }

  function showError(errorEl, message) {
    if (errorEl && errorEl.isConnected) errorEl.textContent = message;
    else if (message) toastMessage(message, 'error');
  }

  function setBusyDisabled(buttons, value) {
    for (const button of buttons) if (button) button.disabled = value;
  }

  function closeCatalogModal(modal) {
    if (modal && modal.isConnected) closeModal();
  }

  function markModal(modal, kind) {
    modal.dataset.kind = kind;
    modal.setAttribute('role', 'dialog');
    modal.setAttribute('aria-modal', 'true');
    modal.setAttribute('aria-labelledby', 'files-catalog-title');
  }

  /* ---------- создание папки ---------- */

  function openMkdir(session) {
    if (inFlight) return;
    const modal = openModal(`
      <h3 id="files-catalog-title">Новая папка</h3>
      <div class="detail-row">
        <span class="detail-label">Текущая папка</span>
        <div class="detail-value">${esc(displayName(session.dir) || '—')}</div>
      </div>
      <div class="field">
        <label for="files-mkdir-name">Имя папки</label>
        <input id="files-mkdir-name" type="text" autofocus maxlength="255" autocomplete="off"
               spellcheck="false" aria-required="true" aria-describedby="files-mkdir-error">
        <div class="hint">Одно имя без «/» — например, logs</div>
      </div>
      <div class="form-error" id="files-mkdir-error" role="alert"></div>
      <div class="modal-actions">
        <button class="btn" data-action="modal-close">Отмена</button>
        <button class="btn primary" id="files-mkdir-submit">Создать</button>
      </div>`);
    markModal(modal, 'sftp-catalog-mkdir');
    const input = modal.querySelector('#files-mkdir-name');
    const errorEl = modal.querySelector('#files-mkdir-error');
    const submit = modal.querySelector('#files-mkdir-submit');
    if (input) {
      setTimeout(() => input.focus(), 30);
      input.addEventListener('keydown', (e) => {
        if (e.key !== 'Enter') return;
        e.preventDefault();
        void submitMkdir({ session, input, errorEl, submit, modal });
      });
      input.addEventListener('input', () => {
        if (errorEl) errorEl.textContent = '';
      });
    }
    if (submit) {
      submit.addEventListener('click', () => void submitMkdir({ session, input, errorEl, submit, modal }));
    }
  }

  async function submitMkdir(payload) {
    if (inFlight) return;
    const { session, input, errorEl, submit, modal } = payload;
    const name = input ? input.value : '';
    const reason = nameError(name);
    if (reason) {
      showError(errorEl, reason);
      if (input) input.focus();
      return;
    }
    inFlight = true;
    setBusyDisabled([submit], true);
    if (errorEl) errorEl.textContent = '';
    try {
      await bridge.sftpMkdir(session.sessionId, session.dir, name);
    } catch (err) {
      const message = humanize(err);
      showError(errorEl, withHint(message, mkdirHint(message)));
      return;
    } finally {
      inFlight = false;
      setBusyDisabled([submit], false);
    }
    closeCatalogModal(modal);
    toastMessage(`Папка «${displayName(name)}» создана`);
    if (typeof helpers.onChanged === 'function') void helpers.onChanged();
  }

  /* ---------- удаление файла / пустой папки ---------- */

  function openDelete(session) {
    if (inFlight) return;
    const entry = typeof helpers.getSelected === 'function' ? helpers.getSelected() : null;
    if (!entry || typeof entry.name !== 'string' || !entry.name) return;
    const isDir = entry.type === 'dir';
    if (!isDir && entry.type === 'symlink') {
      toastMessage('Симлинки в v1 не удаляются', 'error');
      return;
    }
    const modal = openModal(`
      <h3 id="files-catalog-title">Удалить ${isDir ? 'папку' : 'файл'}?</h3>
      <div class="detail-row">
        <span class="detail-label">${isDir ? 'Папка' : 'Файл'}</span>
        <div class="detail-value">${esc(displayName(entry.name))}</div>
      </div>
      <p class="muted">Это действие необратимо: восстановить ${isDir ? 'папку' : 'файл'} с сервера нельзя.</p>
      ${isDir ? `<p class="muted">${esc(RMDIR_HINT)}</p>` : ''}
      <div class="form-error" id="files-delete-error" role="alert"></div>
      <div class="modal-actions">
        <button class="btn" data-action="modal-close" id="files-delete-cancel">Отмена</button>
        <button class="btn danger" id="files-delete-submit">Удалить</button>
      </div>`);
    markModal(modal, 'sftp-catalog-delete');
    const errorEl = modal.querySelector('#files-delete-error');
    const submit = modal.querySelector('#files-delete-submit');
    const cancel = modal.querySelector('#files-delete-cancel');
    // Безопасное действие по умолчанию: Enter не должен удалять. Фокус ставим
    // синхронно — в модалке нет полей, и openModal ничего не перехватывает.
    if (cancel) cancel.focus();
    if (submit) {
      submit.addEventListener('click', () => void submitDelete({ session, entry, errorEl, submit, modal }));
    }
  }

  async function submitDelete(payload) {
    if (inFlight) return;
    const { session, entry, errorEl, submit, modal } = payload;
    const name = displayName(entry.name);
    const isDir = entry.type === 'dir';
    inFlight = true;
    setBusyDisabled([submit], true);
    if (errorEl) errorEl.textContent = '';
    try {
      if (isDir) await bridge.sftpRmdir(session.sessionId, session.dir, entry.name);
      else await bridge.sftpUnlink(session.sessionId, session.dir, entry.name);
    } catch (err) {
      const message = humanize(err);
      showError(errorEl, withHint(message, isDir ? RMDIR_HINT : ''));
      return;
    } finally {
      inFlight = false;
      setBusyDisabled([submit], false);
    }
    closeCatalogModal(modal);
    toastMessage(isDir ? `Папка «${name}» удалена` : `Файл «${name}» удалён`);
    if (typeof helpers.onChanged === 'function') void helpers.onChanged();
  }

  /* ---------- публичный интерфейс ---------- */

  function handleAction(action) {
    const session = sessionContext();
    if (session.status !== 'connected' || !session.sessionId) return;
    if (action === 'files-mkdir') openMkdir(session);
    else if (action === 'files-delete') openDelete(session);
  }

  // Сессия закрыта/сброшена: незавершённая модалка операций теряет смысл.
  // inFlight не сбрасываем: запрос в main завершится отказом (сессии нет), и до
  // этого второй параллельный запрос не запускаем.
  function reset() {
    const modal = document.querySelector(
      '.modal[data-kind="sftp-catalog-mkdir"], .modal[data-kind="sftp-catalog-delete"]'
    );
    if (modal) closeModal();
  }

  function init(options) {
    helpers = options && typeof options === 'object' ? options : {};
  }

  window.FilesCatalog = { init, reset, handleAction };
})();
