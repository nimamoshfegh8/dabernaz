import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const headers = await readFile(new URL('../_headers', import.meta.url), 'utf8');
const build = await readFile(new URL('../build-pages.mjs', import.meta.url), 'utf8');
const index = await readFile(new URL('../index.html', import.meta.url), 'utf8');
const install = await readFile(new URL('../install.html', import.meta.url), 'utf8');
const gitignore = await readFile(new URL('../.gitignore', import.meta.url), 'utf8');
const htaccess = await readFile(new URL('../.htaccess', import.meta.url), 'utf8');

assert.match(headers, /Content-Security-Policy:/);

// Repository and Apache hosting must not expose local databases, backups,
// dumps, SQLite journals, or exported archives.
for (const pattern of [
  '*.sqlite', '*.sqlite-*', '*.sqlite3', '*.db', '*.sql',
  '*.bak', '*.backup', '*.dump', '*.zip', '*.tar', '*.tar.gz',
  '*.tgz', '*-wal', '*-shm', 'backup/', 'backups/'
]) {
  assert.ok(gitignore.includes(pattern), '.gitignore must exclude ' + pattern);
}
assert.match(htaccess, /backup\|backups\|test-artifacts/,
  '.htaccess must deny backup and local test artifact directories');
for (const extension of ['zip', 'backup', 'dump', 'bak', 'tar', 'tgz', 'gz', 'p12']) {
  assert.ok(htaccess.includes(extension), '.htaccess must deny .' + extension + ' files');
}
assert.match(htaccess, /sqlite3\|db\)\-\(wal\|shm\)/,
  '.htaccess must deny SQLite and database WAL/SHM sidecars');

const csp = headers.split('\n').find(line => line.trim().startsWith('Content-Security-Policy:')) || '';
for (const directive of [
  "default-src 'self'",
  "object-src 'none'",
  "base-uri 'self'",
  "frame-ancestors 'none'",
  "form-action 'self'",
  "script-src 'self'",
  "connect-src 'self' https://api.github.com",
  "upgrade-insecure-requests"
]) assert.ok(csp.includes(directive), 'CSP missing ' + directive);
const scriptSrc = csp.split(';').map(value => value.trim()).find(value => value.startsWith('script-src')) || '';
assert.ok(scriptSrc, 'CSP must define script-src explicitly');
assert.doesNotMatch(scriptSrc, /unsafe-inline|unsafe-eval/,
  'script execution must not allow inline scripts or eval');
assert.doesNotMatch(csp, /unsafe-eval/,
  'CSP must not enable eval in any directive');
assert.match(headers, /X-Content-Type-Options: nosniff/);
assert.match(headers, /X-Frame-Options: DENY/);
assert.match(headers, /Referrer-Policy: strict-origin-when-cross-origin/);
assert.match(headers, /Cross-Origin-Opener-Policy: same-origin/);
assert.match(headers, /Cross-Origin-Resource-Policy: same-origin/);
assert.match(headers, /Permissions-Policy: camera=\(\), microphone=\(\), geolocation=\(\)/);
assert.match(build, /'_headers'/, 'Pages build must copy security headers');
assert.doesNotMatch(index, /<script\b(?![^>]*\bsrc=)/i,
  'main application must not add inline scripts which bypass the CSP');
assert.doesNotMatch(install, /<script\b(?![^>]*\bsrc=)/i,
  'install page must not add inline scripts which bypass the CSP');

console.log('Security header and CSP static checks passed.');
