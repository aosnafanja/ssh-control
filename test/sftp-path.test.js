'use strict';

const { test } = require('node:test');
const assert = require('node:assert');

const sftpPath = require('../main/services/sftpPath');

// ---------- joinRemotePath ----------

test('joinRemotePath: корень и обычный каталог', () => {
  assert.strictEqual(sftpPath.joinRemotePath('/', 'file.txt'), '/file.txt');
  assert.strictEqual(sftpPath.joinRemotePath('/home/user', 'file.txt'), '/home/user/file.txt');
});

test('joinRemotePath: хвостовой слэш каталога нормализуется', () => {
  assert.strictEqual(sftpPath.joinRemotePath('/home/user/', 'file.txt'), '/home/user/file.txt');
  assert.strictEqual(sftpPath.joinRemotePath('/', '.env'), '/.env');
});

test('joinRemotePath: двойные слэши, точки и относительный dir отклоняются', () => {
  assert.throws(() => sftpPath.joinRemotePath('relative', 'file.txt'), /Недопустимый путь/);
  assert.throws(() => sftpPath.joinRemotePath('', 'file.txt'), /Недопустимый путь/);
  assert.throws(() => sftpPath.joinRemotePath(null, 'file.txt'), /Недопустимый путь/);
  assert.throws(() => sftpPath.joinRemotePath('//', 'file.txt'), /Недопустимый путь/);
  assert.throws(() => sftpPath.joinRemotePath('/home//user', 'file.txt'), /Недопустимый путь/);
});

test('joinRemotePath: traversal в dir отклоняется', () => {
  assert.throws(() => sftpPath.joinRemotePath('/home/../etc', 'passwd'), /Недопустимый путь/);
  assert.throws(() => sftpPath.joinRemotePath('/..', 'passwd'), /Недопустимый путь/);
  assert.throws(() => sftpPath.joinRemotePath('/home/user/..', 'passwd'), /Недопустимый путь/);
});

test('joinRemotePath: NUL и управляющие символы в dir отклоняются', () => {
  assert.throws(() => sftpPath.joinRemotePath('/home/\u0000', 'file'), /Недопустимый путь/);
  assert.throws(() => sftpPath.joinRemotePath('/home/\u0001', 'file'), /Недопустимый путь/);
  assert.throws(() => sftpPath.joinRemotePath('/home/\u007f', 'file'), /Недопустимый путь/);
});

test('joinRemotePath: недопустимое имя отклоняется', () => {
  const dir = '/home/user';
  assert.throws(() => sftpPath.joinRemotePath(dir, ''), /Недопустимое имя/);
  assert.throws(() => sftpPath.joinRemotePath(dir, '.'), /Недопустимое имя/);
  assert.throws(() => sftpPath.joinRemotePath(dir, '..'), /Недопустимое имя/);
  assert.throws(() => sftpPath.joinRemotePath(dir, 'a/b'), /Недопустимое имя/);
  assert.throws(() => sftpPath.joinRemotePath(dir, '/etc/passwd'), /Недопустимое имя/);
  assert.throws(() => sftpPath.joinRemotePath(dir, 'a\u0000b'), /Недопустимое имя/);
  assert.throws(() => sftpPath.joinRemotePath(dir, null), /Недопустимое имя/);
});

test('joinRemotePath: имя одним сегментом с пробелами и юникодом допустимо', () => {
  assert.strictEqual(
    sftpPath.joinRemotePath('/home/user', 'отчёт 2026.pdf'),
    '/home/user/отчёт 2026.pdf'
  );
  assert.strictEqual(sftpPath.joinRemotePath('/home/user', '..hidden'), '/home/user/..hidden');
});

// ---------- validateEntryName ----------

test('validateEntryName: допустимые имена', () => {
  for (const name of ['file.txt', '.env', '..hidden', '...', 'a-b_c', 'имя файла', 'a b']) {
    assert.strictEqual(sftpPath.validateEntryName(name), name);
  }
});

test('validateEntryName: пустое имя и точки', () => {
  assert.throws(() => sftpPath.validateEntryName(''), /Недопустимое имя/);
  assert.throws(() => sftpPath.validateEntryName('.'), /Недопустимое имя/);
  assert.throws(() => sftpPath.validateEntryName('..'), /Недопустимое имя/);
});

test('validateEntryName: слэши отклоняются', () => {
  assert.throws(() => sftpPath.validateEntryName('/'), /Недопустимое имя/);
  assert.throws(() => sftpPath.validateEntryName('a/b'), /Недопустимое имя/);
  assert.throws(() => sftpPath.validateEntryName('../x'), /Недопустимое имя/);
});

test('validateEntryName: управляющие символы отклоняются', () => {
  for (const code of [0x00, 0x01, 0x09, 0x0a, 0x1f, 0x7f]) {
    assert.throws(
      () => sftpPath.validateEntryName(`a${String.fromCharCode(code)}b`),
      /Недопустимое имя/
    );
  }
});

