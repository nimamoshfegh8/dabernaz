import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const root = process.cwd();
const dataDir = await mkdtemp(path.join(os.tmpdir(), 'dabernaz-node-room-'));
const portProbe = createServer();
await new Promise((resolve, reject) => {
  portProbe.once('error', reject);
  portProbe.listen(0, '127.0.0.1', resolve);
});
const port = portProbe.address().port;
await new Promise(resolve => portProbe.close(resolve));
const baseUrl = 'http://127.0.0.1:' + port;
const child = spawn(process.execPath, ['server.js'], {
  cwd: root,
  env: {
    ...process.env,
    PORT: String(port),
    HOST: '127.0.0.1',
    NODE_ENV: 'test',
    DABERNAZ_DATA_DIR: dataDir,
    DABERNAZ_DRAW_INTERVAL_MS: '20',
    DABERNAZ_TEST_REGISTRATION_WINDOW_MS: '500',
    COOKIE_SECURE: 'false'
  },
  stdio: ['ignore', 'ignore', 'pipe']
});
let serverError = '';
child.stderr.on('data', chunk => { serverError += chunk.toString(); });

async function waitForHealth() {
  for (let attempt = 0; attempt < 40; attempt++) {
    if (child.exitCode !== null) throw new Error('Node fallback exited early: ' + serverError);
    try {
      const response = await fetch(baseUrl + '/api/health');
      if (response.ok) return;
    } catch (_) {}
    await delay(150);
  }
  throw new Error('Node fallback did not start: ' + serverError);
}

async function request(route, { method = 'GET', cookie, body } = {}) {
  const headers = { accept: 'application/json' };
  if (cookie) headers.cookie = cookie;
  if (body !== undefined) {
    headers['content-type'] = 'application/json';
    headers.origin = baseUrl;
  }
  let response;
  try {
    response = await fetch(baseUrl + route, {
      method,
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) })
    });
  } catch (error) {
    throw new Error(
      method + ' ' + route + ' failed before a response; server exit=' +
      String(child.exitCode) + '; stderr=' + (serverError || '(empty)'),
      { cause: error }
    );
  }
  const data = await response.json().catch(() => ({}));
  return { response, data };
}

