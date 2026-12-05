import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";

const root = process.cwd();
const serverPath = path.join(root, "dabernaz_pro", "server.js");
const serverSource = await readFile(serverPath, "utf8");
assert.match(serverSource,
  /if \(advanceWaitingRoom\(current\)\) \{\s*persist\(\)\.catch\([\s\S]*?\);\s*\} else \{[\s\S]*?scheduleRoomRegistration\(current\);\s*\}/,
  "the demo registration timer must re-arm when Node fires the timeout before the persisted deadline");
const dataDir = await mkdtemp(path.join(os.tmpdir(), "dabernaz-demo-room-"));
const registrationWindowMs = 5_000;
let child;
let childOutput = "";

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function freePort() {
  const listener = net.createServer();
  listener.listen(0, "127.0.0.1");
  await once(listener, "listening");
  const { port } = listener.address();
  await new Promise((resolve, reject) => listener.close((error) => error ? reject(error) : resolve()));
  return port;
}

async function waitFor(probe, label, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  while (Date.now() < deadline) {
    try {
      const result = await probe();
      if (result !== null && result !== undefined) return result;
    } catch (error) {
      lastError = error;
    }
    await delay(50);
  }
  throw new Error("Timed out waiting for " + label + (lastError ? ": " + lastError.message : ""));
}

const port = await freePort();
const baseUrl = "http://127.0.0.1:" + port;

