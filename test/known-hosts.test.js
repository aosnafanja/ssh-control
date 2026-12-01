'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');

const knownHosts = require('../main/services/knownHosts');
const sftp = require('../main/services/sftp');

// Фикстуры — публичные ключи, сгенерированные локально для теста:
//   ssh-keygen -t ed25519 -N '' -C 'known-hosts-fixture' -f /tmp/kh-fixture
//   ssh-keygen -t ed25519 -N '' -C 'known-hosts-fixture-2' -f /tmp/kh-fixture-2
// base64 — поле ключа из .pub, отпечатки — вывод `ssh-keygen -lf /tmp/kh-fixture*.pub`.
// Приватные ключи в репозиторий не попадают: это публичный материал, не секрет.
const KEY_B64 = 'AAAAC3NzaC1lZDI1NTE5AAAAINaoTuzFNFKLjiiaqeCcWbPlPKCxy/frxVhS3VvYX1xH';
const KEY_FINGERPRINT = 'SHA256:4LgE2fYyk9iWEZ7AcS8VCdLhLrz6QEG8pyCPyF8okDk';
const KEY = Buffer.from(KEY_B64, 'base64');

const OTHER_KEY_B64 = 'AAAAC3NzaC1lZDI1NTE5AAAAIE14eRFmcs0y61ZmNb8belCqDih4D0k8LsuI5HejPkK9';
const OTHER_KEY_FINGERPRINT = 'SHA256:xgklT8fBKw+G3fUWouankUt3+I/lV7HU+9SkzY55eGw';
const OTHER_KEY = Buffer.from(OTHER_KEY_B64, 'base64');

const ED25519 = 'ssh-ed25519';
const PLAIN_LINE = `example.com ${ED25519} ${KEY_B64}`;

// Хэшированный known_hosts: |1|base64(salt)|base64(HMAC-SHA1(salt, hostname)).
// HMAC считается в тесте через crypto — формат OpenSSH проверяется независимо от парсера.
const HASHED_SALT = Buffer.from('00112233445566778899aabbccddeeff00112233', 'hex');

function hashedLine(host, keyB64) {
  const hmac = crypto.createHmac('sha1', HASHED_SALT).update(host).digest();
  return `|1|${HASHED_SALT.toString('base64')}|${hmac.toString('base64')} ${ED25519} ${keyB64 || KEY_B64}`;
}

// --- parseKnownHostsLine ---------------------------------------------------

test('parseKnownHostsLine: обычная строка — hosts/keyType/key/hashed=false', () => {
  const entry = knownHosts.parseKnownHostsLine(`example.com ${ED25519} ${KEY_B64}`);
  assert.deepStrictEqual(entry, {
    hosts: ['example.com'],
    keyType: ED25519,
    key: KEY_B64,
    hashed: false
  });
});

test('parseKnownHostsLine: список хостов через запятую и [host]:port', () => {
  const list = knownHosts.parseKnownHostsLine(`a.example.com,b.example.com ${ED25519} ${KEY_B64}`);
  assert.deepStrictEqual(list.hosts, ['a.example.com', 'b.example.com']);
  assert.strictEqual(list.hashed, false);

  const port = knownHosts.parseKnownHostsLine(`[example.com]:2222 ${ED25519} ${KEY_B64}`);
  assert.deepStrictEqual(port.hosts, ['[example.com]:2222']);
});

test('parseKnownHostsLine: хэшированная строка — salt и hmac в base64', () => {
  const hmac = crypto.createHmac('sha1', HASHED_SALT).update('example.com').digest();
  const entry = knownHosts.parseKnownHostsLine(hashedLine('example.com'));
  assert.strictEqual(entry.hashed, true);
  assert.strictEqual(entry.keyType, ED25519);
  assert.strictEqual(entry.key, KEY_B64);
  assert.deepStrictEqual(entry.hosts, [
    `|1|${HASHED_SALT.toString('base64')}|${hmac.toString('base64')}`
  ]);
  assert.strictEqual(entry.salt, HASHED_SALT.toString('base64'));
  assert.strictEqual(entry.hmac, hmac.toString('base64'));
});

