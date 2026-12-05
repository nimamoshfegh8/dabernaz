'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { promisify } = require('node:util');
const scrypt = promisify(crypto.scrypt);

const PORT = Number(process.env.PORT || 8080);
const HOST = process.env.HOST || '0.0.0.0';
const ROOT = __dirname;
const PRIVATE_DIR = process.env.DABERNAZ_DATA_DIR || path.join(ROOT, '.private');
const DB_FILE = path.join(PRIVATE_DIR, 'store.json');
const SESSION_TTL = 30 * 24 * 60 * 60 * 1000;
const testRegistrationWindow = Number(process.env.DABERNAZ_TEST_REGISTRATION_WINDOW_MS);
const REGISTRATION_WINDOW_MS = process.env.NODE_ENV === 'test' && Number.isInteger(testRegistrationWindow) && testRegistrationWindow >= 50 && testRegistrationWindow < 150000
  ? testRegistrationWindow : 150000;
const MIN_PLAYERS_TO_START = 2;
const MAX_CARDS_PER_PLAYER = 5;
const requestedDrawInterval = Number(process.env.DABERNAZ_DRAW_INTERVAL_MS || 3000);
const DRAW_INTERVAL_MS = Number.isFinite(requestedDrawInterval) ? Math.max(20, Math.min(requestedDrawInterval, 60000)) : 3000;
const ROOM_CONFIG = {
  room5000: { price: 5000 }, room10000: { price: 10000 },
  room20000: { price: 20000 }, room50000: { price: 50000 }
};
const MIME = {
  '.html':'text/html; charset=utf-8', '.css':'text/css; charset=utf-8',
  '.js':'application/javascript; charset=utf-8', '.json':'application/json; charset=utf-8',
  '.webmanifest':'application/manifest+json; charset=utf-8', '.svg':'image/svg+xml',
  '.png':'image/png', '.jpg':'image/jpeg', '.jpeg':'image/jpeg', '.ico':'image/x-icon'
};

let db = { users: [], sessions: [], rooms: {}, roomHistory: [], gameSessions: [], gameResults: [] };
let writeChain = Promise.resolve();
const drawTimers = new Map();
const authAttempts = new Map();