test('validateEntryName: не строка отклоняется', () => {
  for (const value of [null, undefined, 42, {}, ['name']]) {
    assert.throws(() => sftpPath.validateEntryName(value), /Недопустимое имя/);
  }
});

// ---------- normalizeRemoteDir ----------

test('normalizeRemoteDir: нормализация абсолютного posix-пути', () => {
  assert.strictEqual(sftpPath.normalizeRemoteDir('/'), '/');
  assert.strictEqual(sftpPath.normalizeRemoteDir('/home/user'), '/home/user');
  assert.strictEqual(sftpPath.normalizeRemoteDir('/home/user/'), '/home/user');
  assert.strictEqual(sftpPath.normalizeRemoteDir('/home/./user'), '/home/user');
});

test('normalizeRemoteDir: недопустимые пути', () => {
  assert.throws(() => sftpPath.normalizeRemoteDir(''), /Недопустимый путь/);
  assert.throws(() => sftpPath.normalizeRemoteDir('home/user'), /Недопустимый путь/);
  assert.throws(() => sftpPath.normalizeRemoteDir('//'), /Недопустимый путь/);
  assert.throws(() => sftpPath.normalizeRemoteDir('/a//b'), /Недопустимый путь/);
  assert.throws(() => sftpPath.normalizeRemoteDir('/a/../b'), /Недопустимый путь/);
  assert.throws(() => sftpPath.normalizeRemoteDir('/a/\u0000b'), /Недопустимый путь/);
});

// ---------- isHidden ----------

test('isHidden: скрытые имена начинаются с точки', () => {
  assert.strictEqual(sftpPath.isHidden('.env'), true);
  assert.strictEqual(sftpPath.isHidden('.bashrc'), true);
  assert.strictEqual(sftpPath.isHidden('.'), true);
  assert.strictEqual(sftpPath.isHidden('file.txt'), false);
  assert.strictEqual(sftpPath.isHidden(''), false);
  assert.strictEqual(sftpPath.isHidden(null), false);
});

// ---------- formatSize ----------

test('formatSize: байты', () => {
  assert.strictEqual(sftpPath.formatSize(0), '0 Б');
  assert.strictEqual(sftpPath.formatSize(1), '1 Б');
  assert.strictEqual(sftpPath.formatSize(1023), '1023 Б');
});

test('formatSize: килобайты и мегабайты с одним знаком', () => {
  assert.strictEqual(sftpPath.formatSize(1024), '1 КБ');
  assert.strictEqual(sftpPath.formatSize(1536), '1.5 КБ');
  assert.strictEqual(sftpPath.formatSize(12646), '12.3 КБ');
  assert.strictEqual(sftpPath.formatSize(1048576), '1 МБ');
  assert.strictEqual(sftpPath.formatSize(1572864), '1.5 МБ');
});

test('formatSize: гигабайты, терабайты и предел единиц', () => {
  assert.strictEqual(sftpPath.formatSize(1073741824), '1 ГБ');
  assert.strictEqual(sftpPath.formatSize(1099511627776), '1 ТБ');
  assert.strictEqual(sftpPath.formatSize(1125899906842624), '1024 ТБ');
});

test('formatSize: неизвестный размер', () => {
  for (const value of [undefined, null, NaN, Infinity, -1, '1024']) {
    assert.strictEqual(sftpPath.formatSize(value), '—');
  }
});

// ---------- formatMode ----------

test('formatMode: каталог, файл, симлинк', () => {
  assert.strictEqual(sftpPath.formatMode(0o040755), 'drwxr-xr-x');
  assert.strictEqual(sftpPath.formatMode(0o100644), '-rw-r--r--');
  assert.strictEqual(sftpPath.formatMode(0o120777), 'lrwxrwxrwx');
  assert.strictEqual(sftpPath.formatMode(0o040700), 'drwx------');
});

test('formatMode: setuid, setgid и sticky', () => {
  assert.strictEqual(sftpPath.formatMode(0o104755), '-rwsr-xr-x');
  assert.strictEqual(sftpPath.formatMode(0o104644), '-rwSr--r--');
  assert.strictEqual(sftpPath.formatMode(0o102750), '-rwxr-s---');
  assert.strictEqual(sftpPath.formatMode(0o041777), 'drwxrwxrwt');
  assert.strictEqual(sftpPath.formatMode(0o041776), 'drwxrwxrwT');
});

test('formatMode: нулевой mode и неизвестное значение', () => {
  assert.strictEqual(sftpPath.formatMode(0), '----------');
  for (const value of [undefined, null, NaN, '755']) {
    assert.strictEqual(sftpPath.formatMode(value), '—');
  }
});

// ---------- formatMtime ----------

test('formatMtime: детерминированный UTC-формат', () => {
  // 2023-11-14T22:13:20Z
  assert.strictEqual(sftpPath.formatMtime(1700000000, 'UTC'), '14.11.2023 22:13');
  assert.strictEqual(sftpPath.formatMtime(86400, 'UTC'), '02.01.1970 00:00');
  assert.strictEqual(sftpPath.formatMtime(946684800, 'UTC'), '01.01.2000 00:00');
});