test('parseKnownHostsLine: пустые строки, комментарии и маркеры пропускаются', () => {
  assert.strictEqual(knownHosts.parseKnownHostsLine(''), null);
  assert.strictEqual(knownHosts.parseKnownHostsLine('   \t '), null);
  assert.strictEqual(knownHosts.parseKnownHostsLine('# comment'), null);
  assert.strictEqual(knownHosts.parseKnownHostsLine('  # indented comment'), null);
  // @cert-authority/@revoked в v1 не принимаем: иначе чужой ключ можно объявить доверенным.
  assert.strictEqual(
    knownHosts.parseKnownHostsLine(`@cert-authority *.example.com ${ED25519} ${KEY_B64}`),
    null
  );
  assert.strictEqual(
    knownHosts.parseKnownHostsLine(`@revoked example.com ${ED25519} ${KEY_B64}`),
    null
  );
});

test('parseKnownHostsLine: битые строки не бросают исключений', () => {
  assert.strictEqual(knownHosts.parseKnownHostsLine(null), null);
  assert.strictEqual(knownHosts.parseKnownHostsLine(42), null);
  assert.strictEqual(knownHosts.parseKnownHostsLine('example.com'), null);
  assert.strictEqual(knownHosts.parseKnownHostsLine(`example.com ${ED25519}`), null);
  assert.strictEqual(knownHosts.parseKnownHostsLine('|1|| ssh-ed25519 ' + KEY_B64), null);
  assert.strictEqual(knownHosts.parseKnownHostsLine(`|1|%%%|%%% ${ED25519} ${KEY_B64}`), null);
  // Комментарии после ключа допустимы (OpenSSH их игнорирует).
  const entry = knownHosts.parseKnownHostsLine(`example.com ${ED25519} ${KEY_B64} user comment`);
  assert.strictEqual(entry.key, KEY_B64);
});

// --- hostMatches -----------------------------------------------------------

test('hostMatches: точный хост, список хостов и порт по умолчанию', () => {
  const plain = knownHosts.parseKnownHostsLine(`example.com,other.example.com ${ED25519} ${KEY_B64}`);
  assert.strictEqual(knownHosts.hostMatches(plain, 'example.com', 22), true);
  assert.strictEqual(knownHosts.hostMatches(plain, 'other.example.com', undefined), true);
  assert.strictEqual(knownHosts.hostMatches(plain, 'third.example.com', 22), false);
  assert.strictEqual(knownHosts.hostMatches(null, 'example.com', 22), false);
  assert.strictEqual(knownHosts.hostMatches(plain, '', 22), false);
});

test('hostMatches: порт 22 vs 2222 — [host]:port', () => {
  const defaultPort = knownHosts.parseKnownHostsLine(PLAIN_LINE);
  assert.strictEqual(knownHosts.hostMatches(defaultPort, 'example.com', 22), true);
  // Для не-22 OpenSSH ищет строку "[host]:port" — обычная запись не совпадает.
  assert.strictEqual(knownHosts.hostMatches(defaultPort, 'example.com', 2222), false);

  const customPort = knownHosts.parseKnownHostsLine(`[example.com]:2222 ${ED25519} ${KEY_B64}`);
  assert.strictEqual(knownHosts.hostMatches(customPort, 'example.com', 2222), true);
  assert.strictEqual(knownHosts.hostMatches(customPort, 'example.com', 22), false);
});

test('hostMatches: хэшированный хост (HMAC-SHA1) для 22 и не-22 порта', () => {
  const hashed = knownHosts.parseKnownHostsLine(hashedLine('example.com'));
  assert.strictEqual(knownHosts.hostMatches(hashed, 'example.com', 22), true);
  assert.strictEqual(knownHosts.hostMatches(hashed, 'other.example.com', 22), false);
  assert.strictEqual(knownHosts.hostMatches(hashed, 'example.com', 2222), false);

  const hashedPort = knownHosts.parseKnownHostsLine(hashedLine('[example.com]:2222'));
  assert.strictEqual(knownHosts.hostMatches(hashedPort, 'example.com', 2222), true);
  assert.strictEqual(knownHosts.hostMatches(hashedPort, 'example.com', 22), false);
});