function randomToken(bytes = 32) { return crypto.randomBytes(bytes).toString('base64url'); }
function sha256(value) { return crypto.createHash('sha256').update(value).digest('hex'); }
function safeEqual(a, b) {
  const left = Buffer.from(String(a)); const right = Buffer.from(String(b));
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}
function publicUser(user) {
  return { id: user.id, name: user.name, email: user.email, memberId: user.memberId, createdAt: user.createdAt, stats: user.stats || { gamesPlayed:0, wins:0, points:0 }, bingoCoins:Number(user.bingoCoins)||0, coinTransactions:Array.isArray(user.coinTransactions)?user.coinTransactions.slice(0,50):[] };
}
function json(res, status, payload, headers = {}) {
  res.writeHead(status, { 'Content-Type':'application/json; charset=utf-8', 'Cache-Control':'no-store', 'X-Content-Type-Options':'nosniff', ...headers });
  res.end(JSON.stringify(payload));
}
function parseCookies(header = '') {
  return Object.fromEntries(header.split(';').map(part => part.trim()).filter(Boolean).map(part => {
    const index = part.indexOf('=');
    if (index < 0) return [part, ''];
    const key = part.slice(0,index);
    const raw = part.slice(index+1);
    try { return [key, decodeURIComponent(raw)]; }
    catch { return [key, raw]; }
  }));
}
function validateWriteOrigin(req, url) {
  const origin = req.headers.origin;
  if (origin) {
    let parsed;
    try { parsed = new URL(origin); } catch { throw Object.assign(new Error('مبدأ درخواست معتبر نیست.'), { status:403 }); }
    if (parsed.origin !== url.origin) throw Object.assign(new Error('مبدأ درخواست معتبر نیست.'), { status:403 });
  } else if (String(req.headers['sec-fetch-site'] || '').toLowerCase() === 'cross-site') {
    throw Object.assign(new Error('مبدأ درخواست معتبر نیست.'), { status:403 });
  }
}
function cookieOptions(maxAge) {
  const secure = process.env.COOKIE_SECURE === 'true' || (process.env.COOKIE_SECURE !== 'false' && process.env.NODE_ENV === 'production');
  return `dabernaz_session=; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${secure ? '; Secure' : ''}`;
}
function sessionCookie(token) {
  const secure = process.env.COOKIE_SECURE === 'true' || (process.env.COOKIE_SECURE !== 'false' && process.env.NODE_ENV === 'production');
  return `dabernaz_session=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${Math.floor(SESSION_TTL/1000)}${secure ? '; Secure' : ''}`;
}
async function persist() {
  const snapshot = JSON.stringify(db, null, 2);
  writeChain = writeChain.then(async () => {
    await fs.promises.mkdir(PRIVATE_DIR, { recursive:true, mode:0o700 });
    const temp = `${DB_FILE}.${process.pid}.tmp`;
    await fs.promises.writeFile(temp, snapshot, { mode:0o600 });
    await fs.promises.rename(temp, DB_FILE);
  });
  return writeChain;
}
async function loadDb() {
  try {
    const saved = JSON.parse(await fs.promises.readFile(DB_FILE, 'utf8'));
    db = { users:Array.isArray(saved.users)?saved.users:[], sessions:Array.isArray(saved.sessions)?saved.sessions:[], rooms:saved.rooms && typeof saved.rooms==='object'?saved.rooms:{}, roomHistory:Array.isArray(saved.roomHistory)?saved.roomHistory:[], gameSessions:Array.isArray(saved.gameSessions)?saved.gameSessions:[], gameResults:Array.isArray(saved.gameResults)?saved.gameResults:[] };
  } catch (error) {
    if (error.code === 'ENOENT') {
      await persist();
    } else {
      // Never replace an unreadable/corrupt database with an empty one.
      throw new Error('Database file is unreadable; startup stopped to protect existing data.', { cause:error });
    }
  }
  for (const user of db.users) { if (!Number.isFinite(Number(user.bingoCoins))) user.bingoCoins=0; if (!Array.isArray(user.coinTransactions)) user.coinTransactions=[]; if (!user.stats) user.stats={gamesPlayed:0,wins:0,points:0}; }
  for (const id of Object.keys(ROOM_CONFIG)) if (!db.rooms[id]) db.rooms[id] = freshRoom(id);
  for (const room of Object.values(db.rooms)) {
    room.queue = Array.isArray(room.queue) ? room.queue : [];
    room.cardCounts = room.cardCounts && typeof room.cardCounts === 'object' ? room.cardCounts : {};
    room.queuedCards = room.queuedCards && typeof room.queuedCards === 'object' ? room.queuedCards : {};
    if (room.status === 'waiting' && room.queue.length && !room.registrationDeadline) {
      room.registrationStartedAt = Number(room.updatedAt) || Date.now();
      room.registrationDeadline = room.registrationStartedAt + REGISTRATION_WINDOW_MS;
    }
    room.registrationStartedAt ??= null;
    room.registrationDeadline ??= null;
  }
  db.sessions = db.sessions.filter(item => item.expiresAt > Date.now());
  await persist();
  for (const room of Object.values(db.rooms)) if (room.status === 'playing') startDrawTimer(room.id);
}
function freshRoom(id) {
  return { id, status:'waiting', queue:[], cardCounts:{}, queuedCards:{}, entryPayments:{}, players:[], calledNumbers:[], winners:{line:null,full:null}, registrationStartedAt:null, registrationDeadline:null, startedAt:null, finishedAt:null, updatedAt:Date.now(), resultsRecorded:false };
}
function secureShuffle(items) {
  for (let i = items.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1);
    [items[i], items[j]] = [items[j], items[i]];
  }
  return items;
}
function makeCard() {
  // 3 rows, 9 columns, 5 numbers per row, with every column populated.
  const grid=Array.from({length:3},()=>Array(9).fill(false));
  for(let r=0;r<3;r++) for(const c of secureShuffle([...Array(9).keys()]).slice(0,5)) grid[r][c]=true;
  let counts=Array.from({length:9},(_,c)=>grid.reduce((sum,row)=>sum+(row[c]?1:0),0));
  for(let missing=0;missing<9;missing++) if(counts[missing]===0) {
    const moves=[];
    for(let r=0;r<3;r++) if(!grid[r][missing]) for(let donor=0;donor<9;donor++) if(grid[r][donor]&&counts[donor]>1) moves.push({r,donor});
    if(!moves.length) throw new Error('Could not construct a valid Daberna card');
    const chosen=moves[crypto.randomInt(moves.length)];
    grid[chosen.r][chosen.donor]=false; grid[chosen.r][missing]=true;
    counts[chosen.donor]--; counts[missing]++;
  }
  const card=grid.map(row=>row.map(value=>value?0:null));
  for(let c=0;c<9;c++) {
    const min=c===0?1:c*10; const max=c===8?90:c*10+9;
    const places=[0,1,2].filter(r=>card[r][c]===0);
    const values=secureShuffle(Array.from({length:max-min+1},(_,i)=>min+i)).slice(0,places.length).sort((a,b)=>a-b);
    places.forEach((r,i)=>card[r][c]=values[i]);
  }
  return card;
}
function lineComplete(card, called) {
  return card.some(row => row.filter(Number.isInteger).length === 5 && row.every(n => n === null || called.has(n)));
}
function fullComplete(card, called) {
  return card.flat().filter(Number.isInteger).length === 15 && card.flat().every(n => n === null || called.has(n));
}
function publicRoom(room, userId) {
  const me = room.players.find(p => p.userId === userId) || null;
  const queued = room.queue.includes(userId);
  const account = db.users.find(user=>user.id===userId);
  const playerCount = room.status === 'waiting' ? room.queue.length : room.players.length;
  const cardCount = room.status === 'waiting'
    ? Object.values(room.cardCounts || {}).reduce((sum, count) => sum + Math.max(0, Number(count) || 0), 0)
    : room.players.reduce((sum, player) => sum + (Array.isArray(player.cards) ? player.cards.length : 0), 0);
  return {
    id:room.id, status:room.status, capacity:null, minPlayersToStart:MIN_PLAYERS_TO_START,
    maxCardsPerPlayer:MAX_CARDS_PER_PLAYER, registrationWindowMs:REGISTRATION_WINDOW_MS,
    registrationStartedAt:room.registrationStartedAt, registrationDeadline:room.registrationDeadline,
    registrationRemainingMs:room.registrationDeadline ? Math.max(0, room.registrationDeadline - Date.now()) : 0,
    playerCount, cardCount, queueCount:playerCount,
    players:room.players.map(p=>({name:p.name,memberId:p.memberId})),
    calledNumbers:room.calledNumbers.slice(-15), allCalledNumbers:room.calledNumbers, drawCount:room.calledNumbers.length,
    latestNumber:room.calledNumbers.at(-1) ?? null, winners:{line:room.winners.line?{name:room.winners.line.name,memberId:room.winners.line.memberId,number:room.winners.line.number,at:room.winners.line.at}:null,full:room.winners.full?{name:room.winners.full.name,memberId:room.winners.full.memberId,number:room.winners.full.number,at:room.winners.full.at}:null},
    myCards:room.status==='finished' ? [] : (me ? me.cards : (queued ? (room.queuedCards?.[userId] || []) : [])), joined:room.status==='finished' ? false : (queued || !!me),
    startedAt:room.startedAt, finishedAt:room.finishedAt,
    myBingoCoins:Number(account?.bingoCoins)||0,
    myCoinTransactions:Array.isArray(account?.coinTransactions)?account.coinTransactions.slice(0,50):[],
    recentSessions:(db.roomHistory||[]).filter(item=>item.roomId===room.id).slice(-8).reverse()
  };
}
function awardBingoCoins(userId, amount, title) {
  const user=db.users.find(item=>item.id===userId); if(!user) return;
  user.bingoCoins=Math.min(1000000000,(Number(user.bingoCoins)||0)+amount);
  user.coinTransactions=Array.isArray(user.coinTransactions)?user.coinTransactions:[];
  user.coinTransactions.unshift({amount,title,date:new Date().toISOString()});
  user.coinTransactions=user.coinTransactions.slice(0,50);
}
function drawOne(room) {
  if (room.status !== 'playing') return;
  if (room.calledNumbers.length >= 90) { finishRoom(room); return; }
  const remaining = Array.from({length:90},(_,i)=>i+1).filter(n=>!room.calledNumbers.includes(n));
  const number = remaining[crypto.randomInt(remaining.length)];
  room.calledNumbers.push(number);
  const called = new Set(room.calledNumbers);
  for (const player of room.players) {
    if (!room.winners.line && player.cards.some(card=>lineComplete(card,called))) {
      room.winners.line = { name:player.name, memberId:player.memberId, userId:player.userId, number, at:Date.now() };
      awardBingoCoins(player.userId,1,'پاداش برنده یک خط دبرنا');
    }
  }
  for (const player of room.players) {
    if (!room.winners.full && player.cards.some(card=>fullComplete(card,called))) {
      room.winners.full = { name:player.name, memberId:player.memberId, userId:player.userId, number, at:Date.now() };
      awardBingoCoins(player.userId,2,'پاداش برنده دبرنای کامل');
    }
  }
  room.updatedAt = Date.now();
  if ((room.winners.line && room.winners.full) || room.calledNumbers.length >= 90) finishRoom(room);
  persist().catch(error=>console.error('Persist draw failed:',error.message));
}
function finishRoom(room) {
  if (room.status === 'finished') return;
  room.status = 'finished'; room.finishedAt = Date.now(); room.updatedAt = Date.now();

  // Account the completed round once: every participant gets a played game,
  // and every distinct line/full winner gets a win and points.
  if (!room.resultsRecorded) {
    const winnerIds = new Set();
    for (const winner of [room.winners?.line, room.winners?.full]) {
      if (winner?.userId) winnerIds.add(winner.userId);
    }
    for (const player of room.players) {
      const user = db.users.find(item=>item.id===player.userId);
      if (!user) continue;
      user.stats=user.stats||{gamesPlayed:0,wins:0,points:0};
      user.stats.gamesPlayed=Math.min(100000000,Number(user.stats.gamesPlayed||0)+1);
      if (winnerIds.has(user.id)) {
        user.stats.wins=Math.min(100000000,Number(user.stats.wins||0)+1);
        user.stats.points=Math.min(1000000000,Number(user.stats.points||0)+10);
      }
    }
    db.roomHistory=Array.isArray(db.roomHistory)?db.roomHistory:[];
    db.roomHistory.push({
      roomId:room.id,
      startedAt:room.startedAt,
      finishedAt:room.finishedAt,
      line:room.winners?.line ? {name:room.winners.line.name,memberId:room.winners.line.memberId} : null,
      full:room.winners?.full ? {name:room.winners.full.name,memberId:room.winners.full.memberId} : null
    });
    if (db.roomHistory.length>200) db.roomHistory=db.roomHistory.slice(-200);
    room.resultsRecorded=true;
  }

  stopDrawTimer(room.id); persist().catch(error=>console.error('Persist finish failed:',error.message));
}
function startDrawTimer(roomId) {
  if (drawTimers.has(roomId)) return;
  const timer = setInterval(() => {
    const room = db.rooms[roomId]; if (!room || room.status !== 'playing') return stopDrawTimer(roomId);
    drawOne(room);
  }, DRAW_INTERVAL_MS);
  drawTimers.set(roomId,timer);
}
function stopDrawTimer(roomId) { const timer=drawTimers.get(roomId); if(timer)clearInterval(timer); drawTimers.delete(roomId); }
function startRoom(room) {
  if (room.status !== 'waiting' || room.queue.length < MIN_PLAYERS_TO_START) return false;
  const players = room.queue.map(userId => {
    const user = db.users.find(u=>u.id===userId);
    return user ? { userId, name:user.name || 'بازیکن', memberId:user.memberId || '—', cards:room.queuedCards?.[userId] || [] } : null;
  }).filter(Boolean);
  if (players.length < MIN_PLAYERS_TO_START) return false;
  room.players = players;
  room.queue = []; room.queuedCards = {}; room.cardCounts = {}; room.status = 'playing'; room.calledNumbers = [];
  room.winners = {line:null,full:null}; room.resultsRecorded=false; room.startedAt = Date.now(); room.finishedAt=null; room.updatedAt=Date.now();
  persist().catch(error=>console.error('Persist room start failed:',error.message));
  startDrawTimer(room.id);
  return true;
}
function refundExpiredWaitingRoom(room) {
  const now = new Date().toISOString();
  for (const userId of room.queue || []) {
    const user = db.users.find(item => item.id === userId);
    const amount = Math.max(0, Number(room.entryPayments?.[userId]) || 0);
    if (user && amount) {
      user.balance = Math.max(0, Number(user.balance) || 0) + amount;
      user.transactions = Array.isArray(user.transactions) ? user.transactions : [];
      user.transactions.unshift({ amount, title:'لغو سانس به‌دلیل نرسیدن حداقل دو بازیکن؛ بازگشت وجه کارت', date:now });
    }
  }
  Object.assign(room, freshRoom(room.id));
  return true;
}
function advanceWaitingRoom(room) {
  if (room.status !== 'waiting' || !room.registrationDeadline || Date.now() < Number(room.registrationDeadline)) return false;
  if (room.queue.length < MIN_PLAYERS_TO_START) return refundExpiredWaitingRoom(room);
  return startRoom(room);
}
function authenticate(req) {
  const token = parseCookies(req.headers.cookie).dabernaz_session;
  if (!token) return null;
  const hash = sha256(token);
  const session = db.sessions.find(item=>safeEqual(item.tokenHash,hash) && item.expiresAt>Date.now());
  if (!session) return null;
  return db.users.find(user=>user.id===session.userId) || null;
}
async function readBody(req) {
  let raw='';
  for await (const chunk of req) { raw += chunk; if (raw.length > 32*1024) throw Object.assign(new Error('درخواست بیش از حد بزرگ است.'),{status:413}); }
  if (!raw) return {};
  try { return JSON.parse(raw); } catch { throw Object.assign(new Error('داده ارسالی معتبر نیست.'),{status:400}); }
}
function rateLimited(req) {
  const ip = req.socket.remoteAddress || 'unknown';
  const now=Date.now(); const state=authAttempts.get(ip) || {count:0,until:now+10*60*1000};
  if (now>state.until) { state.count=0; state.until=now+10*60*1000; }
  state.count++; authAttempts.set(ip,state); return state.count>60;
}
const SERVER_GAME_RPS_CHOICES = ['rock','paper','scissors'];
const SERVER_GAME_RPS_BEATS = { rock:'scissors', paper:'rock', scissors:'paper' };
const SERVER_GAME_TIC_LINES = [[0,1,2],[3,4,5],[6,7,8],[0,3,6],[1,4,7],[2,5,8],[0,4,8],[2,4,6]];
function serverGameTicWinner(board) {
  for (const [a,b,c] of SERVER_GAME_TIC_LINES) if (board[a] && board[a]===board[b] && board[a]===board[c]) return board[a];
  return null;
}
function serverGameTicBotMove(board) {
  const winningMove = mark => {
    for (let i=0;i<9;i++) if (!board[i]) {
      board[i]=mark; const wins=serverGameTicWinner(board)===mark; board[i]='';
      if (wins) return i;
    }
    return -1;
  };
  const win=winningMove('O'); if (win!==-1) return win;
  const block=winningMove('X'); if (block!==-1 && crypto.randomInt(100)<82) return block;
  const available=board.map((value,index)=>value?-1:index).filter(index=>index!==-1);
  if (!available.length) return -1;
  const preferred=available.filter(index=>[0,2,4,6,8].includes(index));
  const pool=preferred.length && crypto.randomInt(100)<68 ? preferred : available;
  return pool[crypto.randomInt(pool.length)];
}
function serverGameRpsBotChoice(history) {
  if (!history.length) return SERVER_GAME_RPS_CHOICES[crypto.randomInt(3)];
  const predicted={rock:1.25,paper:1.25,scissors:1.25};
  history.forEach((choice,index)=>{predicted[choice]+=Math.pow(0.965,history.length-1-index);});
  const last=history[history.length-1];
  for(let i=0;i<history.length-1;i++) if(history[i]===last) predicted[history[i+1]]+=1.8*Math.pow(0.975,history.length-2-i);
  if(history.length>=2) {
    const previous=history[history.length-2];
    for(let i=0;i<history.length-2;i++) if(history[i]===previous&&history[i+1]===last) predicted[history[i+2]]+=2.6*Math.pow(0.98,history.length-3-i);
  }
  if(crypto.randomInt(100)<32) return SERVER_GAME_RPS_CHOICES[crypto.randomInt(3)];
  const total=SERVER_GAME_RPS_CHOICES.reduce((sum,choice)=>sum+predicted[choice],0), expected={};
  for(const computer of SERVER_GAME_RPS_CHOICES) expected[computer]=SERVER_GAME_RPS_CHOICES.reduce((score,player)=>{
    const probability=predicted[player]/total;
    if(SERVER_GAME_RPS_BEATS[computer]===player) return score+probability;
    if(SERVER_GAME_RPS_BEATS[player]===computer) return score-probability;
    return score;
  },0);
  const best=Math.max(...Object.values(expected));
  const replies=SERVER_GAME_RPS_CHOICES.filter(choice=>Math.abs(expected[choice]-best)<1e-9);
  return replies[crypto.randomInt(replies.length)];
}
function publicServerGameSession(session) {
  return {id:session.id,gameType:session.gameType,...session.state};
}
async function handleServerMiniGame(req,res,url,user) {
  const route=url.pathname;
  if(req.method==='POST'&&route==='/api/games/start') {
    const body=await readBody(req), gameType=String(body.gameType||'');
    if(!['rps','tic'].includes(gameType)) return json(res,400,{error:'نوع بازی معتبر نیست.'});
    const active=db.gameSessions.find(session=>session.userId===user.id&&session.gameType===gameType&&session.status==='playing');
    if(active) return json(res,200,{ok:true,match:publicServerGameSession(active)});
    const now=new Date().toISOString();
    const state=gameType==='rps'
      ? {round:1,player:0,bot:0,draws:0,history:[],rounds:[],finished:false,result:null}
      : {board:Array(9).fill(''),moves:0,finished:false,result:null};
    const session={id:crypto.randomBytes(16).toString('hex'),userId:user.id,gameType,state,status:'playing',createdAt:now,updatedAt:now};
    db.gameSessions.push(session);
    await persist();
    return json(res,200,{ok:true,match:publicServerGameSession(session)});
  }
  if(req.method==='GET'&&route==='/api/games/active') {
    const gameType=url.searchParams.get('gameType');
    if(!['rps','tic'].includes(gameType||'')) return json(res,400,{error:'نوع بازی معتبر نیست.'});
    const session=db.gameSessions.find(item=>item.userId===user.id&&item.gameType===gameType&&item.status==='playing');
    return json(res,200,{ok:true,match:session?publicServerGameSession(session):null});
  }
  if(req.method==='POST'&&route==='/api/games/abandon') {
    const body=await readBody(req), matchId=String(body.matchId||'');
    if(!/^[0-9a-f]{32}$/i.test(matchId)) return json(res,400,{error:'شناسه مسابقه معتبر نیست.'});
    const session=db.gameSessions.find(item=>item.id===matchId&&item.userId===user.id);
    if(!session) return json(res,404,{error:'مسابقه پیدا نشد.'});
    if(session.status==='abandoned') return json(res,200,{ok:true,abandoned:true});
    if(session.status==='finished') return json(res,200,{ok:true,abandoned:false});
    if(session.status!=='playing') return json(res,409,{error:'وضعیت این مسابقه تغییر کرده است.'});
    session.status='abandoned'; session.updatedAt=new Date().toISOString();
    await persist();
    return json(res,200,{ok:true,abandoned:true});
  }
  if(req.method==='POST'&&route==='/api/games/move') {
    const body=await readBody(req), matchId=String(body.matchId||'');
    if(!/^[0-9a-f]{32}$/i.test(matchId)) return json(res,400,{error:'شناسه مسابقه معتبر نیست.'});
    const session=db.gameSessions.find(item=>item.id===matchId&&item.userId===user.id);
    if(!session) return json(res,404,{error:'مسابقه پیدا نشد.'});
    if(session.status!=='playing') return json(res,409,{error:'این مسابقه قبلاً به پایان رسیده است.'});
    let lastRound=null, finalResult=null;
    if(session.gameType==='rps') {
      const choice=String(body.choice||'');
      if(!SERVER_GAME_RPS_CHOICES.includes(choice)) return json(res,400,{error:'انتخاب سنگ، کاغذ یا قیچی معتبر نیست.'});
      const state=session.state, computer=serverGameRpsBotChoice(state.history||[]);
      const outcome=choice===computer?'draw':SERVER_GAME_RPS_BEATS[choice]===computer?'win':'lose';
      if(outcome==='win') state.player++; else if(outcome==='lose') state.bot++; else state.draws++;
      const round=Number(state.round)||1;
      lastRound={player:choice,bot:computer,outcome,round,text:outcome==='win'?'این دور را بردی؛ یک امتیاز گرفتی.':outcome==='lose'?'این دور را رایانه برد؛ یک امتیاز گرفت.':'مساوی؛ این دور امتیازی نداشت.'};
      state.history=[...(state.history||[]),choice].slice(-120);
      state.rounds=[...(state.rounds||[]),{player:choice,bot:computer,outcome}];
      if(state.player>=3||state.bot>=3){state.finished=true;state.result=state.player===3?'win':'lose';finalResult=state.result;}
      else state.round=round+1;
    } else if(session.gameType==='tic') {
      const index=Number(body.index), state=session.state;
      if(!Number.isInteger(index)||index<0||index>8||state.board[index]) return json(res,400,{error:'خانه انتخاب‌شده معتبر یا خالی نیست.'});
      state.board[index]='X'; state.moves++;
      if(serverGameTicWinner(state.board)==='X'){state.finished=true;state.result='win';finalResult='win';}
      else if(state.board.every(Boolean)){state.finished=true;state.result='draw';finalResult='draw';}
      else{
        const botIndex=serverGameTicBotMove(state.board);
        if(botIndex>=0){state.board[botIndex]='O';state.moves++;}
        if(serverGameTicWinner(state.board)==='O'){state.finished=true;state.result='lose';finalResult='lose';}
        else if(state.board.every(Boolean)){state.finished=true;state.result='draw';finalResult='draw';}
      }
    } else return json(res,400,{error:'نوع مسابقه پشتیبانی نمی‌شود.'});
    session.status=session.state.finished?'finished':'playing';
    session.updatedAt=new Date().toISOString();
    if(finalResult) {
      db.gameResults=db.gameResults||[];
      db.gameResults.push({userId:user.id,gameType:session.gameType,result:finalResult,createdAt:session.updatedAt});
      user.stats=user.stats||{gamesPlayed:0,wins:0,points:0};
      user.stats.gamesPlayed=Math.min(100000000,Number(user.stats.gamesPlayed)||0);
      user.stats.gamesPlayed++;
      if(finalResult==='win'){user.stats.wins=Math.min(100000000,(Number(user.stats.wins)||0)+1);user.stats.points=Math.min(1000000000,(Number(user.stats.points)||0)+10);}
    }
    await persist();
    return json(res,200,{ok:true,match:publicServerGameSession(session),lastRound,user:finalResult?publicUser(user):null});
  }
  return null;
}