try {
  await waitForHealth();
  const accounts = [];
  for (let index = 0; index < 5; index++) {
    const email = 'fallback-' + index + '-' + Date.now() + '@example.invalid';
    const { response, data } = await request('/api/auth/register', {
      method: 'POST',
      body: { name: 'Fallback QA ' + index, email, password: 'Dabernaz-QA-2026!' }
    });
    assert.equal(response.status, 200, data.error || 'register failed');
    const cookie = (response.headers.get('set-cookie') || '').split(';', 1)[0];
    assert.match(cookie, /^dabernaz_session=/);
    accounts.push({ email, cookie, id: data.user.id });
  }

  const unconfirmedPurchase = await request('/api/rooms/room5000/join', {
    method: 'POST', cookie: accounts[0].cookie, body: { cardsCount: 1 }
  });
  assert.equal(unconfirmedPurchase.response.status, 400,
    'room purchase must require explicit client confirmation');
  const untouchedRoom = await request('/api/rooms/room5000', { cookie: accounts[0].cookie });
  assert.equal(untouchedRoom.data.room.playerCount, 0);
  assert.equal(untouchedRoom.data.room.cardCount, 0);

  const first = await request('/api/rooms/room5000/join', {
    method: 'POST', cookie: accounts[0].cookie, body: { cardsCount: 3, purchaseConfirmed: true }
  });
  assert.equal(first.response.status, 200, first.data.error || '');
  const firstRoom = first.data.room;
  assert.equal(firstRoom.capacity, null);
  assert.equal(firstRoom.registrationWindowMs, 500);
  assert.equal(firstRoom.minPlayersToStart, 2);
  assert.equal(firstRoom.maxCardsPerPlayer, 5);
  assert.equal(firstRoom.playerCount, 1);
  assert.equal(firstRoom.cardCount, 3);
  const fixedDeadline = firstRoom.registrationDeadline;
  assert.equal(fixedDeadline - firstRoom.registrationStartedAt, 500);

  const addTwo = await request('/api/rooms/room5000/join', {
    method: 'POST', cookie: accounts[0].cookie, body: { cardsCount: 2, purchaseConfirmed: true }
  });
  assert.equal(addTwo.response.status, 200);
  assert.equal(addTwo.data.room.myCards.length, 5);
  assert.equal(addTwo.data.room.registrationDeadline, fixedDeadline);

  const sixth = await request('/api/rooms/room5000/join', {
    method: 'POST', cookie: accounts[0].cookie, body: { cardsCount: 1, purchaseConfirmed: true }
  });
  assert.equal(sixth.response.status, 409, 'sixth card must be rejected');
  assert.equal((await request('/api/rooms/room5000', { cookie: accounts[0].cookie })).data.room.cardCount, 5);

  for (const account of accounts.slice(1)) {
    const joined = await request('/api/rooms/room5000/join', {
      method: 'POST', cookie: account.cookie, body: { cardsCount: 1, purchaseConfirmed: true }
    });
    assert.equal(joined.response.status, 200, joined.data.error || '');
    assert.equal(joined.data.room.registrationDeadline, fixedDeadline, 'later joins must not extend the timer');
  }

  const beforeLogout = await request('/api/rooms/room5000', { cookie: accounts[1].cookie });
  assert.equal(beforeLogout.data.room.playerCount, 5);
  assert.equal(beforeLogout.data.room.cardCount, 9);
  const logout = await request('/api/auth/logout', {
    method: 'POST', cookie: accounts[0].cookie, body: {}
  });
  assert.equal(logout.response.status, 200);
  const afterLogout = await request('/api/rooms/room5000', { cookie: accounts[1].cookie });
  assert.equal(afterLogout.data.room.playerCount, 5, 'logout must retain paid queue membership');
  assert.equal(afterLogout.data.room.cardCount, 9, 'logout must retain queued cards');

  const leave = await request('/api/rooms/room5000/leave', {
    method: 'POST', cookie: accounts[1].cookie, body: {}
  });
  assert.equal(leave.response.status, 409, 'purchased entries cannot be cancelled');

  // Expire the first round's fixed timer in isolated test storage. The server
  // starts it only after the deadline and only when at least two people joined.
  await delay(600);
  const started = await request('/api/rooms/room5000', { cookie: accounts[1].cookie });
  assert.equal(started.data.room.status, 'playing');
  assert.equal(started.data.room.capacity, null);
  assert.equal(started.data.room.playerCount, 5);
  assert.equal(started.data.room.cardCount, 9);
  assert.equal(started.data.room.myCards.length, 1);

  const nextWhilePlaying = await request('/api/rooms/room5000/next', {
    method: 'POST', cookie: accounts[1].cookie, body: {}
  });
  assert.equal(nextWhilePlaying.response.status, 409,
    'a live session must not be replaced while the draw is in progress');

  let finishedSnapshot = null;
  for (let attempt = 0; attempt < 180; attempt++) {
    await delay(30);
    const current = await request('/api/rooms/room5000', { cookie: accounts[1].cookie });
    if (current.data.room.status === 'finished') {
      finishedSnapshot = current.data.room;
      break;
    }
  }
  assert.ok(finishedSnapshot, 'the Node room should finish its 90-number draw in the smoke test');
  const nextSession = await request('/api/rooms/room5000/next', {
    method: 'POST', cookie: accounts[1].cookie, body: {}
  });
  assert.equal(nextSession.response.status, 200, nextSession.data.error || '');
  assert.equal(nextSession.data.room.status, 'waiting');
  assert.equal(nextSession.data.room.playerCount, 0);
  assert.equal(nextSession.data.room.cardCount, 0);
  assert.equal(nextSession.data.room.myCards.length, 0);
  const nextSessionRead = await request('/api/rooms/room5000', { cookie: accounts[1].cookie });
  assert.equal(nextSessionRead.data.room.status, 'waiting');
  assert.equal(nextSessionRead.data.room.cardCount, 0,
    'opening the next session must not silently buy a card');
  const firstNewCard = await request('/api/rooms/room5000/join', {
    method: 'POST', cookie: accounts[1].cookie,
    body: { cardsCount: 1, purchaseConfirmed: true }
  });
  assert.equal(firstNewCard.response.status, 200);
  assert.equal(firstNewCard.data.room.cardCount, 1);
  const idempotentNext = await request('/api/rooms/room5000/next', {
    method: 'POST', cookie: accounts[1].cookie, body: {}
  });
  assert.equal(idempotentNext.response.status, 200);
  assert.equal(idempotentNext.data.room.playerCount, 1);
  assert.equal(idempotentNext.data.room.cardCount, 1,
    'a repeated next-session request must never erase a waiting paid queue');

  // Re-authenticate the account used above after verifying that logout
  // did not remove its purchased entry from the other players' room view.
  const relogin = await request('/api/auth/login', {
    method: 'POST',
    body: { email: accounts[0].email, password: 'Dabernaz-QA-2026!' }
  });
  assert.equal(relogin.response.status, 200, relogin.data.error || 'relogin failed');
  accounts[0].cookie = (relogin.response.headers.get('set-cookie') || '').split(';', 1)[0];

  // A single-player room must be cancelled when its fixed timer expires.
  const solo = await request('/api/rooms/room10000/join', {
    method: 'POST', cookie: accounts[0].cookie, body: { cardsCount: 1, purchaseConfirmed: true }
  });
  assert.equal(solo.response.status, 200);
  await delay(600);
  const cancelled = await request('/api/rooms/room10000', { cookie: accounts[0].cookie });
  assert.equal(cancelled.data.room.status, 'waiting');
  assert.equal(cancelled.data.room.playerCount, 0);
  assert.equal(cancelled.data.room.cardCount, 0);
  assert.equal(cancelled.data.room.joined, false);

  // The next purchase starts a fresh timer and a second player is enough to start.
  const fresh = await request('/api/rooms/room10000/join', {
    method: 'POST', cookie: accounts[0].cookie, body: { cardsCount: 1, purchaseConfirmed: true }
  });
  assert.equal(fresh.response.status, 200);
  const second = await request('/api/rooms/room10000/join', {
    method: 'POST', cookie: accounts[1].cookie, body: { cardsCount: 1, purchaseConfirmed: true }
  });
  assert.equal(second.response.status, 200);
  await delay(600);
  const startedWithTwo = await request('/api/rooms/room10000', { cookie: accounts[1].cookie });
  assert.equal(startedWithTwo.data.room.status, 'playing');
  assert.equal(startedWithTwo.data.room.playerCount, 2);

  // The Node fallback must expose the same server-authoritative RPS and tic APIs as Pages.
  const statsBeforeMiniGames=(await request('/api/auth/me',{cookie:accounts[1].cookie})).data.user.stats;
  const clientDeclaredResult=await request('/api/games/result',{
    method:'POST',cookie:accounts[1].cookie,body:{won:true}
  });
  assert.equal(clientDeclaredResult.response.status,405,
    'Node fallback must not accept client-declared outcomes');
  assert.deepEqual(
    (await request('/api/auth/me',{cookie:accounts[1].cookie})).data.user.stats,
    statsBeforeMiniGames,
    'unverified outcomes must leave player statistics unchanged'
  );
  let rps=(await request('/api/games/start',{
    method:'POST',cookie:accounts[1].cookie,body:{gameType:'rps'}
  }));
  assert.equal(rps.response.status,200,rps.data.error||'RPS start failed');
  const rpsId=rps.data.match.id;
  assert.match(rpsId,/^[0-9a-f]{32}$/i);
  const duplicateStart=await request('/api/games/start',{
    method:'POST',cookie:accounts[1].cookie,body:{gameType:'rps'}
  });
  assert.equal(duplicateStart.response.status,200);
  assert.equal(duplicateStart.data.match.id,rpsId,'starting an active game must resume the same match');
  const activeRps=await request('/api/games/active?gameType=rps',{cookie:accounts[1].cookie});
  assert.equal(activeRps.data.match.id,rpsId,'RPS match must survive a reload');
  let rpsMatch=activeRps.data.match;
  for(let attempt=0;attempt<40&&!rpsMatch.finished;attempt++){
    const moved=await request('/api/games/move',{
      method:'POST',cookie:accounts[1].cookie,body:{matchId:rpsId,choice:'rock'}
    });
    assert.equal(moved.response.status,200,moved.data.error||'RPS move failed');
    assert.equal(moved.data.lastRound.player,'rock');
    assert.ok(['rock','paper','scissors'].includes(moved.data.lastRound.bot));
    rpsMatch=moved.data.match;
  }
  assert.equal(rpsMatch.finished,true,'RPS must finish when either side reaches three wins');
  assert.ok(['win','lose'].includes(rpsMatch.result));
  assert.equal((await request('/api/games/active?gameType=rps',{cookie:accounts[1].cookie})).data.match,null);

  const ticStart=await request('/api/games/start',{
    method:'POST',cookie:accounts[1].cookie,body:{gameType:'tic'}
  });
  assert.equal(ticStart.response.status,200,ticStart.data.error||'Tic start failed');
  const abandonedId=ticStart.data.match.id;
  const firstTicMove=await request('/api/games/move',{
    method:'POST',cookie:accounts[1].cookie,body:{matchId:abandonedId,index:0}
  });
  assert.equal(firstTicMove.response.status,200);
  const occupiedMove=await request('/api/games/move',{
    method:'POST',cookie:accounts[1].cookie,body:{matchId:abandonedId,index:0}
  });
  assert.equal(occupiedMove.response.status,400,'occupied tic cells must be rejected');
  const abandoned=await request('/api/games/abandon',{
    method:'POST',cookie:accounts[1].cookie,body:{matchId:abandonedId}
  });
  assert.equal(abandoned.response.status,200);
  assert.equal((await request('/api/games/active?gameType=tic',{cookie:accounts[1].cookie})).data.match,null);
  const freshTic=await request('/api/games/start',{
    method:'POST',cookie:accounts[1].cookie,body:{gameType:'tic'}
  });
  assert.equal(freshTic.response.status,200);
  assert.notEqual(freshTic.data.match.id,abandonedId,'resetting tic must create a fresh session');
  let ticMatch=freshTic.data.match;
  for(let attempt=0;attempt<9&&!ticMatch.finished;attempt++){
    const index=ticMatch.board.findIndex(value=>!value);
    assert.ok(index>=0);
    const moved=await request('/api/games/move',{
      method:'POST',cookie:accounts[1].cookie,body:{matchId:ticMatch.id,index}
    });
    assert.equal(moved.response.status,200,moved.data.error||'Tic move failed');
    ticMatch=moved.data.match;
  }
  assert.equal(ticMatch.finished,true,'tic must finish on a win or a full board');
  assert.ok(['win','lose','draw'].includes(ticMatch.result));
  const statsAfterMiniGames=(await request('/api/auth/me',{cookie:accounts[1].cookie})).data.user.stats;
  assert.equal(statsAfterMiniGames.gamesPlayed,statsBeforeMiniGames.gamesPlayed+2,
    'abandoned games must not count; finished RPS and tic matches must each count once');
  assert.equal(statsAfterMiniGames.wins,statsBeforeMiniGames.wins+
    (rpsMatch.result==='win'?1:0)+(ticMatch.result==='win'?1:0));
  assert.equal(statsAfterMiniGames.points,statsBeforeMiniGames.points+
    ((rpsMatch.result==='win'?1:0)+(ticMatch.result==='win'?1:0))*10);

  console.log('Node fallback room and server-authoritative mini-game smoke tests passed.');
} finally {
  child.kill('SIGTERM');
  await delay(100);
  await rm(dataDir, { recursive: true, force: true });
}