test('hostMatches: битые/поддельные хэши не совпадают', () => {
  const entry = knownHosts.parseKnownHostsLine(hashedLine('example.com', OTHER_KEY_B64));
  // hmac известного хоста другой — хэш не совпадёт.
  const tampered = Object.assign({}, entry, { hmac: Buffer.alloc(20).toString('base64') });
  assert.strictEqual(knownHosts.hostMatches(tampered, 'example.com', 22), false);
  const truncated = Object.assign({}, entry, { hmac: Buffer.alloc(3).toString('base64') });
  assert.strictEqual(knownHosts.hostMatches(truncated, 'example.com', 22), false);
  // Запись с флагом hashed, но без salt/hmac, не должна падать.
  assert.strictEqual(knownHosts.hostMatches({ hashed: true }, 'example.com', 22), false);
});

test('hostMatches: шаблоны известных хостов (* и ?)', () => {
  const wildcard = knownHosts.parseKnownHostsLine(`*.example.com ${ED25519} ${KEY_B64}`);
  assert.strictEqual(knownHosts.hostMatches(wildcard, 'a.example.com', 22), true);
  assert.strictEqual(knownHosts.hostMatches(wildcard, 'a.example.net', 22), false);

  const question = knownHosts.parseKnownHostsLine(`db?.example.com ${ED25519} ${KEY_B64}`);
  assert.strictEqual(knownHosts.hostMatches(question, 'db1.example.com', 22), true);
  assert.strictEqual(knownHosts.hostMatches(question, 'db12.example.com', 22), false);
});

test('hostMatches: негация ! — исключение побеждает позитивный шаблон', () => {
  // OpenSSH match_pattern_list: !evil.example.com исключает хост, несмотря
  // на то что *.example.com ниже совпал бы. Иначе — fail-open расширение.
  const entry = knownHosts.parseKnownHostsLine(
    `!evil.example.com,*.example.com ${ED25519} ${KEY_B64}`
  );
  assert.strictEqual(knownHosts.hostMatches(entry, 'evil.example.com', 22), false);
  assert.strictEqual(knownHosts.hostMatches(entry, 'good.example.com', 22), true);
});

test('hostMatches: несколько негаций, wildcard-негация и негация без совпадения', () => {
  const multi = knownHosts.parseKnownHostsLine(
    `!a.example.com,!b.example.com,*.example.com ${ED25519} ${KEY_B64}`
  );
  assert.strictEqual(knownHosts.hostMatches(multi, 'a.example.com', 22), false);
  assert.strictEqual(knownHosts.hostMatches(multi, 'b.example.com', 22), false);
  assert.strictEqual(knownHosts.hostMatches(multi, 'c.example.com', 22), true);

  // Негативный шаблон не совпал — решает позитивный.
  const noHit = knownHosts.parseKnownHostsLine(`!evil.example.com,example.com ${ED25519} ${KEY_B64}`);
  assert.strictEqual(knownHosts.hostMatches(noHit, 'example.com', 22), true);

  // Негация может быть шаблоном.
  const wildcardNegation = knownHosts.parseKnownHostsLine(
    `!db?.example.com,db*.example.com ${ED25519} ${KEY_B64}`
  );
  assert.strictEqual(knownHosts.hostMatches(wildcardNegation, 'db1.example.com', 22), false);
  assert.strictEqual(knownHosts.hostMatches(wildcardNegation, 'db10.example.com', 22), true);
});

test('hostMatches: регистр хостов не важен (OpenSSH match_hostname)', () => {
  const entry = knownHosts.parseKnownHostsLine(`example.com ${ED25519} ${KEY_B64}`);
  assert.strictEqual(knownHosts.hostMatches(entry, 'EXAMPLE.com', 22), true);
  assert.strictEqual(knownHosts.hostMatches(entry, 'Example.COM', 22), true);

  // В файле тоже может оказаться хост в верхнем регистре (ручная правка).
  const upperEntry = knownHosts.parseKnownHostsLine(`EXAMPLE.COM ${ED25519} ${KEY_B64}`);
  assert.strictEqual(knownHosts.hostMatches(upperEntry, 'example.com', 22), true);

  // Шаблоны и `!`-шаблоны сравниваются без учёта регистра.
  const wildcard = knownHosts.parseKnownHostsLine(`*.Example.COM ${ED25519} ${KEY_B64}`);
  assert.strictEqual(knownHosts.hostMatches(wildcard, 'A.example.com', 22), true);
  const negated = knownHosts.parseKnownHostsLine(
    `!EVIL.example.com,*.example.com ${ED25519} ${KEY_B64}`
  );
  assert.strictEqual(knownHosts.hostMatches(negated, 'evil.EXAMPLE.com', 22), false);
});