test('formatMtime: неизвестное время', () => {
  for (const value of [undefined, null, NaN, 0, -5]) {
    assert.strictEqual(sftpPath.formatMtime(value), '—');
  }
});

test('formatMtime: формат не зависит от локали', () => {
  assert.match(sftpPath.formatMtime(1700000000), /^\d{2}\.\d{2}\.\d{4} \d{2}:\d{2}$/);
});

// ---------- fileTypeFromMode / formatEntry ----------

test('fileTypeFromMode: типы по mode', () => {
  assert.strictEqual(sftpPath.fileTypeFromMode(0o040755), 'dir');
  assert.strictEqual(sftpPath.fileTypeFromMode(0o120777), 'symlink');
  assert.strictEqual(sftpPath.fileTypeFromMode(0o100644), 'file');
  assert.strictEqual(sftpPath.fileTypeFromMode(0), 'file');
  assert.strictEqual(sftpPath.fileTypeFromMode(undefined), 'file');
  assert.strictEqual(sftpPath.UNIX_FILE_TYPE.dir, 0o040000);
  assert.strictEqual(sftpPath.UNIX_FILE_TYPE.symlink, 0o120000);
});

test('formatEntry: файл — размер, тип, права, mtime, hidden', () => {
  const entry = sftpPath.formatEntry('report.pdf', {
    size: 12646,
    mode: 0o100644,
    mtime: 1700000000
  });
  assert.strictEqual(entry.name, 'report.pdf');
  assert.strictEqual(entry.type, 'file');
  assert.strictEqual(entry.size, 12646);
  assert.strictEqual(entry.sizeText, '12.3 КБ');
  assert.strictEqual(entry.modeText, '-rw-r--r--');
  assert.strictEqual(entry.mtimeText, sftpPath.formatMtime(1700000000));
  assert.strictEqual(entry.hidden, false);
});

test('formatEntry: каталог — размер не показывается', () => {
  const entry = sftpPath.formatEntry('photos', { size: 4096, mode: 0o040755, mtime: 1700000000 });
  assert.strictEqual(entry.type, 'dir');
  assert.strictEqual(entry.sizeText, '—');
  assert.strictEqual(entry.modeText, 'drwxr-xr-x');
});

test('formatEntry: симлинк и скрытое имя', () => {
  const link = sftpPath.formatEntry('current', { size: 11, mode: 0o120777, mtime: 1700000000 });
  assert.strictEqual(link.type, 'symlink');
  assert.strictEqual(link.modeText, 'lrwxrwxrwx');
  const hidden = sftpPath.formatEntry('.env', { size: 10, mode: 0o100600, mtime: 1700000000 });
  assert.strictEqual(hidden.hidden, true);
});

test('formatEntry: attrs отсутствуют — безопасные значения по умолчанию', () => {
  const entry = sftpPath.formatEntry('unknown.bin', null);
  assert.deepStrictEqual(entry, {
    name: 'unknown.bin',
    type: 'file',
    size: null,
    sizeText: '—',
    modeText: '—',
    mtimeText: '—',
    hidden: false
  });
});

// ---------- sortEntries ----------

test('sortEntries: каталоги первыми, затем имена без учёта регистра', () => {
  const entries = [
    { name: 'b.txt', type: 'file' },
    { name: 'A', type: 'dir' },
    { name: 'a', type: 'file' },
    { name: 'c', type: 'dir' },
    { name: 'B', type: 'file' }
  ];
  assert.deepStrictEqual(
    sftpPath.sortEntries(entries).map((entry) => entry.name),
    ['A', 'c', 'a', 'B', 'b.txt']
  );
});

test('sortEntries: одинаковые имена без учёта регистра — детерминированный порядок', () => {
  const entries = [
    { name: 'a.txt', type: 'file' },
    { name: 'A.txt', type: 'file' }
  ];
  assert.deepStrictEqual(
    sftpPath.sortEntries(entries).map((entry) => entry.name),
    ['A.txt', 'a.txt']
  );
});

test('sortEntries: симлинки сортируются вместе с файлами', () => {
  const entries = [
    { name: 'zeta', type: 'symlink' },
    { name: 'alpha', type: 'file' },
    { name: 'beta', type: 'symlink' },
    { name: 'dir', type: 'dir' }
  ];
  assert.deepStrictEqual(
    sftpPath.sortEntries(entries).map((entry) => entry.name),
    ['dir', 'alpha', 'beta', 'zeta']
  );
});

test('sortEntries: не мутирует вход и терпит пустые значения', () => {
  const entries = [
    { name: 'b', type: 'file' },
    { name: 'a', type: 'file' }
  ];
  const copy = JSON.parse(JSON.stringify(entries));
  const sorted = sftpPath.sortEntries(entries);
  assert.deepStrictEqual(entries, copy);
  assert.notStrictEqual(sorted, entries);
  assert.deepStrictEqual(sftpPath.sortEntries([]), []);
  assert.deepStrictEqual(sftpPath.sortEntries(null), []);
});
