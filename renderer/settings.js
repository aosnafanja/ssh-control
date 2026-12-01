'use strict';

// После изменения мастер-пароля перечитываем данные: hasPassword серверов и
// флаг «незащищённые секреты» вычисляет main, рендер их не дублирует (#37).
async function reloadSecurityState() {
  const d = await bridge.getData();
  if (d) state.data = normalizeData(d);
  render();
}

function renderSettings() {
  $('#settings-datadir').textContent = $('#data-dir').title || $('#settings-datadir').textContent;
  $$('#theme-seg button').forEach((b) => b.classList.toggle('active', b.dataset.val === (state.data.settings.theme || 'system')));

  const pwTitle = $('#pw-title');
  const pwDesc = $('#pw-desc');
  const pwActions = $('#pw-actions');
  if (state.encrypted) {
    pwTitle.textContent = 'Пароль установлен';
    pwDesc.textContent = 'Хранилище зашифровано (AES-256-GCM). Пароли серверов хранятся только в зашифрованном виде.';
    pwActions.innerHTML = `
      <button class="btn ghost" data-action="change-password">Изменить</button>
      <button class="btn ghost" data-action="remove-password">Убрать</button>`;
  } else if (state.data.unprotectedSecrets) {
    pwTitle.textContent = 'Пароли не защищены';
    pwDesc.textContent = 'В старом хранилище остались пароли серверов без шифрования. Установите мастер-пароль: до этого сохранение данных заблокировано.';
    pwActions.innerHTML = `<button class="btn ghost" data-action="set-password">Установить пароль</button>`;
  } else {
    pwTitle.textContent = 'Пароль не установлен';
    pwDesc.textContent = 'Данные хранятся без шифрования. Пароли серверов можно сохранять только с мастер-паролем.';
    pwActions.innerHTML = `<button class="btn ghost" data-action="set-password">Установить пароль</button>`;
  }
}

function masterPasswordModal() {
  const m = openModal(`
    <h3>Установить пароль</h3>
    <p class="muted">Пароль будет шифровать всё хранилище. Без него данные восстановить невозможно.</p>
    <div class="field"><label>Новый пароль</label><input type="password" id="pw-new" placeholder="минимум 6 символов"></div>
    <div class="field"><label>Повторите пароль</label><input type="password" id="pw-new2"></div>
    <div class="modal-actions">
      <button class="btn" data-action="modal-close">Отмена</button>
      <button class="btn primary" id="pw-submit">Установить</button>
    </div>
  `);
  $('#pw-submit').addEventListener('click', async () => {
    const p1 = $('#pw-new').value, p2 = $('#pw-new2').value;
    if (p1.length < 6) return toast('Пароль слишком короткий', 'error');
    if (p1 !== p2) return toast('Пароли не совпадают', 'error');
    try {
      await bridge.setMasterPassword({ current: '', next: p1 });
      state.encrypted = true;
      await reloadSecurityState();
      closeModal();
      toast('Пароль установлен');
    } catch (err) { toast(err.message, 'error'); }
  });
}

function changePasswordModal() {
  const m = openModal(`
    <h3>Изменить пароль</h3>
    <div class="field"><label>Текущий пароль</label><input type="password" id="pc-cur"></div>
    <div class="field"><label>Новый пароль</label><input type="password" id="pc-new" placeholder="минимум 6 символов"></div>
    <div class="field"><label>Повторите новый пароль</label><input type="password" id="pc-new2"></div>
    <div class="modal-actions">
      <button class="btn" data-action="modal-close">Отмена</button>
      <button class="btn primary" id="pc-submit">Изменить</button>
    </div>
  `);
  $('#pc-submit').addEventListener('click', async () => {
    const cur = $('#pc-cur').value, p1 = $('#pc-new').value, p2 = $('#pc-new2').value;
    if (p1.length < 6) return toast('Пароль слишком короткий', 'error');
    if (p1 !== p2) return toast('Пароли не совпадают', 'error');
    try {
      await bridge.setMasterPassword({ current: cur, next: p1 });
      state.encrypted = true;
      await reloadSecurityState();
      closeModal();
      toast('Пароль изменён');
    } catch (err) { toast(err.message, 'error'); }
  });
}

function removePasswordModal() {
  // #37: снятие шифрования при сохранённых паролях серверов — только явное
  // подтверждение удаления; main откажет без confirmRemoveSecrets.
  const hasSecrets = (state.data.servers || []).some((s) => s.hasPassword);
  const secretsBlock = hasSecrets ? `
    <p class="muted">У сохранённых серверов есть пароли. Без шифрования хранить их нельзя — они будут удалены.</p>
    <label class="check"><input type="checkbox" id="pr-secrets"> Удалить сохранённые пароли серверов</label>
    <div class="form-error" id="pr-error" role="alert"></div>` : '';

  const m = openModal(`
    <h3>Убрать пароль</h3>
    <p class="muted">Хранилище будет сохранено без шифрования.</p>
    <div class="field"><label>Текущий пароль</label><input type="password" id="pr-cur"></div>
    ${secretsBlock}
    <div class="modal-actions">
      <button class="btn" data-action="modal-close">Отмена</button>
      <button class="btn danger" id="pr-submit">Убрать пароль</button>
    </div>
  `);

  $('#pr-submit').addEventListener('click', async () => {
    const errorEl = $('#pr-error');
    const confirmRemove = !hasSecrets || !!($('#pr-secrets') && $('#pr-secrets').checked);
    if (!confirmRemove) {
      if (errorEl) errorEl.textContent = 'Подтвердите удаление сохранённых паролей';
      return;
    }
    const payload = { current: $('#pr-cur').value, next: '' };
    if (hasSecrets) payload.confirmRemoveSecrets = true;
    try {
      await bridge.setMasterPassword(payload);
      state.encrypted = false;
      await reloadSecurityState();
      closeModal();
      toast(hasSecrets ? 'Пароль убран, сохранённые пароли удалены' : 'Пароль убран');
    } catch (err) { toast(err.message, 'error'); }
  });
}