test('hostMatches: хэшированный хост считается по lowercase (и с портом)', () => {
  const hashed = knownHosts.parseKnownHostsLine(hashedLine('example.com'));
  assert.strictEqual(knownHosts.hostMatches(hashed, 'EXAMPLE.com', 22), true);
  assert.strictEqual(knownHosts.hostMatches(hashed, 'Example.Com', 22), true);

  const hashedPort = knownHosts.parseKnownHostsLine(hashedLine('[example.com]:2222'));
  assert.strictEqual(knownHosts.hostMatches(hashedPort, 'EXAMPLE.com', 2222), true);
  assert.strictEqual(knownHosts.hostMatches(hashedPort, 'EXAMPLE.com', 22), false);
});

// --- matchKnownHosts -------------------------------------------------------

test('matchKnownHosts: ok — хост найден и ключ совпал', () => {
  const result = knownHosts.matchKnownHosts(PLAIN_LINE, 'example.com', 22, KEY);
  assert.strictEqual(result.status, 'ok');
  assert.ok(result.entry);
  assert.strictEqual(result.entry.key, KEY_B64);
});

test('matchKnownHosts: changed — хост известен, но ключ другой', () => {
  const text = `example.com ${ED25519} ${OTHER_KEY_B64}`;
  const result = knownHosts.matchKnownHosts(text, 'example.com', 22, KEY);
  assert.strictEqual(result.status, 'changed');
  assert.ok(result.entry);
});

test('matchKnownHosts: unknown — хоста нет или файл пуст', () => {
  assert.strictEqual(knownHosts.matchKnownHosts('', 'example.com', 22, KEY).status, 'unknown');
  assert.strictEqual(knownHosts.matchKnownHosts(null, 'example.com', 22, KEY).status, 'unknown');
  assert.strictEqual(
    knownHosts.matchKnownHosts(PLAIN_LINE, 'other.example.com', 22, KEY).status,
    'unknown'
  );
  // Порт учитывается: запись для 22 не действует для 2222.
  assert.strictEqual(knownHosts.matchKnownHosts(PLAIN_LINE, 'example.com', 2222, KEY).status, 'unknown');
});

test('matchKnownHosts: принимает строку с \n и массив строк, битые строки игнорирует', () => {
  const lines = [
    '# comment',
    'broken line',
    `@revoked evil.example.com ${ED25519} ${OTHER_KEY_B64}`,
    `example.com ${ED25519} ${KEY_B64}`
  ];
  assert.strictEqual(knownHosts.matchKnownHosts(lines, 'example.com', 22, KEY).status, 'ok');
  assert.strictEqual(knownHosts.matchKnownHosts(lines.join('\r\n'), 'example.com', 22, KEY).status, 'ok');
});

test('matchKnownHosts: несколько записей — ok, если совпал хотя бы один ключ', () => {
  const text = [
    `example.com ${ED25519} ${OTHER_KEY_B64}`,
    `example.com ${ED25519} ${KEY_B64}`
  ].join('\n');
  assert.strictEqual(knownHosts.matchKnownHosts(text, 'example.com', 22, KEY).status, 'ok');

  const changed = [`example.com ${ED25519} ${OTHER_KEY_B64}`].join('\n');
  assert.strictEqual(knownHosts.matchKnownHosts(changed, 'example.com', 22, KEY).status, 'changed');
});

test('matchKnownHosts: хэшированный хост — ok/changed/unknown', () => {
  assert.strictEqual(knownHosts.matchKnownHosts(hashedLine('example.com'), 'example.com', 22, KEY).status, 'ok');
  assert.strictEqual(
    knownHosts.matchKnownHosts(hashedLine('example.com', OTHER_KEY_B64), 'example.com', 22, KEY).status,
    'changed'
  );
  assert.strictEqual(
    knownHosts.matchKnownHosts(hashedLine('other.example.com'), 'example.com', 22, KEY).status,
    'unknown'
  );
});

