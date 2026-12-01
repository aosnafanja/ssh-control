'use strict';

// Раздел «Файлы» (SFTP, P2 #52): подключение к сохранённому серверу, листинг,
// навигация по каталогам и модалка host key. Трансферы, прогресс и очередь —
// #53: панель очереди и события живут в files-transfer.js; операции с
// каталогами (#54) — модалки «Новая папка» и удаления в files-catalog.js.

(function () {
  const bridge = window.api;

  const POSIX_ROOT = '/';
  // Имена файлов и путь — недоверенный текст: C0-управляющие символы (в т. ч.
  // переводы строк) показываем видимыми «картинками» U+2400..U+241F / U+2421,
  // а bidi-контролы и zero-width убираем: ими подделывают отображаемое имя или
  // путь (spoofing), реальному имени такие символы не нужны. Сравнение, выбор и
  // запросы в main идут по исходной строке (entry.name), не по отображению.
  const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/g;
  const INVISIBLE_CHAR_RE = /[\u061c\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g;
  // ipcRenderer.invoke оборачивает ошибку main в «Error invoking remote method
  // '…':», а вложенные вызовы могут добавить «Error: » — в интерфейсе это шум,
  // стеки и секреты через IPC не пересекают.
  const ERROR_PREFIX_RES = [/^Error invoking remote method '[^']*':\s*/, /^Error:\s*/];
  const MAX_ERROR_LENGTH = 300;
  const TYPE_ICONS = {
    dir: ICONS.folder,
    file: '<svg viewBox="0 0 24 24" class="ico"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8Z"/><path d="M14 2v6h6"/></svg>',
    symlink: '<svg viewBox="0 0 24 24" class="ico"><path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/></svg>'
  };
  const STATUS_TEXT = {
    idle: 'Не подключено',
    connecting: 'Подключение…',
    connected: 'Подключено',
    error: 'Ошибка'
  };

  const filesState = {
    sessionId: null,
    serverId: '',
    home: '',
    dir: '',
    entries: [],
    status: 'idle',
    selectedName: '',
    showHidden: false,
    lastError: ''
  };

  // Номер последнего запроса листинга: ответы перекрывшихся запросов
  // отбрасываются, чтобы старый каталог не перетёр новый.
  let listSeq = 0;
  // Ожидающее решение по host key: { sessionId, status: 'unknown'|'changed' }.
  let hostKey = null;

  /* ---------- утилиты ---------- */

  function displayName(value) {
    return String(value == null ? '' : value)
      .replace(CONTROL_CHAR_RE, (ch) => {
        const code = ch.charCodeAt(0);
        return code === 0x7f ? '\u2421' : String.fromCharCode(0x2400 + code);
      })
      .replace(INVISIBLE_CHAR_RE, '');
  }

  // Технические префиксы invoke/Error убираем до показа пользователю; длинный
  // текст ограничиваем, чтобы ошибка не разъезжалась по панели.
  function humanizeError(err) {
    let message = err && err.message ? String(err.message) : typeof err === 'string' ? err : '';
    let stripped = true;
    while (stripped) {
      stripped = false;
      for (const prefix of ERROR_PREFIX_RES) {
        const next = message.replace(prefix, '');
        if (next !== message) {
          message = next;
          stripped = true;
        }
      }
    }
    message = message.replace(/\s+/g, ' ').trim();
    if (message.length > MAX_ERROR_LENGTH) message = message.slice(0, MAX_ERROR_LENGTH - 1) + '…';
    return message || 'Не удалось выполнить операцию';
  }

  function entryType(entry) {
    if (entry.type === 'dir') return 'dir';
    if (entry.type === 'symlink') return 'symlink';
    return 'file';
  }

  function typeLabel(type) {
    if (type === 'dir') return 'Каталог';
    if (type === 'symlink') return 'Симлинк';
    return 'Файл';
  }

  function visibleEntries() {
    const entries = Array.isArray(filesState.entries) ? filesState.entries : [];
    return filesState.showHidden ? entries : entries.filter((entry) => !entry.hidden);
  }

  function entryAt(index) {
    const entry = visibleEntries()[index];
    return entry && typeof entry === 'object' ? entry : null;
  }

  function selectedEntry() {
    if (!filesState.selectedName) return null;
    return filesState.entries.find((entry) => entry.name === filesState.selectedName) || null;
  }

  function posixJoin(dir, name) {
    if (!dir || dir === POSIX_ROOT) return POSIX_ROOT + name;
    return dir.replace(/\/+$/, '') + '/' + name;
  }

  function posixDirname(dir) {
    if (!dir || dir === POSIX_ROOT) return POSIX_ROOT;
    const slash = dir.lastIndexOf('/');
    return slash <= 0 ? POSIX_ROOT : dir.slice(0, slash);
  }

  function emptyBlock(icon, title, text, alert) {
    const role = alert ? ' role="alert"' : '';
    return `<div class="empty"${role}>${icon}<h3>${esc(title)}</h3><p>${esc(text)}</p></div>`;
  }

  /* ---------- рендер ---------- */

  function renderServerSelect() {
    const select = $('#files-server');
    if (!select) return;
    const servers = state.data && Array.isArray(state.data.servers) ? state.data.servers : [];
    const busy = filesState.status === 'connected' || filesState.status === 'connecting';
    if (!servers.length) {
      if (busy && filesState.serverId) {
        select.innerHTML = `<option value="${esc(filesState.serverId)}">Сервер удалён</option>`;
        select.value = filesState.serverId;
      } else {
        select.innerHTML = '<option value="">Нет серверов</option>';
        if (!busy) filesState.serverId = '';
      }
      select.disabled = true;
      return;
    }
    const known = servers.some((server) => server.id === filesState.serverId);
    if (!known && !busy) filesState.serverId = servers[0].id;
    const options = servers.map((server) => {
      const name = server.name || server.host || 'Без имени';
      return `<option value="${esc(server.id)}">${esc(name)}</option>`;
    });
    if (!known && filesState.serverId) {
      options.push(`<option value="${esc(filesState.serverId)}">Сервер удалён</option>`);
    }
    select.innerHTML = options.join('');
    select.value = filesState.serverId;
    select.disabled = busy;
  }

  function renderConnectButton() {
    const button = $('#files-connect');
    if (!button) return;
    const status = filesState.status;
    if (status === 'connected') button.textContent = 'Отключиться';
    else if (status === 'connecting') button.textContent = 'Подключение…';
    else button.textContent = 'Подключиться';
    button.disabled = status === 'connecting' || (status !== 'connected' && !filesState.serverId);
  }

  function renderStatus() {
    const badge = $('#files-status');
    if (badge) badge.textContent = STATUS_TEXT[filesState.status] || STATUS_TEXT.idle;
  }

  function renderToolbar() {
    const pathEl = $('#files-path');
    const connected = filesState.status === 'connected';
    if (pathEl) {
      const path = filesState.dir ? displayName(filesState.dir) : '—';
      pathEl.textContent = path;
      pathEl.title = path;
    }
    $$('[data-action="files-up"], [data-action="files-home"], [data-action="files-refresh"]')
      .forEach((button) => { button.disabled = !connected; });
    const hiddenToggle = $('[data-action="files-toggle-hidden"]');
    if (hiddenToggle) {
      hiddenToggle.classList.toggle('active', filesState.showHidden);
      hiddenToggle.setAttribute('aria-pressed', filesState.showHidden ? 'true' : 'false');
    }
    // «Загрузить» — multi-upload в любой каталог соединения; «Скачать» — только
    // для выбранного обычного файла (каталоги/симлинки не передаются, §7.4).
    const uploadButton = $('[data-action="files-upload"]');
    if (uploadButton) {
      uploadButton.disabled = !connected;
      uploadButton.title = connected ? 'Загрузить файлы на сервер' : 'Сначала подключитесь к серверу';
    }
    const downloadButton = $('[data-action="files-download"]');
    const selected = selectedEntry();
    const canDownload = connected && !!selected && entryType(selected) === 'file';
    if (downloadButton) {
      downloadButton.disabled = !canDownload;
      downloadButton.title = canDownload ? 'Скачать выбранный файл' : 'Выберите файл для скачивания';
    }
    // «Новая папка» работает в текущем каталоге соединения; «Удалить» — для
    // выбранного файла или каталога. Симлинки в v1 не удаляются (§7.4), поэтому
    // кнопка для них недоступна и объясняет это title.
    const mkdirButton = $('[data-action="files-mkdir"]');
    if (mkdirButton) {
      mkdirButton.disabled = !connected;
      mkdirButton.title = connected ? 'Создать папку в текущем каталоге' : 'Сначала подключитесь к серверу';
    }
    const deleteButton = $('[data-action="files-delete"]');
    if (deleteButton) {
      const canDelete = canDownload || (connected && !!selected && entryType(selected) === 'dir');
      deleteButton.disabled = !canDelete;
      if (!connected) deleteButton.title = 'Сначала подключитесь к серверу';
      else if (!selected) deleteButton.title = 'Выберите файл или папку для удаления';
      else if (entryType(selected) === 'symlink') deleteButton.title = 'Симлинки в v1 не удаляются';
      else deleteButton.title = entryType(selected) === 'dir' ? 'Удалить пустую папку' : 'Удалить файл';
    }
  }

  function headerRowHtml() {
    return `
      <div class="files-row files-head" role="row">
        <div class="files-cell" role="columnheader">Имя</div>
        <div class="files-cell" role="columnheader">Размер</div>
        <div class="files-cell" role="columnheader">Права</div>
        <div class="files-cell" role="columnheader">Изменён</div>
      </div>`;
  }

  function entryRowHtml(entry, index) {
    const type = entryType(entry);
    const name = displayName(entry.name);
    const active = entry.name === filesState.selectedName;
    return `
      <div class="files-row${active ? ' active' : ''}" role="row" tabindex="0"
           aria-current="${active ? 'true' : 'false'}"
           aria-label="${esc(typeLabel(type) + ': ' + name)}"
           data-index="${index}" data-type="${type}">
        <div class="files-cell files-name" role="cell">
          <span class="files-type-icon" aria-hidden="true">${TYPE_ICONS[type]}</span>
          <span class="files-name-text">${esc(name)}</span>
        </div>
        <div class="files-cell files-size" role="cell">${esc(entry.sizeText || '—')}</div>
        <div class="files-cell files-mode" role="cell"><span class="mono">${esc(entry.modeText || '—')}</span></div>
        <div class="files-cell files-mtime" role="cell">${esc(entry.mtimeText || '—')}</div>
      </div>`;
  }

  function renderTable() {
    const body = $('#files-body');
    if (!body) return;
    if (filesState.status === 'idle') {
      body.innerHTML = emptyBlock(ICONS.folder, 'Выберите сервер и нажмите Подключиться',
        'Файлы на сервере появятся здесь.');
      return;
    }
    if (filesState.status === 'connecting') {
      body.innerHTML = emptyBlock(ICONS.folder, 'Подключение…', 'Проверяем host key и вход на сервер.');
      return;
    }
    if (filesState.status === 'error') {
      body.innerHTML = emptyBlock(ICONS.folder, 'Не удалось подключиться',
        filesState.lastError || 'Повторите попытку или выберите другой сервер.', true);
      return;
    }
    const entries = visibleEntries();
    if (!entries.length) {
      const hasEntries = Array.isArray(filesState.entries) && filesState.entries.length > 0;
      body.innerHTML = hasEntries
        ? emptyBlock(ICONS.folder, 'Все файлы скрыты', 'Включите «Скрытые», чтобы показать скрытые файлы.')
        : emptyBlock(ICONS.folder, 'Папка пуста', 'В этой папке пока нет файлов.');
      return;
    }
    body.innerHTML = `<div class="files-table" role="table" aria-label="Файлы на сервере">
      ${headerRowHtml()}${entries.map(entryRowHtml).join('')}
    </div>`;
  }

  function render() {
    if (!state.data) return;
    const body = $('#files-body');
    // Перерисовка таблицы пересоздаёт строки и роняет фокус на body — тогда
    // стрелки перестают работать (например, после входа в каталог). Запоминаем
    // факт фокуса в таблице ДО перерисовки: при первичной отрисовке или после
    // клика по кнопкам фокус не перехватываем.
    const tableHadFocus = !!body && body.contains(document.activeElement);
    renderServerSelect();
    renderConnectButton();
    renderStatus();
    renderToolbar();
    renderTable();
    if (tableHadFocus) focusTableRow();
  }

  function highlightSelection() {
    const entries = visibleEntries();
    $$('#files-body .files-row[data-index]').forEach((row) => {
      const entry = entries[Number(row.dataset.index)];
      const active = !!entry && entry.name === filesState.selectedName;
      row.classList.toggle('active', active);
      // aria-current валиден на строке таблицы, в отличие от aria-selected,
      // который по ARIA относится к option/gridcell-модели.
      row.setAttribute('aria-current', active ? 'true' : 'false');
    });
  }

  // Возврат фокуса после перерисовки: выбранная строка, иначе первая — чтобы
  // клавиатурная навигация продолжалась с начала нового листинга.
  function focusTableRow() {
    const entries = visibleEntries();
    if (!entries.length) return;
    const rows = $$('#files-body .files-row[data-index]');
    if (!rows.length) return;
    let index = filesState.selectedName
      ? entries.findIndex((entry) => entry.name === filesState.selectedName)
      : -1;
    if (index < 0) index = 0;
    if (rows[index]) rows[index].focus();
  }

  /* ---------- сессия и листинг ---------- */

  function resetSession() {
    listSeq += 1;
    filesState.sessionId = null;
    filesState.home = '';
    filesState.dir = '';
    filesState.entries = [];
    filesState.selectedName = '';
    filesState.status = 'idle';
    filesState.lastError = '';
    // Очередь принадлежит сессии: при её закрытии строки сбрасываются, а сами
    // трансферы отменяет main (sftpTransfer.cancelAll по sftp:session-closed).
    if (window.FilesTransfer) window.FilesTransfer.reset();
    // Незавершённые модалки каталогов относились к этой сессии — закрываем.
    if (window.FilesCatalog) window.FilesCatalog.reset();
    render();
  }

  async function openDir(dir) {
    const sessionId = filesState.sessionId;
    if (!sessionId) return;
    const seq = ++listSeq;
    const result = await bridge.sftpList(sessionId, dir);
    if (seq !== listSeq || filesState.sessionId !== sessionId) return;
    filesState.entries = result && Array.isArray(result.entries) ? result.entries : [];
    filesState.dir = result && typeof result.dir === 'string' && result.dir ? result.dir : dir;
    filesState.selectedName = '';
    filesState.status = 'connected';
    filesState.lastError = '';
    render();
  }

  async function closeSessionQuietly() {
    const sessionId = filesState.sessionId;
    if (!sessionId) return;
    listSeq += 1;
    filesState.sessionId = null;
    // Очередь принадлежит закрываемой сессии: строки не должны пережить её.
    if (window.FilesTransfer) window.FilesTransfer.reset();
    try {
      await bridge.sftpDisconnect(sessionId);
    } catch {
      // сессии уже нет — для повторного подключения это не ошибка
    }
  }

  async function connect() {
    if (filesState.status === 'connected' || filesState.status === 'connecting') return;
    const servers = state.data && Array.isArray(state.data.servers) ? state.data.servers : [];
    const server = servers.find((item) => item.id === filesState.serverId);
    if (!server) {
      toast('Выберите сервер для подключения', 'error');
      return;
    }
    // Сессия могла остаться от неудачной попытки (например, не прочитался
    // домашний каталог) — второй сессии к тому же серверу не нужно. Статус
    // ставим до await, чтобы повторный клик не запустил второй connect.
    filesState.status = 'connecting';
    filesState.lastError = '';
    render();
    await closeSessionQuietly();
    try {
      const info = await bridge.sftpConnect(server.id);
      if (!info || typeof info.sessionId !== 'string' || !info.sessionId) {
        throw new Error('Сервер не вернул идентификатор SFTP-сессии');
      }
      filesState.sessionId = info.sessionId;
      filesState.home = typeof info.home === 'string' && info.home ? info.home : POSIX_ROOT;
      await openDir(filesState.home);
    } catch (err) {
      const message = humanizeError(err);
      // Для изменённого host key причина видна в модалке-предупреждении,
      // второй тост с тем же смыслом не нужен.
      const keyChanged = !!hostKey && hostKey.status === 'changed';
      closeTimedOutHostKeyModal();
      filesState.status = 'error';
      filesState.lastError = message;
      if (!keyChanged) toast(message, 'error');
      render();
    }
  }

  async function disconnect() {
    const sessionId = filesState.sessionId;
    if (!sessionId) {
      resetSession();
      return;
    }
    try {
      await bridge.sftpDisconnect(sessionId);
    } catch (err) {
      toast(humanizeError(err), 'error');
      return;
    }
    // Сессию обычно сбрасывает событие sftp:session-closed; если оно не пришло
    // (гонка или сессия уже закрыта) — сбрасываем сами.
    if (filesState.sessionId === sessionId) {
      resetSession();
      toast('Соединение закрыто');
    }
  }

  function toggleConnect() {
    if (filesState.status === 'connected') void disconnect();
    else if (filesState.status !== 'connecting') void connect();
  }

  async function navigate(dir) {
    if (filesState.status !== 'connected' || !filesState.sessionId) return;
    try {
      await openDir(dir);
    } catch (err) {
      if (!filesState.sessionId) return;
      // Путь и прежний листинг остаются на месте (PROMPT-SFTP §8).
      toast(humanizeError(err), 'error');
      render();
    }
  }

  function goUp() {
    if (filesState.status !== 'connected' || !filesState.dir || filesState.dir === POSIX_ROOT) return;
    void navigate(posixDirname(filesState.dir));
  }

  function goHome() {
    if (filesState.status !== 'connected') return;
    void navigate(filesState.home || POSIX_ROOT);
  }

  function refreshDir() {
    if (filesState.status !== 'connected') return;
    void navigate(filesState.dir || filesState.home || POSIX_ROOT);
  }

  // После mkdir/rmdir/unlink листинг перечитывается, а выбор сбрасывается:
  // удалённой строки больше нет, и содержимое каталога могло измениться.
  async function refreshAfterCatalogChange() {
    filesState.selectedName = '';
    highlightSelection();
    renderToolbar();
    try {
      await openDir(filesState.dir || filesState.home || POSIX_ROOT);
    } catch (err) {
      if (!filesState.sessionId) return;
      toast(humanizeError(err), 'error');
    }
  }

  // Трансферы: диалоги и очередь в main; рендер передаёт только sessionId и
  // удалённый dir/name, строки очереди показывает files-transfer.js.
  function uploadFiles() {
    if (filesState.status !== 'connected' || !filesState.sessionId) return;
    if (window.FilesTransfer) void window.FilesTransfer.upload(filesState.sessionId, filesState.dir);
  }

  function downloadSelected() {
    if (filesState.status !== 'connected' || !filesState.sessionId) return;
    const entry = selectedEntry();
    if (!entry || entryType(entry) !== 'file') return;
    if (window.FilesTransfer) {
      void window.FilesTransfer.download(filesState.sessionId, filesState.dir, entry);
    }
  }

  function enterDir(name) {
    if (!filesState.dir || filesState.status !== 'connected') return;
    void navigate(posixJoin(filesState.dir, name));
  }

  function toggleHidden() {
    filesState.showHidden = !filesState.showHidden;
    if (!filesState.showHidden && filesState.selectedName) {
      const selected = filesState.entries.find((entry) => entry.name === filesState.selectedName);
      if (selected && selected.hidden) filesState.selectedName = '';
    }
    render();
  }

  function selectRow(index) {
    const rows = $$('#files-body .files-row[data-index]');
    if (!rows.length) return;
    const clamped = Math.max(0, Math.min(index, rows.length - 1));
    const entry = entryAt(clamped);
    if (!entry) return;
    filesState.selectedName = entry.name;
    highlightSelection();
    renderToolbar();
    rows[clamped].focus();
  }

  /* ---------- host key ---------- */

  function hostKeyDetailHtml(keyType, fingerprint) {
    return `
      <div class="detail-row"><span class="detail-label">Тип ключа</span><span class="detail-value">${esc(keyType || '—')}</span></div>
      <div class="detail-row"><span class="detail-label">Отпечаток SHA256</span><span class="detail-value mono">${esc(fingerprint || '—')}</span></div>`;
  }

  function showHostKeyModal(info) {
    const safeInfo = info && typeof info === 'object' ? info : {};
    const host = displayName(safeInfo.host);
    const keyType = displayName(safeInfo.keyType);
    const fingerprint = displayName(safeInfo.fingerprint);
    const detail = hostKeyDetailHtml(keyType, fingerprint);
    const changed = !!hostKey && hostKey.status === 'changed';
    const html = changed
      ? `<h3 id="files-hk-title">Host key изменился</h3>
        <p class="muted">Ключ сервера <span class="mono">${esc(host || '—')}</span> не совпадает с записью в <span class="mono">~/.ssh/known_hosts</span>.</p>
        <div class="form-error" role="alert">Возможна MITM-атака: кто-то перехватывает соединение. Подключение заблокировано.</div>
        ${detail}
        <p class="muted">Если ключ сервера меняли осознанно, удалите старую запись из <span class="mono">~/.ssh/known_hosts</span> вручную и подключитесь снова.</p>
        <div class="modal-actions">
          <button class="btn" data-action="files-hk-dismiss">Отмена</button>
        </div>`
      : `<h3 id="files-hk-title">Неизвестный host key</h3>
        <p class="muted">Сервер <span class="mono">${esc(host || '—')}</span> ещё не записан в <span class="mono">~/.ssh/known_hosts</span>. Сверьте отпечаток с сервером, прежде чем доверять.</p>
        ${detail}
        <p class="muted">Отпечаток можно проверить на сервере командой <span class="mono">ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub</span>.</p>
        <div class="modal-actions">
          <button class="btn" data-action="files-hk-reject">Отмена</button>
          <button class="btn" data-action="files-hk-accept">Принять на сессию</button>
          <button class="btn primary" data-action="files-hk-trust">Доверять и записать</button>
        </div>`;
    const modal = openModal(html);
    modal.dataset.kind = 'sftp-host-key';
    modal.setAttribute('role', 'dialog');
    modal.setAttribute('aria-modal', 'true');
    modal.setAttribute('aria-labelledby', 'files-hk-title');
    // Фокус — на безопасном действии, а не на «Доверять».
    const cancel = modal.querySelector('[data-action="files-hk-reject"], [data-action="files-hk-dismiss"]');
    if (cancel) setTimeout(() => cancel.focus(), 30);
  }

  function closeHostKeyModalIfOpen() {
    if (document.querySelector('.modal[data-kind="sftp-host-key"]')) closeModal();
  }

  function closeTimedOutHostKeyModal() {
    if (!hostKey || hostKey.status !== 'unknown') return;
    hostKey = null;
    closeHostKeyModalIfOpen();
  }

  async function sendHostKeyDecision(sessionId, decision) {
    try {
      await bridge.sftpHostKeyDecision(sessionId, decision);
    } catch (err) {
      toast(humanizeError(err), 'error');
    }
  }

  function handleHostKeyAction(action) {
    if (!hostKey) {
      closeHostKeyModalIfOpen();
      return;
    }
    const { sessionId, status } = hostKey;
    hostKey = null;
    closeHostKeyModalIfOpen();
    if (status !== 'unknown') return;
    if (action === 'files-hk-accept') void sendHostKeyDecision(sessionId, 'accept-once');
    else if (action === 'files-hk-trust') void sendHostKeyDecision(sessionId, 'trust');
    else if (action === 'files-hk-reject') void sendHostKeyDecision(sessionId, 'reject');
  }

  // Модалку могли закрыть мимо наших кнопок (Esc, клик по фону, app.js
  // closeModal) — тогда «неизвестный» host key считается отклонённым.
  function syncHostKeyOnModalClosed() {
    if (!hostKey) return;
    if (document.querySelector('.modal[data-kind="sftp-host-key"]')) return;
    const pending = hostKey;
    hostKey = null;
    if (pending.status === 'unknown') void sendHostKeyDecision(pending.sessionId, 'reject');
  }

  /* ---------- события IPC ---------- */

  function onSessionClosed(sessionId) {
    if (!filesState.sessionId || filesState.sessionId !== sessionId) return;
    resetSession();
    toast('Соединение закрыто');
  }

  function onHostKey(sessionId, info) {
    const safeInfo = info && typeof info === 'object' ? info : {};
    hostKey = {
      sessionId: String(sessionId == null ? '' : sessionId),
      status: safeInfo.status === 'changed' ? 'changed' : 'unknown'
    };
    showHostKeyModal(safeInfo);
  }

  function onHostKeyWarning(_sessionId, info) {
    const data = info && typeof info === 'object' ? info : {};
    const host = typeof data.host === 'string' && data.host ? ' для ' + displayName(data.host) : '';
    const suffix = ' — соединение продолжается';
    if (data.code === 'known-hosts-write-failed') {
      toast(`Не удалось записать host key${host} в ~/.ssh/known_hosts${suffix}`, 'error');
      return;
    }
    toast(`Не удалось записать host key в ~/.ssh/known_hosts${suffix}`, 'error');
  }

  /* ---------- DOM-события ---------- */

  function handleFilesAction(action) {
    if (action === 'files-toggle-connect') toggleConnect();
    else if (action === 'files-up') goUp();
    else if (action === 'files-home') goHome();
    else if (action === 'files-refresh') refreshDir();
    else if (action === 'files-toggle-hidden') toggleHidden();
    else if (action === 'files-upload') uploadFiles();
    else if (action === 'files-download') downloadSelected();
    else if (action === 'files-mkdir' || action === 'files-delete') {
      if (window.FilesCatalog) window.FilesCatalog.handleAction(action);
    }
  }

  function onDocumentClick(e) {
    const target = e.target && e.target.closest ? e.target.closest('[data-action]') : null;
    const action = target ? String(target.dataset.action || '') : '';
    if (action.indexOf('files-transfer-') === 0) {
      // Отмена трансфера и «Очистить завершённые» — зона files-transfer.js.
      if (window.FilesTransfer) window.FilesTransfer.handleAction(action, target);
      return;
    }
    if (action.indexOf('files-hk-') === 0) {
      handleHostKeyAction(action);
      return;
    }
    if (action.indexOf('files-') === 0) {
      handleFilesAction(action);
      return;
    }
    syncHostKeyOnModalClosed();
  }

  function onServerChange(e) {
    if (!e.target || e.target.id !== 'files-server') return;
    filesState.serverId = String(e.target.value || '');
    if (filesState.status === 'error') {
      filesState.status = 'idle';
      filesState.lastError = '';
      render();
    }
  }

  function onBodyClick(e) {
    const row = e.target.closest ? e.target.closest('.files-row[data-index]') : null;
    if (!row) return;
    const entry = entryAt(Number(row.dataset.index));
    if (!entry) return;
    filesState.selectedName = entry.name;
    highlightSelection();
    // «Скачать» активна только для выбранного обычного файла (§7.4).
    renderToolbar();
  }

  function onBodyDoubleClick(e) {
    const row = e.target.closest ? e.target.closest('.files-row[data-index]') : null;
    if (!row) return;
    const entry = entryAt(Number(row.dataset.index));
    // Симлинки в v1 только отображаются (PROMPT-SFTP §7.4).
    if (!entry || entryType(entry) !== 'dir') return;
    enterDir(entry.name);
  }

  function onKeydown(e) {
    if (e.key === 'Escape') {
      syncHostKeyOnModalClosed();
      return;
    }
    if (filesState.status !== 'connected') return;
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp' && e.key !== 'Enter') return;
    const row = e.target && e.target.closest ? e.target.closest('.files-row[data-index]') : null;
    if (!row) return;
    const rows = $$('#files-body .files-row[data-index]');
    const index = rows.indexOf(row);
    if (index < 0) return;
    e.preventDefault();
    if (e.key === 'Enter') {
      const entry = entryAt(index);
      if (entry && entryType(entry) === 'dir') enterDir(entry.name);
      return;
    }
    selectRow(e.key === 'ArrowDown' ? index + 1 : index - 1);
  }

  /* ---------- инициализация ---------- */

  function init() {
    const body = $('#files-body');
    if (!body) return;
    body.addEventListener('click', onBodyClick);
    body.addEventListener('dblclick', onBodyDoubleClick);
    document.addEventListener('click', onDocumentClick);
    document.addEventListener('change', onServerChange);
    document.addEventListener('keydown', onKeydown);
    // Панель очереди трансферов: свои подписки sftp:progress/transfer-done.
    if (window.FilesTransfer) {
      window.FilesTransfer.init({
        displayName,
        humanizeError,
        isSessionActive: (sessionId) => filesState.sessionId === sessionId,
        onUploadDone: refreshDir
      });
    }
    // Операции с каталогами (#54): модалки «Новая папка»/удаления и их запросы.
    if (window.FilesCatalog) {
      window.FilesCatalog.init({
        getSession: () => ({
          sessionId: filesState.sessionId,
          dir: filesState.dir,
          status: filesState.status
        }),
        getSelected: selectedEntry,
        displayName,
        humanizeError,
        onChanged: refreshAfterCatalogChange
      });
    }
    bridge.onSftpSessionClosed(onSessionClosed);
    bridge.onSftpHostKey(onHostKey);
    bridge.onSftpHostKeyWarning(onHostKeyWarning);
  }

  window.Files = { render };
  init();
})();