async function routeApi(req,res,url) {
  if (req.method==='GET' && url.pathname==='/api/health') {
    if (process.env.NODE_ENV === 'test') {
      return json(res,200,{ok:true,service:'dabernaz',backend:'node',mode:'isolated-test-only'});
    }
    return json(res,503,{ok:false,service:'dabernaz',backend:'node',mode:'disabled',code:'NODE_FALLBACK_DISABLED'});
  }
  // The JSON-file Node backend has no D1 transaction, append-only financial
  // ledger, or Durable Object room coordinator. Fail closed outside isolated CI.
  if (process.env.NODE_ENV !== 'test') {
    return json(res,503,{
      ok:false,
      code:'NODE_FALLBACK_DISABLED',
      error:'این API جایگزین امنی برای Cloudflare Pages و D1 نیست؛ عملیات از این مسیر غیرفعال است.'
    });
  }
  if (['POST','PATCH','PUT','DELETE'].includes(req.method)) validateWriteOrigin(req,url);
  if (req.method==='POST' && (url.pathname==='/api/auth/register' || url.pathname==='/api/auth/login')) {
    if (rateLimited(req)) return json(res,429,{error:'تعداد درخواست‌ها زیاد است. کمی بعد دوباره تلاش کن.'});
    const body=await readBody(req);
    const email=String(body.email||'').trim().toLowerCase(); const password=String(body.password||'');
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length>190) return json(res,400,{error:'ایمیل معتبر وارد کن.'});
    if (password.length<8 || password.length>128) return json(res,400,{error:'رمز عبور باید بین ۸ تا ۱۲۸ نویسه باشد.'});
    let user;
    if (url.pathname.endsWith('/register')) {
      const name=String(body.name||'').trim();
      if (name.length<2 || name.length>32) return json(res,400,{error:'نام نمایشی باید بین ۲ تا ۳۲ نویسه باشد.'});
      if (db.users.some(item=>item.email===email)) return json(res,409,{error:'با این ایمیل قبلاً حساب ساخته شده است.'});
      const salt=crypto.randomBytes(16).toString('hex');
      const passwordHash=(await scrypt(password,salt,64)).toString('hex');
      if (db.users.some(item=>item.email===email)) return json(res,409,{error:'با این ایمیل قبلاً حساب ساخته شده است.'});
      let memberId; do { memberId=String(100000+crypto.randomInt(900000)); } while(db.users.some(item=>item.memberId===memberId));
      user={id:crypto.randomUUID(),name,email,memberId,passwordSalt:salt,passwordHash,stats:{gamesPlayed:0,wins:0,points:0},bingoCoins:0,coinTransactions:[],createdAt:new Date().toISOString()};
      db.users.push(user);
    } else {
      user=db.users.find(item=>item.email===email);
      if (!user) return json(res,401,{error:'ایمیل یا رمز عبور اشتباه است.'});
      const candidate=(await scrypt(password,user.passwordSalt,64)).toString('hex');
      if (!safeEqual(candidate,user.passwordHash)) return json(res,401,{error:'ایمیل یا رمز عبور اشتباه است.'});
    }
    const token=randomToken(); db.sessions=db.sessions.filter(item=>item.expiresAt>Date.now());
    db.sessions.push({tokenHash:sha256(token),userId:user.id,expiresAt:Date.now()+SESSION_TTL});
    await persist();
    return json(res,200,{ok:true,user:publicUser(user)},{'Set-Cookie':sessionCookie(token)});
  }
  if (req.method==='POST' && url.pathname==='/api/auth/logout') {
    const token=parseCookies(req.headers.cookie).dabernaz_session;
    const activeUser=token ? authenticate(req) : null;
    if (token) db.sessions=db.sessions.filter(item=>!safeEqual(item.tokenHash,sha256(token)));
    // Purchased waiting-room entries remain in the shared round after logout.
    await persist(); return json(res,200,{ok:true},{'Set-Cookie':cookieOptions(0)});
  }
  if (req.method==='GET' && url.pathname==='/api/auth/me') {
    const user=authenticate(req); return user ? json(res,200,{ok:true,user:publicUser(user)}) : json(res,200,{ok:true,user:null});
  }
  const user=authenticate(req);
  if (!user) return json(res,401,{error:'برای ادامه ابتدا وارد حساب کاربری شو.'});
  await handleServerMiniGame(req,res,url,user);
  if(res.writableEnded) return;
  if (req.method==='POST' && url.pathname==='/api/games/result') {
    return json(res,405,{error:'نتیجه بازی فقط از مسیر حرکت‌های معتبر سرور محاسبه می‌شود.'});
  }
  if (req.method==='PATCH' && url.pathname==='/api/profile') {
    const body=await readBody(req); const name=String(body.name||'').trim();
    if(name.length<2 || name.length>32) return json(res,400,{error:'نام نمایشی باید بین ۲ تا ۳۲ نویسه باشد.'});
    user.name=name; await persist(); return json(res,200,{ok:true,user:publicUser(user)});
  }
  const roomMatch=url.pathname.match(/^\/api\/rooms\/(room5000|room10000|room20000|room50000)(?:\/(join|leave|next))?$/);
  if (roomMatch && process.env.NODE_ENV !== 'test') {
    // JSON-file fallback has no shared D1 transaction or durable room
    // coordinator. Paid-room operations must fail closed outside isolated tests.
    return json(res,503,{
      ok:false,
      code:'ROOM_COORDINATOR_UNAVAILABLE',
      error:'زیرساخت امن اتاق بازی در این Backend فعال نیست؛ خرید کارت موقتاً غیرفعال است.'
    });
  }
  if (roomMatch) {
    const [,roomId,action]=roomMatch; const room=db.rooms[roomId];
    if (req.method==='GET' && !action) { const changed=advanceWaitingRoom(room); if(changed) await persist(); return json(res,200,{ok:true,room:publicRoom(room,user.id)}); }
    if (req.method==='POST' && action==='next') {
      if (room.status==='playing') return json(res,409,{error:'این سانس هنوز در حال اجراست و امکان باز کردن سانس بعدی وجود ندارد.',room:publicRoom(room,user.id)});
      if (room.status==='finished') Object.assign(room,freshRoom(roomId));
      else if (room.status==='waiting') advanceWaitingRoom(room);
      await persist();
      if (room.status==='playing') return json(res,409,{error:'این سانس هنوز در حال اجراست و امکان باز کردن سانس بعدی وجود ندارد.',room:publicRoom(room,user.id)});
      return json(res,200,{ok:true,room:publicRoom(room,user.id)});
    }
    if (req.method==='POST' && action==='join') {
      const joinBody=await readBody(req);
      if (joinBody.purchaseConfirmed !== true) return json(res,400,{error:'برای خرید کارت باید خرید را جداگانه تأیید کنی.'});
      const requestedCards=Math.max(1,Math.min(MAX_CARDS_PER_PLAYER,Math.floor(Number(joinBody.cardsCount)||1)));
      if (room.status==='waiting') advanceWaitingRoom(room);
      if (room.status==='finished') return json(res,409,{error:'ابتدا سانس بعدی را باز کن؛ خرید کارت در مرحله جداگانه انجام می‌شود.',room:publicRoom(room,user.id)});
      if (room.status==='playing') return json(res,409,{error:'این سانس در حال اجراست. بعد از پایان وارد سانس بعدی شو.',room:publicRoom(room,user.id)});
      room.cardCounts=room.cardCounts||{}; room.queuedCards=room.queuedCards||{};
      const currentCards=Math.max(0,Number(room.cardCounts[user.id])||0);
      const addCards=Math.min(requestedCards,MAX_CARDS_PER_PLAYER-currentCards);
      if(addCards<=0) return json(res,409,{error:'حداکثر ۵ کارت برای هر حساب در هر سانس مجاز است.',room:publicRoom(room,user.id)});
      if(!room.queue.includes(user.id)) {
        room.queue.push(user.id);
        if(!room.registrationStartedAt) {
          room.registrationStartedAt=Date.now();
          room.registrationDeadline=room.registrationStartedAt+REGISTRATION_WINDOW_MS;
        }
      }
      room.cardCounts[user.id]=currentCards+addCards;
      room.queuedCards[user.id]=[...(room.queuedCards[user.id]||[]),...Array.from({length:addCards},()=>makeCard())];
      room.updatedAt=Date.now();
      if(!advanceWaitingRoom(room)) await persist();
      return json(res,200,{ok:true,room:publicRoom(room,user.id)});
    }
    if (req.method==='POST' && action==='leave') {
      if (room.status==='waiting' && room.queue.includes(user.id)) return json(res,409,{error:'خروج دستی پس از ثبت خرید ممکن نیست؛ اگر در پایان مهلت فقط یک بازیکن خریده باشد، کل خریدهای او به‌صورت خودکار و فقط یک‌بار بازپرداخت می‌شوند.',room:publicRoom(room,user.id)});
      return json(res,200,{ok:true,room:publicRoom(room,user.id)});
    }
  }
  return json(res,404,{error:'مسیر API پیدا نشد.'});
}