test('matchKnownHosts: негация ! — исключённый хост не даёт ok', () => {
  const text = `!evil.example.com,*.example.com ${ED25519} ${KEY_B64}`;
  // Других строк нет: исключённый хост не найден (а не fail-open ok).
  assert.strictEqual(knownHosts.matchKnownHosts(text, 'evil.example.com', 22, KEY).status, 'unknown');
  assert.strictEqual(knownHosts.matchKnownHosts(text, 'good.example.com', 22, KEY).status, 'ok');
  // Исключённый хост не «изменён» другой строкой с чужим ключом.
  const textWithOther = [text, `evil.example.com ${ED25519} ${OTHER_KEY_B64}`].join('\n');
  assert.strictEqual(knownHosts.matchKnownHosts(textWithOther, 'evil.example.com', 22, KEY).status, 'changed');
});

test('matchKnownHosts: регистр хоста — запись lowercase, запрос в другом регистре', () => {
  assert.strictEqual(knownHosts.matchKnownHosts(PLAIN_LINE, 'EXAMPLE.com', 22, KEY).status, 'ok');
  assert.strictEqual(
    knownHosts.matchKnownHosts(`EXAMPLE.COM ${ED25519} ${KEY_B64}`, 'example.com', 22, KEY).status,
    'ok'
  );
  assert.strictEqual(
    knownHosts.matchKnownHosts(hashedLine('example.com'), 'Example.COM', 22, KEY).status,
    'ok'
  );
});

test('matchKnownHosts: огромный файл не падает и находит запись', () => {
  const junk = [];
  for (let i = 0; i < 10000; i += 1) junk.push(`# строка ${i}`);
  junk.push(PLAIN_LINE);
  assert.strictEqual(knownHosts.matchKnownHosts(junk.join('\n'), 'example.com', 22, KEY).status, 'ok');
});

// --- fingerprintSha256 / keyTypeFromBlob -----------------------------------

test('fingerprintSha256: формат OpenSSH SHA256:<base64 без =>', () => {
  assert.strictEqual(knownHosts.fingerprintSha256(KEY), KEY_FINGERPRINT);
  assert.strictEqual(knownHosts.fingerprintSha256(OTHER_KEY), OTHER_KEY_FINGERPRINT);
  // Без хвостовых '=' — как в OpenSSH 6.8+.
  assert.ok(!knownHosts.fingerprintSha256(KEY).endsWith('='));
  // Битый вход не бросает исключение.
  assert.strictEqual(knownHosts.fingerprintSha256('not-a-buffer'), '');
  assert.strictEqual(knownHosts.fingerprintSha256(null), '');
});

test('keyTypeFromBlob: алгоритм из первой SSH-строки blob', () => {
  assert.strictEqual(knownHosts.keyTypeFromBlob(KEY), ED25519);
  assert.strictEqual(knownHosts.keyTypeFromBlob(OTHER_KEY), ED25519);
  // Усечённый/битый blob — пустая строка, без исключений.
  assert.strictEqual(knownHosts.keyTypeFromBlob(KEY.subarray(0, 10)), '');
  assert.strictEqual(knownHosts.keyTypeFromBlob(Buffer.alloc(0)), '');
  assert.strictEqual(knownHosts.keyTypeFromBlob('ssh-ed25519'), '');
  // Длина UTF-8 строки больше остатка буфера — не читаем за границей.
  const broken = Buffer.alloc(8);
  broken.writeUInt32BE(100, 0);
  assert.strictEqual(knownHosts.keyTypeFromBlob(broken), '');
});

// --- formatKnownHostsLine --------------------------------------------------