try {
  child = spawn(process.execPath, [serverPath], {
    cwd: root,
    env: {
      ...process.env,
      NODE_ENV: "test",
      HOST: "127.0.0.1",
      PORT: String(port),
      DABERNAZ_DATA_DIR: dataDir,
      DABERNAZ_TEST_REGISTRATION_WINDOW_MS: String(registrationWindowMs),
      DABERNAZ_DRAW_INTERVAL_MS: "60000",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.setEncoding("utf8").on("data", (chunk) => { childOutput += chunk; });
  child.stderr.setEncoding("utf8").on("data", (chunk) => { childOutput += chunk; });

  await waitFor(async () => {
    const response = await fetch(baseUrl + "/api/health");
    if (!response.ok) return null;
    const health = await response.json();
    return health.ok ? health : null;
  }, "demo server readiness");

  async function request(pathname, { method = "GET", cookie, body } = {}) {
    const response = await fetch(baseUrl + pathname, {
      method,
      headers: {
        ...(cookie ? { cookie } : {}),
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const data = await response.json().catch(() => ({}));
    return { status: response.status, data, setCookie: response.headers.get("set-cookie") || "" };
  }

  async function register(index) {
    const response = await request("/api/auth/register", {
      method: "POST",
      body: {
        name: "Demo CI " + index,
        email: "demo-room-" + index + "@example.invalid",
        password: "Demo-QA-2026-Password",
      },
    });
    assert.equal(response.status, 200, JSON.stringify(response.data));
    const cookie = response.setCookie.split(";", 1)[0];
    assert.ok(cookie.includes("dabernaz_session="), "registration must return an authenticated session cookie");
    return { cookie };
  }

  // Register before the timer starts so user creation cannot consume the room
  // registration window. 21 unique accounts prove the old 20-player cap is gone.
  const accounts = await Promise.all(Array.from({ length: 21 }, (_, index) => register(index + 1)));
  const first = await request("/api/rooms/room50000/join", {
    method: "POST",
    cookie: accounts[0].cookie,
    body: { cardsCount: 2 },
  });
  assert.equal(first.status, 200, JSON.stringify(first.data));
  const firstDeadline = Number(first.data.room.registrationDeadline);
  const startedAt = Number(first.data.room.registrationStartedAt);
  assert.equal(first.data.room.capacity, null);
  assert.equal(first.data.room.minPlayersToStart, 2);
  assert.equal(first.data.room.maxCardsPerPlayer, 5);
  assert.equal(firstDeadline - startedAt, registrationWindowMs);

  const samePlayerPurchase = await request("/api/rooms/room50000/join", {
    method: "POST",
    cookie: accounts[0].cookie,
    body: { cardsCount: 3 },
  });
  assert.equal(samePlayerPurchase.status, 200, JSON.stringify(samePlayerPurchase.data));
  assert.equal(samePlayerPurchase.data.room.myCards.length, 5);
  assert.equal(Number(samePlayerPurchase.data.room.registrationDeadline), firstDeadline,
    "a second purchase by the same account must not reset or extend the original deadline");

  const sixthCard = await request("/api/rooms/room50000/join", {
    method: "POST",
    cookie: accounts[0].cookie,
    body: { cardsCount: 1 },
  });
  assert.equal(sixthCard.status, 409, "the sixth card for one account must be rejected");

  const otherPlayers = await Promise.all(accounts.slice(1).map((account) =>
    request("/api/rooms/room50000/join", {
      method: "POST",
      cookie: account.cookie,
      body: { cardsCount: 1 },
    })
  ));
  assert.equal(otherPlayers.filter((response) => response.status === 200).length, 20,
    "all remaining accounts must be admitted during the fixed registration window");
  for (const response of otherPlayers) {
    assert.equal(Number(response.data.room.registrationDeadline), firstDeadline,
      "another account's purchase must not extend the first purchase's deadline");
  }
  const uncappedSnapshot = await request("/api/rooms/room50000", { cookie: accounts[0].cookie });
  assert.equal(uncappedSnapshot.status, 200);
  assert.equal(uncappedSnapshot.data.room.capacity, null);
  assert.equal(uncappedSnapshot.data.room.playerCount, 21);
  assert.equal(uncappedSnapshot.data.room.cardCount, 25);
  assert.equal(uncappedSnapshot.data.room.myCards.length, 5);

  const automaticallyStarted = await waitFor(async () => {
    const response = await request("/api/rooms/room50000", { cookie: accounts[0].cookie });
    return response.data.room.status === "playing" ? response.data.room : null;
  }, "automatic start after the registration deadline", 12_000);
  assert.equal(automaticallyStarted.playerCount, 21);
  assert.equal(automaticallyStarted.capacity, null);

  // The legacy prototype is free: it must cancel a sole-player round and make
  // the outcome explicit, but it must not claim any real-money refund occurred.
  const soloFirst = await request("/api/rooms/room10000/join", {
    method: "POST",
    cookie: accounts[0].cookie,
    body: { cardsCount: 2 },
  });
  assert.equal(soloFirst.status, 200, JSON.stringify(soloFirst.data));
  const soloDeadline = Number(soloFirst.data.room.registrationDeadline);
  const soloSecond = await request("/api/rooms/room10000/join", {
    method: "POST",
    cookie: accounts[0].cookie,
    body: { cardsCount: 1 },
  });
  assert.equal(soloSecond.status, 200, JSON.stringify(soloSecond.data));
  assert.equal(soloSecond.data.room.myCards.length, 3);
  assert.equal(Number(soloSecond.data.room.registrationDeadline), soloDeadline,
    "a later same-account purchase must leave the fixed deadline unchanged");

  const cancelled = await waitFor(async () => {
    const response = await request("/api/rooms/room10000", { cookie: accounts[0].cookie });
    return response.data.room.status === "cancelled" ? response.data.room : null;
  }, "automatic cancellation of a one-account round", 12_000);
  assert.equal(cancelled.joined, false);
  assert.equal(cancelled.playerCount, 0);
  assert.equal(cancelled.capacity, null);
  assert.equal(cancelled.refund?.reason, "single_player_round_cancelled");
  assert.equal(Number(cancelled.refund?.cards), 3);
  assert.equal(Number(cancelled.refund?.amount), 0);
  assert.equal(cancelled.refund?.completed, false,
    "the free demo must not claim that real money has been refunded");

  // A request after expiry must start a new round, never join or reopen the
  // cancelled round. This also checks the synchronous API deadline guard.
  const afterTimeout = await request("/api/rooms/room10000/join", {
    method: "POST",
    cookie: accounts[0].cookie,
    body: { cardsCount: 1 },
  });
  assert.equal(afterTimeout.status, 200, JSON.stringify(afterTimeout.data));
  assert.equal(afterTimeout.data.room.status, "waiting");
  assert.equal(afterTimeout.data.room.joined, true);
  assert.ok(Number(afterTimeout.data.room.registrationStartedAt) > soloDeadline,
    "post-timeout purchase must open a new registration window");

  console.log("Dabernaz legacy demo room smoke passed: 21 uncapped players, fixed first-purchase deadline, no extension by same/different accounts, five-card per-account cap, automatic 2+ start, full solo-round cancellation state, free-demo refund honesty, and post-timeout fresh-round admission.");
} finally {
  if (child && child.exitCode === null) {
    child.kill("SIGTERM");
    await Promise.race([once(child, "exit"), delay(3_000)]);
  }
  await rm(dataDir, { recursive: true, force: true });
  if (childOutput && process.env.CI !== "1" && process.env.QUIET_DEMO_ROOM_SMOKE !== "1") {
    process.stdout.write(childOutput.slice(-2_000));
  }
}