const server=http.createServer(async (req,res)=>{
  let url;
  try {
    const forwardedProto=String(req.headers['x-forwarded-proto']||'').split(',')[0].trim().toLowerCase();
    const protocol=forwardedProto==='https' ? 'https:' : 'http:';
    url=new URL(req.url,`${protocol}//${req.headers.host||'localhost'}`);
  }
  catch { return json(res,400,{error:'آدرس درخواست معتبر نیست.'}); }
  if (url.pathname.startsWith('/api/')) {
    try { return await routeApi(req,res,url); }
    catch(error) { console.error('API error:',error); return json(res,error.status||500,{error:error.status?error.message:'خطای داخلی سرور رخ داد.'}); }
  }
  if (req.method!=='GET' && req.method!=='HEAD') { res.writeHead(405,{'Allow':'GET, HEAD'}); return res.end('Method not allowed'); }
  let pathname;
  try { pathname=decodeURIComponent(url.pathname); } catch { res.writeHead(400); return res.end('Bad request'); }
  if (pathname==='/') pathname='/index.html';
  const privateStaticFiles=new Set(['/server.js','/package.json','/README.md','/README.fa.md','/api.php','/.gitignore']);
  if (privateStaticFiles.has(pathname) || pathname.includes('\0') || pathname.split('/').some(part=>part.startsWith('.')) && pathname!=='/.well-known') { res.writeHead(404); return res.end('Not found'); }
  const filePath=path.resolve(ROOT,`.${pathname}`);
  if (!filePath.startsWith(ROOT+path.sep)) { res.writeHead(403); return res.end('Forbidden'); }
  fs.readFile(filePath,(error,data)=>{
    if(error) { res.writeHead(error.code==='ENOENT'?404:500,{'Content-Type':'text/plain; charset=utf-8'}); return res.end(error.code==='ENOENT'?'404 - File not found':'Server error'); }
    res.writeHead(200,{'Content-Type':MIME[path.extname(filePath).toLowerCase()]||'application/octet-stream','Cache-Control':'no-cache','X-Content-Type-Options':'nosniff','Referrer-Policy':'strict-origin-when-cross-origin'});
    if(req.method==='HEAD')return res.end(); res.end(data);
  });
});

loadDb().then(()=>server.listen(PORT,HOST,()=>console.log(`Dabernaz server listening on ${HOST}:${PORT}`))).catch(error=>{console.error('Startup failed:',error);process.exit(1);});
process.on('SIGINT',()=>{for(const id of drawTimers.keys())stopDrawTimer(id);server.close(()=>process.exit(0));});
process.on('SIGTERM',()=>{for(const id of drawTimers.keys())stopDrawTimer(id);server.close(()=>process.exit(0));});