test('formatKnownHostsLine: обычный порт и [host]:port', () => {
  assert.strictEqual(
    knownHosts.formatKnownHostsLine('example.com', 22, ED25519, KEY),
    `example.com ${ED25519} ${KEY_B64}`
  );
  assert.strictEqual(
    knownHosts.formatKnownHostsLine('example.com', 2222, ED25519, KEY),
    `[example.com]:2222 ${ED25519} ${KEY_B64}`
  );
  assert.strictEqual(
    knownHosts.formatKnownHostsLine('example.com', undefined, ED25519, KEY),
    `example.com ${ED25519} ${KEY_B64}`
  );
});

test('formatKnownHostsLine: round-trip через parse/hostMatches/matchKnownHosts', () => {
  for (const port of [22, 2222]) {
    const line = knownHosts.formatKnownHostsLine('example.com', port, ED25519, KEY);
    assert.strictEqual(line.includes('\n'), false);
    const entry = knownHosts.parseKnownHostsLine(line);
    assert.strictEqual(knownHosts.hostMatches(entry, 'example.com', port), true);
    assert.strictEqual(knownHosts.matchKnownHosts(line, 'example.com', port, KEY).status, 'ok');
    assert.strictEqual(knownHosts.matchKnownHosts(line, 'example.com', port, OTHER_KEY).status, 'changed');
  }
});

test('formatKnownHostsLine: хост пишется в нижнем регистре (OpenSSH format_host_entry)', () => {
  assert.strictEqual(
    knownHosts.formatKnownHostsLine('Example.COM', 22, ED25519, KEY),
    `example.com ${ED25519} ${KEY_B64}`
  );
  assert.strictEqual(
    knownHosts.formatKnownHostsLine('Example.COM', 2222, ED25519, KEY),
    `[example.com]:2222 ${ED25519} ${KEY_B64}`
  );
  // Round-trip с записью в нижнем и запросом в любом регистре.
  const line = knownHosts.formatKnownHostsLine('Example.COM', 2222, ED25519, KEY);
  assert.strictEqual(knownHosts.matchKnownHosts(line, 'EXAMPLE.com', 2222, KEY).status, 'ok');
});

test('formatKnownHostsLine: небезопасные host/keyType отклоняются', () => {
  // Перевод строки в host позволил бы дописать произвольную строку в known_hosts.
  assert.throws(
    () => knownHosts.formatKnownHostsLine('evil.example.com\n@cert-authority *', 22, ED25519, KEY),
    /Недопустимый адрес сервера/
  );
  assert.throws(
    () => knownHosts.formatKnownHostsLine('evil example.com', 22, ED25519, KEY),
    /Недопустимый адрес сервера/
  );
  assert.throws(
    () => knownHosts.formatKnownHostsLine('', 22, ED25519, KEY),
    /Недопустимый адрес сервера/
  );
  assert.throws(
    () => knownHosts.formatKnownHostsLine('example.com', 22, 'ssh-ed25519\n@revoked *', KEY),
    /Недопустимый тип ключа/
  );
  assert.throws(() => knownHosts.formatKnownHostsLine('example.com', 22, ED25519, null), /Недопустимый ключ/);
  // Порт из данных сервера тоже не должен попасть в файл произвольной строкой.
  assert.throws(() => knownHosts.formatKnownHostsLine('example.com', 0, ED25519, KEY), /Недопустимый порт/);
  assert.throws(() => knownHosts.formatKnownHostsLine('example.com', 'abc', ED25519, KEY), /Недопустимый порт/);
  assert.throws(() => knownHosts.formatKnownHostsLine('example.com', 70000, ED25519, KEY), /Недопустимый порт/);
});

// --- Решение host key (чистая логика, без сети) ---------------------------

// Контроллер решения: emit/saveTrustedHost/таймеры инжектируются, поэтому
// логика accept-once/trust/reject/таймаут проверяется без ssh2 и без ФС.
function createGate(options) {
  const opts = options || {};
  const events = [];
  const saves = [];
  const scheduled = [];
  const controller = sftp.createHostKeyDecisionController({
    emit: (channel, sessionId, payload) => events.push({ channel, sessionId, payload }),
    saveTrustedHost: (entry) => {
      if (opts.saveThrows) throw new Error('EACCES');
      saves.push(entry);
    },
    timers: {
      schedule: (fn) => {
        scheduled.push(fn);
        return scheduled.length;
      },
      cancel: () => {}
    }
  });
  const cache = opts.cache || new Map();
  const verifier = controller.createVerifier({
    sessionId: opts.sessionId || 'sftp_test',
    host: opts.host || 'example.com',
    port: opts.port || 22,
    knownHosts: opts.knownHosts === undefined ? '' : opts.knownHosts,
    cache
  });
  const calls = [];
  const verify = (allowed) => calls.push(allowed);
  return { controller, verifier, cache, calls, verify, events, saves, scheduled };
}

