import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, copyFile, rm, readFile, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { fileURLToPath } from 'node:url';

const root = path.dirname(fileURLToPath(import.meta.url));
const phpSource = await readFile(path.join(root, '..', 'api.php'), 'utf8');
assert.match(phpSource, /const DABERNAZ_REGISTRATION_WINDOW_MS = 150000;/,
  'the legacy PHP test backend must use the exact 150-second registration window');
assert.match(phpSource, /const DABERNAZ_MIN_PLAYERS = 2;/,
  'the legacy PHP test backend must require at least two distinct queue accounts');
assert.match(phpSource, /const DABERNAZ_MAX_CARDS_PER_PLAYER = 5;/,
  'the legacy PHP test backend must preserve the separate per-account five-card limit');
assert.doesNotMatch(phpSource, /DABERNAZ_CAPACITY\s*=\s*20|count\(\$room\['queue'\]\)\s*>=\s*DABERNAZ_CAPACITY/,
  'the retired fixed twenty-player capacity must not exist in the PHP backend');
assert.match(phpSource, /\$testMode = getenv\('DABERNAZ_TEST_MODE'\) === '1';[\s\S]*?if \(!\$testMode\) \{[\s\S]*?PHP_FALLBACK_DISABLED/,
  'the legacy PHP backend must return 503 outside isolated test mode');
const tempDir = await mkdtemp(path.join(tmpdir(), 'dabernaz-php-api-'));
let phpServer = null;

async function reservePort() {
  const server = net.createServer();
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const port = server.address().port;
  await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  return port;
}

async function waitForServer(baseUrl) {
  for (let attempt = 0; attempt < 60; attempt++) {
    try {
      const response = await fetch(baseUrl);
      if (response.status >= 100 && response.status < 600) return;
    } catch (_) {}
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error('PHP fallback test server did not start in time.');
}

try {
  await copyFile(path.join(root, '..', 'api.php'), path.join(tempDir, 'api.php'));

  // Default PHP fallback must be unavailable, including health, account writes,
  // and room reads. This proves a deployed fallback cannot silently bypass D1.
  const disabledPort = await reservePort();
  const disabledBaseUrl = `http://127.0.0.1:${disabledPort}`;
  const disabledApiUrl = path => {
    const url = new URL('/api.php', disabledBaseUrl);
    url.searchParams.set('path', path);
    return url;
  };
  phpServer = spawn('php', ['-S', `127.0.0.1:${disabledPort}`, '-t', tempDir], {
    cwd: tempDir,
    stdio: 'ignore',
    env: { ...process.env, DABERNAZ_TEST_MODE: '0' },
  });
  await waitForServer(disabledApiUrl('/api/health'));
  assert.equal((await fetch(disabledApiUrl('/api/health'))).status, 503,
    'PHP fallback health must report disabled outside isolated test mode');
  assert.equal((await fetch(disabledApiUrl('/api/auth/register'), {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: disabledBaseUrl },
    body: JSON.stringify({ name: 'Should Be Blocked', email: 'blocked@example.invalid', password: 'NeverEnabled-123!' }),
  })).status, 503, 'PHP fallback must not create accounts outside isolated test mode');
  assert.equal((await fetch(disabledApiUrl('/api/rooms/room5000'))).status, 503,
    'PHP fallback must not expose state-changing room GETs outside isolated test mode');
  await new Promise(resolve => {
    if (!phpServer || phpServer.exitCode !== null) return resolve();
    phpServer.once('exit', resolve);
    phpServer.kill('SIGTERM');
  });
  phpServer = null;

  // The following legacy-path checks run only against disposable CI data.
  const port = await reservePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  phpServer = spawn('php', ['-S', `127.0.0.1:${port}`, '-t', tempDir], {
    cwd: tempDir,
    stdio: 'ignore',
    env: { ...process.env, DABERNAZ_TEST_MODE: '1' },
  });

  const apiUrl = path => {
    const url = new URL('/api.php', baseUrl);
    url.searchParams.set('path', path);
    return url;
  };
  const request = (path, options = {}) => fetch(apiUrl(path), {
    method: options.method || 'GET',
    headers: {
      accept: 'application/json',
      ...(options.cookie ? { cookie: options.cookie } : {}),
      ...(options.method && options.method !== 'GET'
        ? { 'content-type': 'application/json', origin: baseUrl }
        : {}),
    },
    ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
  });

  await waitForServer(apiUrl('/api/health'));
  const health = await request('/api/health');
  assert.equal(health.status, 200, 'PHP fallback health endpoint must respond');

  const email = `php-qa-${Date.now()}@example.invalid`;
  const registered = await request('/api/auth/register', {
    method: 'POST',
    body: { name: 'PHP QA Player', email, password: 'PHP-QA-password-2026!' },
  });
  assert.equal(registered.status, 200, 'PHP fallback registration must work');
  const registration = await registered.json();
  assert.equal(registration.ok, true);
  const setCookie = registered.headers.get('set-cookie') || '';
  const cookie = setCookie.match(/dabernaz_php_session=[^;]+/)?.[0];
  assert.ok(cookie, 'PHP fallback must set a session cookie');

  const invalidSix = await request('/api/rooms/room5000/join', {
    method: 'POST', cookie, body: { cardsCount: 6, purchaseConfirmed: true },
  });
  assert.equal(invalidSix.status, 400, 'PHP fallback must reject a six-card intent instead of silently clamping it to five');
  const firstFiveResponse = await request('/api/rooms/room5000/join', {
    method: 'POST', cookie, body: { cardsCount: 5, purchaseConfirmed: true },
  });
  assert.equal(firstFiveResponse.status, 200, 'PHP fallback isolated test mode may accept the first five cards');
  const firstFive = await firstFiveResponse.json();
  assert.equal(firstFive.room.myCards.length, 5);
  const sixthCard = await request('/api/rooms/room5000/join', {
    method: 'POST', cookie, body: { cardsCount: 1, purchaseConfirmed: true },
  });
  assert.equal(sixthCard.status, 409, 'PHP fallback must reject a cumulative sixth card instead of partially adding or clamping');
  const afterCardLimitResponse = await request('/api/rooms/room5000', { cookie });
  assert.equal(afterCardLimitResponse.status, 200);
  const afterCardLimit = await afterCardLimitResponse.json();
  assert.equal(afterCardLimit.room.myCards.length, 5);

  const beforeResponse = await request('/api/auth/me', { cookie });
  assert.equal(beforeResponse.status, 200);
  const before = await beforeResponse.json();
  assert.equal(before.user.stats.gamesPlayed, 0);
  assert.equal(before.user.stats.wins, 0);
  assert.equal(before.user.stats.points, 0);


  // Auth and room GETs must be pure reads: no atomic rewrite, lock-file
  // modification, or hidden room advancement may occur from an HTTP GET.
  const phpDatabasePath = path.join(tempDir, '.private', 'store-php.json');
  const beforeReadStat = await stat(phpDatabasePath);
  const beforeReadBytes = await readFile(phpDatabasePath);
  await new Promise(resolve => setTimeout(resolve, 25));

  const readOnlyAuth = await request('/api/auth/me', { cookie });
  assert.equal(readOnlyAuth.status, 200);
  const readOnlyRoom = await request('/api/rooms/room5000', { cookie });
  assert.equal(readOnlyRoom.status, 200);
  const afterReadStat = await stat(phpDatabasePath);
  const afterReadBytes = await readFile(phpDatabasePath);
  assert.equal(afterReadStat.ino, beforeReadStat.ino,
    'GET auth/me and GET room must not replace the PHP JSON database file');
  assert.equal(afterReadStat.mtimeMs, beforeReadStat.mtimeMs,
    'GET auth/me and GET room must not update the PHP JSON database timestamp');
  assert.deepEqual(afterReadBytes, beforeReadBytes,
    'GET auth/me and GET room must not mutate persisted PHP JSON state');

  const forgedResult = await request('/api/games/result', {
    method: 'POST',
    cookie,
    body: { won: true },
  });
  assert.equal(forgedResult.status, 405,
    'PHP fallback must reject client-submitted mini-game outcomes');

  const afterResponse = await request('/api/auth/me', { cookie });
  const after = await afterResponse.json();
  assert.equal(after.user.stats.gamesPlayed, 0,
    'rejected self-reported results must not increment played games');
  assert.equal(after.user.stats.wins, 0,
    'rejected self-reported results must not increment wins');
  assert.equal(after.user.stats.points, 0,
    'rejected self-reported results must not increment points');

  // Each request deliberately omits the PHP session cookie. The limiter must
  // therefore be enforced by the server using the client IP + normalized email,
  // not by a browser session that an attacker can rotate.
  const bruteForceEmail = 'php-rate-limit@example.invalid';
  for (let attempt = 0; attempt < 10; attempt++) {
    const failedLogin = await request('/api/auth/login', {
      method: 'POST',
      body: { email: bruteForceEmail, password: 'wrong-password-2026!' },
    });
    assert.equal(failedLogin.status, 401, 'the first ten login attempts should reach credential verification');
  }
  const blockedLogin = await request('/api/auth/login', {
    method: 'POST',
    body: { email: bruteForceEmail, password: 'wrong-password-2026!' },
  });
  assert.equal(blockedLogin.status, 429,
    'PHP fallback must rate limit repeated login attempts even when the caller rotates sessions');

  console.log('PHP fallback guard passed; the disabled default returns 503, isolated tests reject six-card intents and cumulative overflow, and sessions, forged-result rejection, and IP/email throttling are enforced.');
} finally {
  if (phpServer && !phpServer.killed) phpServer.kill('SIGTERM');
  await rm(tempDir, { recursive: true, force: true });
}