test('host key decision: ok — verifier возвращает true, событий и записи нет', () => {
  const gate = createGate({ knownHosts: PLAIN_LINE });
  assert.strictEqual(gate.verifier(KEY, gate.verify), true);
  assert.deepStrictEqual(gate.calls, []);
  assert.deepStrictEqual(gate.events, []);
});

test('host key decision: changed — false и событие без опции «принять»', () => {
  const gate = createGate({ knownHosts: `example.com ${ED25519} ${OTHER_KEY_B64}` });
  assert.strictEqual(gate.verifier(KEY, gate.verify), false);
  assert.deepStrictEqual(gate.calls, []);
  assert.strictEqual(gate.events.length, 1);
  assert.deepStrictEqual(gate.events[0], {
    channel: 'sftp:host-key',
    sessionId: 'sftp_test',
    payload: {
      fingerprint: KEY_FINGERPRINT,
      keyType: ED25519,
      host: 'example.com',
      status: 'changed'
    }
  });
  // «Принять» для изменённого ключа нельзя: решения не ожидается.
  assert.strictEqual(gate.controller.apply('sftp_test', 'accept-once'), false);
  assert.deepStrictEqual(gate.calls, []);
});

test('host key decision: unknown — пауза, событие, решение accept-once', () => {
  const gate = createGate();
  assert.strictEqual(gate.verifier(KEY, gate.verify), undefined);
  assert.deepStrictEqual(gate.calls, []);
  assert.strictEqual(gate.events.length, 1);
  assert.deepStrictEqual(gate.events[0], {
    channel: 'sftp:host-key',
    sessionId: 'sftp_test',
    payload: {
      fingerprint: KEY_FINGERPRINT,
      keyType: ED25519,
      host: 'example.com',
      status: 'unknown'
    }
  });
  assert.strictEqual(gate.controller.apply('sftp_test', 'accept-once'), true);
  assert.deepStrictEqual(gate.calls, [true]);
  // Без записи в known_hosts: trust не выбирали.
  assert.deepStrictEqual(gate.saves, []);
  // Повторное решение игнорируется, verify не вызывается дважды.
  assert.strictEqual(gate.controller.apply('sftp_test', 'accept-once'), false);
  assert.deepStrictEqual(gate.calls, [true]);
});

test('host key decision: кэш решения на время connect — повторный handshake без модалки', () => {
  const gate = createGate();
  gate.verifier(KEY, gate.verify);
  gate.controller.apply('sftp_test', 'accept-once');

  // Fallback agent→privateKey: тот же host+port+fingerprint, новый verify().
  const retryCalls = [];
  const retryVerify = (allowed) => retryCalls.push(allowed);
  assert.strictEqual(gate.verifier(KEY, retryVerify), true);
  assert.deepStrictEqual(retryCalls, []);
  assert.strictEqual(gate.events.length, 1);
});

test('host key decision: кэш не переживает connect (новый Map = новая модалка)', () => {
  const first = createGate();
  first.verifier(KEY, first.verify);
  first.controller.apply('sftp_test', 'accept-once');

  const second = createGate();
  assert.strictEqual(second.verifier(KEY, second.verify), undefined);
  assert.strictEqual(second.events.length, 1);
});

test('host key decision: trust — verify(true) + запись в known_hosts', () => {
  const gate = createGate();
  gate.verifier(KEY, gate.verify);
  assert.strictEqual(gate.controller.apply('sftp_test', 'trust'), true);
  assert.deepStrictEqual(gate.calls, [true]);
  assert.strictEqual(gate.saves.length, 1);
  assert.strictEqual(gate.saves[0].host, 'example.com');
  assert.strictEqual(gate.saves[0].port, 22);
  assert.strictEqual(gate.saves[0].keyType, ED25519);
  assert.ok(Buffer.isBuffer(gate.saves[0].rawKey));
  assert.ok(gate.saves[0].rawKey.equals(KEY));
});

test('host key decision: ошибка записи known_hosts не рвёт соединение (accept-once)', () => {
  const gate = createGate({ saveThrows: true });
  gate.verifier(KEY, gate.verify);
  assert.strictEqual(gate.controller.apply('sftp_test', 'trust'), true);
  assert.deepStrictEqual(gate.calls, [true]);
  const warning = gate.events.find((e) => e.channel === 'sftp:host-key-warning');
  assert.ok(warning, 'ожидалось событие-предупреждение о записи');
  assert.strictEqual(warning.payload.code, 'known-hosts-write-failed');
  assert.strictEqual(warning.sessionId, 'sftp_test');
});

test('host key decision: reject — verify(false), без записи', () => {
  const gate = createGate();
  gate.verifier(KEY, gate.verify);
  assert.strictEqual(gate.controller.apply('sftp_test', 'reject'), true);
  assert.deepStrictEqual(gate.calls, [false]);
  assert.deepStrictEqual(gate.saves, []);
});

test('host key decision: таймаут 60 с — verify(false), позднее решение игнорируется', () => {
  const gate = createGate();
  gate.verifier(KEY, gate.verify);
  assert.strictEqual(gate.scheduled.length, 1, 'ожидался таймер ожидания решения');
  gate.scheduled[0]();
  assert.deepStrictEqual(gate.calls, [false]);
  assert.strictEqual(gate.controller.apply('sftp_test', 'accept-once'), false);
  assert.deepStrictEqual(gate.calls, [false]);
});

test('host key decision: cancel — соединение разорвалось, verify не вызывается', () => {
  const gate = createGate();
  gate.verifier(KEY, gate.verify);
  assert.strictEqual(gate.controller.cancel('sftp_test'), true);
  assert.strictEqual(gate.controller.cancel('sftp_test'), false);
  assert.deepStrictEqual(gate.calls, []);
  assert.strictEqual(gate.controller.apply('sftp_test', 'accept-once'), false);
});

test('host key decision: неизвестное решение и неизвестный sessionId', () => {
  const gate = createGate();
  gate.verifier(KEY, gate.verify);
  assert.strictEqual(gate.controller.apply('sftp_test', 'maybe'), false);
  assert.deepStrictEqual(gate.calls, []);
  // Ожидание не потеряно: корректное решение после некорректного работает.
  assert.strictEqual(gate.controller.apply('sftp_test', 'reject'), true);
  assert.deepStrictEqual(gate.calls, [false]);

  assert.strictEqual(gate.controller.apply('sftp_missing', 'accept-once'), false);
});

test('host key decision: не-Buffer ключ и повторная попытка при ожидании', () => {
  const gate = createGate();
  // ssh2 всегда передаёт Buffer; строка/пустой Buffer — отказ без события.
  assert.strictEqual(gate.verifier('ssh-ed25519 AAAA', gate.verify), false);
  assert.strictEqual(gate.verifier(Buffer.alloc(0), gate.verify), false);
  assert.deepStrictEqual(gate.events, []);

  // Пока решение не принято, второй handshake по тому же sessionId отклоняется.
  assert.strictEqual(gate.verifier(KEY, gate.verify), undefined);
  const secondCalls = [];
  assert.strictEqual(gate.verifier(KEY, (allowed) => secondCalls.push(allowed)), false);
  assert.strictEqual(gate.events.length, 1);
  gate.controller.apply('sftp_test', 'accept-once');
  assert.deepStrictEqual(gate.calls, [true]);
  assert.deepStrictEqual(secondCalls, []);
});

test('host key decision: контроллер без опций не падает', () => {
  const controller = sftp.createHostKeyDecisionController();
  const verifier = controller.createVerifier({ sessionId: 'sftp_bare', host: 'h', port: 22, knownHosts: '' });
  assert.strictEqual(verifier(KEY, () => {}), undefined);
  assert.strictEqual(controller.apply('sftp_bare', 'trust'), true);
  assert.strictEqual(controller.apply('sftp_bare', 'accept-once'), false);
});
