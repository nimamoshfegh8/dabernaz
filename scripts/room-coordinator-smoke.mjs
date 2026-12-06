import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { createServer } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { mkdir, mkdtemp, readFile, readdir, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const root = process.cwd();
const config = "workers/room-coordinator/wrangler.ci.toml";
const database = "dabernaz-local-ci";
const port = Number(process.env.ROOM_COORDINATOR_PORT || 8790);
const baseUrl = `http://127.0.0.1:${port}`;

// Guard the production financial/game constants and the explicit short CI-only
// timer overrides. The Worker allows shortened clocks only in diagnostic mode.
const workerImplementation = await readFile(path.join(root, "workers/room-coordinator/src/index.js"), "utf8");
const ciWorkerConfig = await readFile(config, "utf8");
for (const [label, pattern] of [
  ["150-second production registration window", /const REGISTRATION_WINDOW_MS = 150_000;/],
  ["minimum of two players", /const MIN_PLAYERS = 2;/],
  ["maximum of five cards per player", /const MAX_CARDS_PER_PLAYER = 5;/],
  ["30-second Outbox lease", /const OUTBOX_LEASE_MS = 30_000;/],
  ["twenty maximum Outbox attempts", /const OUTBOX_MAX_ATTEMPTS = 20;/],
]) {
  assert.match(workerImplementation, pattern, "Worker policy mismatch: " + label);
}
assert.doesNotMatch(workerImplementation, /const MAX_PLAYERS_PER_ROUND = 20|ظرفیت ۲۰ بازیکن/,
  "Room registration must not impose the retired twenty-player cap");
assert.match(workerImplementation, /capacity:\s*null/,
  "Room snapshots must expose an uncapped player capacity");
assert.match(ciWorkerConfig, /DABERNAZ_TEST_DIAGNOSTICS = "1"/,
  "Shortened timers must be explicitly restricted to test diagnostics");
const ciRegistrationWindow = Number(
  /DABERNAZ_TEST_REGISTRATION_WINDOW_MS = "([0-9]+)"/.exec(ciWorkerConfig)?.[1]
);
assert.equal(ciRegistrationWindow, 15_000,
  "CI registration window must be 15 seconds while production default remains 150 seconds");
// SQLite, Durable Object storage, WAL, SHM and seed data must stay outside the
// repository workspace and outside every artifact upload path.
const persistRoot = process.env.RUNNER_TEMP || tmpdir();
const persist = await mkdtemp(path.join(persistRoot, "dabernaz-room-do-"));
const tempSql = path.join(persist, "seed.sql");
let worker = null;
let workerLog = "";
let workerExit = null;
let failed = false;

function wrangler(args, options = {}) {
  try {
    return execFileSync("npx", ["wrangler", ...args], {
      cwd: root,
      encoding: "utf8",
      timeout: options.timeout || 30_000,
      maxBuffer: 8 * 1024 * 1024,
      env: { ...process.env, CI: "1", ...options.env },
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (error) {
    const stdout = String(error.stdout || "");
    const stderr = String(error.stderr || "");
    throw new Error(`wrangler ${args.join(" ")} failed\n${stdout}\n${stderr}`);
  }
}

function d1(args) {
  const output = wrangler([
    "d1", "execute", database,
    "--config", config,
    "--local",
    "--persist-to", persist,
    "--yes",
    "--json",
    ...args,
  ]);
  try {
    const parsed = JSON.parse(output.trim());
    const statements = Array.isArray(parsed) ? parsed : [parsed];
    const rows = statements.flatMap((statement) => {
      if (Array.isArray(statement?.results)) return statement.results;
      if (Array.isArray(statement?.result?.results)) return statement.result.results;
      return [];
    });
    const failedStatement = statements.find((statement) => statement?.success === false);
    if (failedStatement) throw new Error(JSON.stringify(failedStatement));
    return rows;
  } catch (error) {
    if (error instanceof SyntaxError) throw new Error(`D1 JSON output could not be parsed: ${output}`);
    throw error;
  }
}

function query(sql) {
  // A local DO alarm and an independent Wrangler D1 CLI process can briefly
  // contend for the same SQLite file. Retry only explicit SQLITE_BUSY/locked
  // failures; all other errors remain immediate failures. The bounded wait
  // avoids flaky test-only races without masking a persistent locking defect.
  const maxAttempts = 8;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      return d1(["--command", sql]);
    } catch (error) {
      const details = String(error?.message || error);
      const isTransientLock = /SQLITE_BUSY|database is locked/i.test(details);
      if (!isTransientLock || attempt === maxAttempts) throw error;
      const waitMs = Math.min(100 * (2 ** (attempt - 1)), 2_000);
      console.warn(
        `[local-d1-smoke] SQLite is busy; retrying local query (${attempt}/${maxAttempts}) after ${waitMs}ms.`
      );
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, waitMs);
    }
  }
  throw new Error("Local D1 query exhausted its bounded SQLite busy retries.");
}

function one(sql) {
  const rows = query(sql);
  assert.ok(rows.length, `Expected one D1 result row for SQL: ${sql}`);
  return rows[0];
}

async function commitThenDropClientResponse(roomId, userId, idempotencyKey, body) {
  let upstreamStatus = null;
  const proxy = createServer((incoming, outgoing) => {
    const chunks = [];
    incoming.on("data", (chunk) => chunks.push(chunk));
    incoming.on("end", async () => {
      try {
        const upstream = await fetch(baseUrl + incoming.url, {
          method: incoming.method,
          headers: {
            "content-type": "application/json",
            "x-dabernaz-user-id": String(userId),
            "idempotency-key": idempotencyKey,
          },
          body: Buffer.concat(chunks),
          signal: AbortSignal.timeout(8_000),
        });
        upstreamStatus = upstream.status;
        await upstream.arrayBuffer();
        outgoing.destroy();
      } catch {
        outgoing.destroy();
      }
    });
    incoming.on("error", () => outgoing.destroy());
  });
  await new Promise((resolve, reject) => {
    proxy.once("error", reject);
    proxy.listen(0, "127.0.0.1", resolve);
  });
  const address = proxy.address();
  assert.ok(address && typeof address === "object", "The local response-loss proxy must bind an ephemeral port");
  let clientObservedDrop = false;
  try {
    const response = await fetch(`http://127.0.0.1:${address.port}/rooms/${roomId}/join`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(8_000),
    });
    await response.arrayBuffer();
  } catch {
    clientObservedDrop = true;
  } finally {
    await new Promise((resolve) => proxy.close(resolve));
  }
  assert.equal(upstreamStatus, 200, "The local Worker must commit successfully before the proxy drops the response");
  assert.equal(clientObservedDrop, true, "The client must observe a dropped response after the successful commit");
}

async function listFilesRecursively(directory) {
  const files = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const fullPath = path.join(directory, entry.name);
    if (entry.isDirectory()) files.push(...await listFilesRecursively(fullPath));
    else if (entry.isFile()) files.push(fullPath);
  }
  return files;
}

async function verifyLocalD1Integrity() {
  const files = await listFilesRecursively(persist);
  const databases = files.filter((file) =>
    file.endsWith(".sqlite") &&
    file.includes(`${path.sep}d1${path.sep}miniflare-D1DatabaseObject${path.sep}`) &&
    path.basename(file) !== "metadata.sqlite"
  );
  assert.equal(databases.length, 1, "Exactly one isolated local D1 SQLite database must exist");
  const db = new DatabaseSync(databases[0], { readOnly: true });
  try {
    const integrity = db.prepare("PRAGMA integrity_check").all();
    assert.equal(integrity.length, 1, "SQLite integrity_check must return exactly one row");
    assert.equal(String(integrity[0].integrity_check), "ok",
      "The isolated local D1 SQLite integrity check must pass");
    const foreignKeys = db.prepare("PRAGMA foreign_key_check").all();
    assert.equal(foreignKeys.length, 0, "The isolated local D1 must have no foreign-key violations");
    // node:sqlite returns null-prototype row objects; normalize those before
    // strict structural assertions so the integrity gate checks values, not prototypes.
    const legacyCapacity = db.prepare("PRAGMA table_info(game_rooms)").all().find((row) => row.name === "capacity");
    assert.ok(legacyCapacity, "Legacy game_rooms capacity column must remain present");
    assert.equal(Number(legacyCapacity.notnull), 0, "Legacy game_rooms capacity must be nullable");
    assert.equal(legacyCapacity.dflt_value, null, "Legacy game_rooms capacity must have no fixed default");
    const legacyRoom = db.prepare("SELECT id,name,entry_fee,capacity,status FROM game_rooms WHERE id=710001").get();
    assert.equal(legacyRoom?.capacity, null, "Migration 0005 must preserve the fixture row but clear its obsolete capacity");
    const migrations = db.prepare("SELECT version,name FROM schema_migrations ORDER BY version").all()
      .map((row) => ({ version: Number(row.version), name: String(row.name) }));
    assert.deepEqual(migrations, [
      { version: 0, name: "core_schema" },
      { version: 1, name: "room_rounds_financial_queue" },
      { version: 2, name: "wallet_request_idempotency" },
      { version: 3, name: "tournament_entry_idempotency" },
      { version: 4, name: "transaction_round_link" },
      { version: 5, name: "legacy_game_room_capacity_unbounded" },
    ], "The local database must contain schema versions 0 through 5 exactly once");
    console.log(JSON.stringify({
      localDatabase: "dabernaz-local-ci",
      schema: "v5",
      integrityCheck: "ok",
      foreignKeyViolations: 0,
      migrations: migrations.map((row) => row.name),
      databaseBytes: (await stat(databases[0])).size,
    }));
  } finally {
    db.close();
  }
}

function startWorker() {
  workerLog = "";
  workerExit = null;
  worker = spawn("npx", [
    "wrangler", "dev",
    "--config", config,
    "--ip", "127.0.0.1",
    "--port", String(port),
    "--persist-to", persist,
  ], {
    cwd: root,
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, CI: "1" },
  });
  worker.stdout.on("data", (chunk) => { workerLog = (workerLog + chunk.toString()).slice(-20_000); });
  worker.stderr.on("data", (chunk) => { workerLog = (workerLog + chunk.toString()).slice(-20_000); });
  worker.once("exit", (code, signal) => {
    workerExit = { code, signal };
    if (!failed && signal !== "SIGTERM") {
      console.error("Local Worker exited unexpectedly:", code, signal, workerLog);
    }
  });
  return worker;
}

async function stopWorker() {
  if (!worker || worker.exitCode !== null) return;
  const current = worker;
  try { process.kill(-current.pid, "SIGTERM"); }
  catch { current.kill("SIGTERM"); }
  await Promise.race([
    new Promise((resolve) => current.once("exit", resolve)),
    delay(5_000),
  ]);
  if (current.exitCode === null) {
    try { process.kill(-current.pid, "SIGKILL"); } catch { current.kill("SIGKILL"); }
    await delay(250);
  }
  worker = null;
}

async function waitForServer() {
  const deadline = Date.now() + 60_000;
  let lastError = null;
  while (Date.now() < deadline) {
    if (!worker || worker.exitCode !== null) {
      throw new Error(`Local Worker stopped before becoming ready.\n${workerLog}`);
    }
    try {
      const response = await fetch(baseUrl + "/rooms/room5000", { signal: AbortSignal.timeout(3_000) });
      if (response.ok) return;
      lastError = new Error(`Worker returned HTTP ${response.status}`);
    } catch (error) {
      lastError = error;
    }
    await delay(300);
  }
  throw new Error(`Local Worker did not become ready: ${lastError}\n${workerLog}`);
}

async function assertWorkerHealth() {
  const response = await fetch(baseUrl + "/health", { signal: AbortSignal.timeout(5_000) });
  const data = await response.json().catch(() => ({}));
  assert.equal(response.status, 200, "Worker health must confirm the D1 and Durable Object bindings: " + JSON.stringify(data));
  assert.equal(data.ready, true);
  assert.equal(data.schema, "v5");
  assert.equal(data.transactionRoundLink, true);
  assert.equal(data.durableObject?.ready, true);
}

async function requestRoom(roomId, options = {}) {
  const headers = new Headers(options.headers || {});
  if (options.userId) headers.set("x-dabernaz-user-id", String(options.userId));
  if (options.idempotencyKey) headers.set("Idempotency-Key", options.idempotencyKey);
  if (options.body !== undefined) headers.set("content-type", "application/json");
  const url = baseUrl + `/rooms/${roomId}` + (options.action ? `/${options.action}` : "");
  let response = null;
  let lastError = null;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      response = await fetch(url, {
        method: options.method || "GET",
        headers,
        body: options.body === undefined ? undefined : JSON.stringify(options.body),
        signal: AbortSignal.timeout(5_000),
      });
      break;
    } catch (error) {
      lastError = error;
      if (attempt < 2) await delay(200 * (attempt + 1));
    }
  }
  if (!response) {
    throw new Error(`Local Worker request failed after retries (exit=${JSON.stringify(workerExit)}): ${lastError}; logs: ${workerLog.slice(-4000)}`);
  }
  const data = await response.json().catch(() => ({}));
  return { status: response.status, data };
}

async function waitForSnapshot(roomId, userId, predicate, timeoutMs = 45_000) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    const response = await requestRoom(roomId, { userId });
    assert.equal(response.status, 200, JSON.stringify(response.data));
    last = response.data.room;
    if (predicate(last)) return last;
    await delay(180);
  }
  throw new Error(`Timed out waiting for ${roomId} snapshot. Last state: ${JSON.stringify(last)}`);
}

async function waitFor(probe, label, timeoutMs = 30_000, intervalMs = 250) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const result = await probe();
    if (result !== null && result !== undefined) return result;
    await delay(intervalMs);
  }
  throw new Error(`Timed out waiting for ${label}.`);
}

function assertValidCard(card) {
  assert.equal(card.length, 3, "Bingo card must have three rows");
  let count = 0;
  for (const row of card) {
    assert.equal(row.length, 9);
    const values = row.filter(Number.isInteger);
    assert.equal(values.length, 5, "Each card row must contain five numbers");
    count += values.length;
    assert.ok(values.every((value) => value >= 1 && value <= 90));
  }
  assert.equal(count, 15, "Each card must contain fifteen numbers");
  for (let col = 0; col < 9; col += 1) {
    const values = card.map((row) => row[col]).filter(Number.isInteger);
    assert.ok(values.length >= 1 && values.length <= 3);
    const min = col === 0 ? 1 : col * 10;
    const max = col === 8 ? 90 : col * 10 + 9;
    assert.ok(values.every((value) => value >= min && value <= max));
    assert.deepEqual(values, [...values].sort((a, b) => a - b));
  }
}

async function applyLocalMigrationsAndSeed() {
  wrangler(["d1", "execute", database, "--config", config, "--local", "--persist-to", persist,
    "--yes", "--file", "migrations/0000_core_schema.sql"]);
  for (const migration of [
    "migrations/0001_room_rounds_financial_queue.sql",
    "migrations/0002_wallet_request_idempotency.sql",
    "migrations/0003_tournament_entry_idempotency.sql",
    "migrations/0004_transaction_round_link.sql",
  ]) {
    wrangler(["d1", "execute", database, "--config", config, "--local", "--persist-to", persist,
      "--yes", "--file", migration]);
  }
  // Simulate an existing legacy row at v4, then prove migration 0005 clears its
  // obsolete cap without losing the row or its descriptive fields.
  d1(["--command", "INSERT INTO game_rooms(id,name,entry_fee,capacity,status,created_at) VALUES(710001,'legacy-capacity-fixture',5000,20,'waiting','2026-12-06T00:00:00Z')"]);
  wrangler(["d1", "execute", database, "--config", config, "--local", "--persist-to", persist, "--yes", "--file", "migrations/0005_legacy_game_room_capacity_unbounded.sql"]);
  const legacyRoom = one("SELECT id,name,entry_fee,capacity,status FROM game_rooms WHERE id=710001");
  assert.equal(Number(legacyRoom.id), 710001);
  assert.equal(legacyRoom.name, "legacy-capacity-fixture");
  assert.equal(Number(legacyRoom.entry_fee), 5000);
  assert.equal(legacyRoom.capacity, null, "Migration 0005 must clear the retired fixed legacy capacity");
  assert.equal(legacyRoom.status, "waiting");
  const legacyRoomSchema = one("SELECT sql FROM sqlite_master WHERE type='table' AND name='game_rooms'").sql;
  assert.match(legacyRoomSchema, /capacity INTEGER,/, "Legacy room capacity must remain nullable/unbounded");
  assert.doesNotMatch(legacyRoomSchema, /capacity INTEGER NOT NULL DEFAULT 20/, "Legacy room schema must not contain a fixed 20-player default");
  const seed = [
    ...Array.from({ length: 64 }, (_, index) => {
      const id = 910001 + index;
      const n = index + 1;
      return `INSERT INTO users(id,username,password_hash,balance,bingo_coins,created_at,email,member_id,games_played,wins,points) VALUES(${id},'ci-room-user-${n}','test-only-not-a-real-credential',1000000,500,'2026-11-17T00:00:00.000Z','room-user-${n}@example.invalid','CIROOM${n}',0,0,0);`;
    }),
  ].join("\n");
  const { writeFile } = await import("node:fs/promises");
  await writeFile(tempSql, seed, "utf8");
  wrangler(["d1", "execute", database, "--config", config, "--local", "--persist-to", persist,
    "--yes", "--file", tempSql]);
  const users = one("SELECT COUNT(*) AS count FROM users WHERE id BETWEEN 910001 AND 910064");
  assert.equal(Number(users.count), 64, "Sixty-four isolated synthetic test users must be seeded");
  const schema = one("SELECT MAX(version) AS version FROM schema_migrations");
  assert.equal(Number(schema.version), 5, "All five versioned D1 migrations must be applied locally");
}

async function main() {
  await mkdir(persist, { recursive: true });
  await applyLocalMigrationsAndSeed();

  startWorker();
  await waitForServer();
  await assertWorkerHealth();

  const invalidSixBefore = Number(one("SELECT balance FROM users WHERE id=910022").balance);
  const invalidSix = await requestRoom("room10000", {
    method: "POST", action: "join", userId: 910022, idempotencyKey: "six-cards-in-one-request-0001",
    body: { cardsCount: 6, purchaseConfirmed: true },
  });
  assert.equal(invalidSix.status, 400, "A request for more than five cards must be rejected, not silently clamped");
  assert.equal(Number(one("SELECT balance FROM users WHERE id=910022").balance), invalidSixBefore,
    "An invalid six-card request must not debit the user");

  // GET must not create an empty round, change status, refund, draw, or write state.
  const before = Number(one("SELECT COUNT(*) AS count FROM room_rounds").count);
  const empty = await requestRoom("room5000");
  assert.equal(empty.status, 200);
  assert.equal(empty.data.room.status, "waiting");
  const after = Number(one("SELECT COUNT(*) AS count FROM room_rounds").count);
  assert.equal(after, before, "GET must be strictly read-only");

  // Requests without server-derived identity must never debit a wallet.
  const noIdentity = await requestRoom("room5000", {
    method: "POST", action: "join", idempotencyKey: "no-identity-test-0001",
    body: { cardsCount: 1, purchaseConfirmed: true },
  });
  assert.equal(noIdentity.status, 401);

  // Insufficient balance must be a strict no-op across every financial and room table.
  const insufficientUserId = 910030;
  query("UPDATE users SET balance=9999 WHERE id=" + insufficientUserId);
  const insufficientBefore = {
    balance: Number(one("SELECT balance FROM users WHERE id=" + insufficientUserId).balance),
    rounds: Number(one("SELECT COUNT(*) AS count FROM room_rounds WHERE room_id='room10000'").count),
    purchases: Number(one("SELECT COUNT(*) AS count FROM room_purchases WHERE user_id=" + insufficientUserId).count),
    players: Number(one("SELECT COUNT(*) AS count FROM room_round_players WHERE user_id=" + insufficientUserId).count),
    cards: Number(one("SELECT COUNT(*) AS count FROM room_cards WHERE user_id=" + insufficientUserId).count),
    transactions: Number(one("SELECT COUNT(*) AS count FROM transactions WHERE user_id=" + insufficientUserId + " AND type='room_entry'").count),
    ledger: Number(one("SELECT COUNT(*) AS count FROM financial_ledger WHERE user_id=" + insufficientUserId + " AND operation='room_purchase'").count),
    outbox: Number(one("SELECT COUNT(*) AS count FROM room_outbox WHERE room_id='room10000' AND event_type='room.purchase.created'").count),
  };
  const insufficientResponse = await requestRoom("room10000", {
    method: "POST", action: "join", userId: insufficientUserId,
    idempotencyKey: "insufficient-balance-room-entry-0001",
    body: { cardsCount: 1, purchaseConfirmed: true },
  });
  assert.equal(insufficientResponse.status, 409, "Insufficient balance must return HTTP 409");
  assert.equal(Number(one("SELECT balance FROM users WHERE id=" + insufficientUserId).balance), insufficientBefore.balance);
  for (const [label, sql, before] of [
    ["rounds", "SELECT COUNT(*) AS count FROM room_rounds WHERE room_id='room10000'", insufficientBefore.rounds],
    ["purchases", "SELECT COUNT(*) AS count FROM room_purchases WHERE user_id=" + insufficientUserId, insufficientBefore.purchases],
    ["players", "SELECT COUNT(*) AS count FROM room_round_players WHERE user_id=" + insufficientUserId, insufficientBefore.players],
    ["cards", "SELECT COUNT(*) AS count FROM room_cards WHERE user_id=" + insufficientUserId, insufficientBefore.cards],
    ["entry transactions", "SELECT COUNT(*) AS count FROM transactions WHERE user_id=" + insufficientUserId + " AND type='room_entry'", insufficientBefore.transactions],
    ["purchase ledger", "SELECT COUNT(*) AS count FROM financial_ledger WHERE user_id=" + insufficientUserId + " AND operation='room_purchase'", insufficientBefore.ledger],
    ["purchase outbox", "SELECT COUNT(*) AS count FROM room_outbox WHERE room_id='room10000' AND event_type='room.purchase.created'", insufficientBefore.outbox],
  ]) {
    assert.equal(Number(one(sql).count), before, "Insufficient balance must not write " + label);
  }

  // Inject a late room_entry insert failure. D1.batch must roll back the debit,
  // round, purchase, player, cards, ledger, and outbox as one atomic unit.
  const rollbackUserId = 910028;
  const rollbackKey = "room-entry-trigger-rollback-0001";
  const rollbackBefore = {
    balance: Number(one("SELECT balance FROM users WHERE id=" + rollbackUserId).balance),
    rounds: Number(one("SELECT COUNT(*) AS count FROM room_rounds WHERE room_id='room20000'").count),
    purchases: Number(one("SELECT COUNT(*) AS count FROM room_purchases WHERE user_id=" + rollbackUserId).count),
    players: Number(one("SELECT COUNT(*) AS count FROM room_round_players WHERE user_id=" + rollbackUserId).count),
    cards: Number(one("SELECT COUNT(*) AS count FROM room_cards WHERE user_id=" + rollbackUserId).count),
    transactions: Number(one("SELECT COUNT(*) AS count FROM transactions WHERE user_id=" + rollbackUserId + " AND type='room_entry'").count),
    ledger: Number(one("SELECT COUNT(*) AS count FROM financial_ledger WHERE user_id=" + rollbackUserId + " AND operation='room_purchase'").count),
    outbox: Number(one("SELECT COUNT(*) AS count FROM room_outbox WHERE room_id='room20000' AND event_type='room.purchase.created'").count),
  };
  query(
    "CREATE TRIGGER ci_fail_room_entry BEFORE INSERT ON transactions " +
    "WHEN NEW.type='room_entry' AND NEW.user_id=" + rollbackUserId + " " +
    "BEGIN SELECT RAISE(ABORT,'ci_room_entry_fault'); END"
  );
  let entryFault;
  try {
    entryFault = await requestRoom("room20000", {
      method: "POST", action: "join", userId: rollbackUserId, idempotencyKey: rollbackKey,
      body: { cardsCount: 1, purchaseConfirmed: true },
    });
  } finally {
    query("DROP TRIGGER IF EXISTS ci_fail_room_entry");
  }
  assert.equal(entryFault.status, 500, "Injected room_entry failure must surface as HTTP 500");
  assert.equal(Number(one("SELECT balance FROM users WHERE id=" + rollbackUserId).balance), rollbackBefore.balance,
    "The failed atomic purchase must restore the exact original balance");
  for (const [label, sql, before] of [
    ["rounds", "SELECT COUNT(*) AS count FROM room_rounds WHERE room_id='room20000'", rollbackBefore.rounds],
    ["purchases", "SELECT COUNT(*) AS count FROM room_purchases WHERE user_id=" + rollbackUserId, rollbackBefore.purchases],
    ["players", "SELECT COUNT(*) AS count FROM room_round_players WHERE user_id=" + rollbackUserId, rollbackBefore.players],
    ["cards", "SELECT COUNT(*) AS count FROM room_cards WHERE user_id=" + rollbackUserId, rollbackBefore.cards],
    ["entry transactions", "SELECT COUNT(*) AS count FROM transactions WHERE user_id=" + rollbackUserId + " AND type='room_entry'", rollbackBefore.transactions],
    ["purchase ledger", "SELECT COUNT(*) AS count FROM financial_ledger WHERE user_id=" + rollbackUserId + " AND operation='room_purchase'", rollbackBefore.ledger],
    ["purchase outbox", "SELECT COUNT(*) AS count FROM room_outbox WHERE room_id='room20000' AND event_type='room.purchase.created'", rollbackBefore.outbox],
  ]) {
    assert.equal(Number(one(sql).count), before, "D1 rollback must remove failed " + label);
  }

  // After removing the trigger, the exact same idempotency key must be retryable.
  const rollbackRetry = await requestRoom("room20000", {
    method: "POST", action: "join", userId: rollbackUserId, idempotencyKey: rollbackKey,
    body: { cardsCount: 1, purchaseConfirmed: true },
  });
  assert.equal(rollbackRetry.status, 200, JSON.stringify(rollbackRetry.data));
  assert.equal(Number(one("SELECT balance FROM users WHERE id=" + rollbackUserId).balance), rollbackBefore.balance - 20_000);
  assert.equal(Number(one("SELECT COUNT(*) AS count FROM room_purchases WHERE user_id=" + rollbackUserId + " AND idempotency_key='" + rollbackKey + "'").count), 1);
  assert.equal(Number(one("SELECT COUNT(*) AS count FROM transactions WHERE user_id=" + rollbackUserId + " AND type='room_entry'").count), rollbackBefore.transactions + 1);
  assert.equal(Number(one("SELECT COUNT(*) AS count FROM financial_ledger WHERE user_id=" + rollbackUserId + " AND operation='room_purchase'").count), rollbackBefore.ledger + 1);

  // This room is a long-running idempotency/concurrency fixture, not a timer
  // acceptance test. Preserve the verified first-purchase deadline separately
  // in room5000, then extend only this isolated fixture so the 15-second CI
  // timer cannot expire it while later SQL fault-injection checks are running.
  const idempotencyRoundId = String(rollbackRetry.data.purchase.roundId);
  const immutableDeadlineBeforeFixture = Number(one(
    "SELECT registration_deadline FROM room_rounds WHERE id='" + idempotencyRoundId + "'"
  ).registration_deadline);
  assert.ok(immutableDeadlineBeforeFixture > 0);
  const idempotencyFixtureDeadline = Date.now() + 300_000;
  query("UPDATE room_rounds SET registration_deadline=" + idempotencyFixtureDeadline +
    " WHERE id='" + idempotencyRoundId + "' AND status='registration_open'");
  assert.equal(Number(one("SELECT registration_deadline FROM room_rounds WHERE id='" + idempotencyRoundId + "'").registration_deadline),
    idempotencyFixtureDeadline, "Long-running idempotency fixture must remain open for its isolated tests");

  // Add a second synthetic player before testing a second intent. This keeps the
  // room eligible to proceed instead of allowing a one-player expiry to race the
  // wallet replay assertions.
  const idempotencyAnchor = await requestRoom("room20000", {
    method: "POST", action: "join", userId: 910029,
    idempotencyKey: "room-entry-idempotency-anchor-0001",
    body: { cardsCount: 1, purchaseConfirmed: true },
  });
  assert.equal(idempotencyAnchor.status, 200, JSON.stringify(idempotencyAnchor.data));
  assert.equal(Number(one("SELECT registration_deadline FROM room_rounds WHERE id='" + idempotencyRoundId + "'").registration_deadline),
    idempotencyFixtureDeadline, "Additional player purchase must not extend the fixed fixture deadline");

  // A different idempotency key is a new intent, not a replay of the prior purchase.
  const secondIntentBefore = Number(one("SELECT balance FROM users WHERE id=" + rollbackUserId).balance);
  const secondIntentKey = "room-entry-distinct-key-0001";
  const secondIntent = await requestRoom("room20000", {
    method: "POST", action: "join", userId: rollbackUserId, idempotencyKey: secondIntentKey,
    body: { cardsCount: 1, purchaseConfirmed: true },
  });
  assert.equal(secondIntent.status, 200, JSON.stringify(secondIntent.data));
  assert.equal(secondIntent.data.purchase.roundId, idempotencyAnchor.data.purchase.roundId,
    "The distinct-key purchase must join the same two-player round as the anchor");
  assert.notEqual(secondIntent.data.purchase.replayed, true);
  assert.equal(Number(one("SELECT balance FROM users WHERE id=" + rollbackUserId).balance), secondIntentBefore - 20_000);
  assert.equal(Number(one("SELECT COUNT(*) AS count FROM room_purchases WHERE user_id=" + rollbackUserId + " AND room_id='room20000'").count), 2);
  assert.equal(Number(one("SELECT COUNT(*) AS count FROM transactions WHERE user_id=" + rollbackUserId + " AND type='room_entry'").count), rollbackBefore.transactions + 2);
  assert.equal(Number(one("SELECT COUNT(*) AS count FROM financial_ledger WHERE user_id=" + rollbackUserId + " AND operation='room_purchase'").count), rollbackBefore.ledger + 2);

  const secondIntentPurchaseCount = Number(one(
    "SELECT COUNT(*) AS count FROM room_purchases WHERE user_id=" + rollbackUserId + " AND room_id='room20000'"
  ).count);
  const secondIntentEntryCount = Number(one(
    "SELECT COUNT(*) AS count FROM transactions WHERE user_id=" + rollbackUserId + " AND type='room_entry'"
  ).count);
  const secondIntentLedger = one(
    "SELECT COUNT(*) AS count,SUM(amount) AS total FROM financial_ledger WHERE user_id=" + rollbackUserId + " AND operation='room_purchase'"
  );

  const secondIntentReplay = await requestRoom("room20000", {
    method: "POST", action: "join", userId: rollbackUserId, idempotencyKey: secondIntentKey,
    body: { cardsCount: 1, purchaseConfirmed: true },
  });
  assert.equal(secondIntentReplay.status, 200);
  assert.equal(secondIntentReplay.data.purchase.replayed, true,
    "The second distinct idempotency key must replay only its own purchase");
  assert.equal(secondIntentReplay.data.purchase.id, secondIntent.data.purchase.id,
    "A repeated idempotency key must return the original purchase ID");
  assert.equal(secondIntentReplay.data.purchase.roundId, secondIntent.data.purchase.roundId);
  assert.equal(Number(one(
    "SELECT COUNT(*) AS count FROM room_purchases WHERE user_id=" + rollbackUserId + " AND room_id='room20000'"
  ).count), secondIntentPurchaseCount, "A replay must not insert a second purchase row");
  assert.equal(Number(one(
    "SELECT COUNT(*) AS count FROM transactions WHERE user_id=" + rollbackUserId + " AND type='room_entry'"
  ).count), secondIntentEntryCount, "A replay must not debit the wallet a second time");
  const secondIntentLedgerAfterReplay = one(
    "SELECT COUNT(*) AS count,SUM(amount) AS total FROM financial_ledger WHERE user_id=" + rollbackUserId + " AND operation='room_purchase'"
  );
  assert.equal(Number(secondIntentLedgerAfterReplay.count), Number(secondIntentLedger.count));
  assert.equal(Number(secondIntentLedgerAfterReplay.total), Number(secondIntentLedger.total),
    "A replay must not append another room_purchase ledger entry");

  // Two different idempotency keys from the same account race to add three
  // cards each. The atomic D1 guard must admit only one request so the account
  // cannot exceed the five-card per-round maximum under concurrency.
  const concurrentCardUserId = 910031;
  const concurrentCardBalance = Number(one("SELECT balance FROM users WHERE id=" + concurrentCardUserId).balance);
  const concurrentCardPurchases = await Promise.all([
    requestRoom("room20000", {
      method:"POST",action:"join",userId:concurrentCardUserId,idempotencyKey:"concurrent-card-limit-a-0001",
      body:{cardsCount:3,purchaseConfirmed:true}
    }),
    requestRoom("room20000", {
      method:"POST",action:"join",userId:concurrentCardUserId,idempotencyKey:"concurrent-card-limit-b-0001",
      body:{cardsCount:3,purchaseConfirmed:true}
    }),
  ]);
  assert.deepEqual(concurrentCardPurchases.map(item=>item.status).sort(),[200,409],
    "Concurrent independent purchases must not bypass the five-card account limit");
  assert.equal(Number(one("SELECT balance FROM users WHERE id=" + concurrentCardUserId).balance),concurrentCardBalance-60_000,
    "The losing concurrent card-limit request must not debit the wallet");
  assert.equal(Number(one("SELECT COUNT(*) AS count FROM room_purchases WHERE user_id=" + concurrentCardUserId + " AND room_id='room20000'").count),1);
  assert.equal(Number(one("SELECT COUNT(*) AS count FROM room_cards WHERE user_id=" + concurrentCardUserId + " AND room_id='room20000'").count),3);
  assert.equal(Number(one("SELECT COUNT(*) AS count FROM financial_ledger WHERE user_id=" + concurrentCardUserId + " AND operation='room_purchase'").count),1);

  // Two independent purchase intents race for a wallet that can fund exactly
  // one card. Exactly one may commit; the other must receive HTTP 409, leaving
  // one debit, one purchase, one ledger row and no negative balance.
  const concurrentBalanceUserId = 910030;
  query("UPDATE users SET balance=20000 WHERE id=" + concurrentBalanceUserId);
  const concurrentBalanceBefore = Number(one("SELECT balance FROM users WHERE id=" + concurrentBalanceUserId).balance);
  const concurrentBalanceRequests = await Promise.all([
    requestRoom("room20000", {
      method: "POST", action: "join", userId: concurrentBalanceUserId,
      idempotencyKey: "concurrent-balance-intent-a-0001",
      body: { cardsCount: 1, purchaseConfirmed: true },
    }),
    requestRoom("room20000", {
      method: "POST", action: "join", userId: concurrentBalanceUserId,
      idempotencyKey: "concurrent-balance-intent-b-0001",
      body: { cardsCount: 1, purchaseConfirmed: true },
    }),
  ]);
  assert.deepEqual(concurrentBalanceRequests.map(x => x.status).sort(), [200, 409],
    "Two simultaneous independent purchase intents may consume only the one affordable card");
  assert.equal(Number(one("SELECT balance FROM users WHERE id=" + concurrentBalanceUserId).balance), 0,
    "Concurrent purchases must never overdraw a wallet");
  assert.equal(Number(one("SELECT COUNT(*) AS count FROM room_purchases WHERE user_id=" + concurrentBalanceUserId).count), 1);
  assert.equal(Number(one("SELECT COUNT(*) AS count FROM transactions WHERE user_id=" + concurrentBalanceUserId + " AND type='room_entry'").count), 1);
  assert.equal(Number(one("SELECT COUNT(*) AS count FROM financial_ledger WHERE user_id=" + concurrentBalanceUserId + " AND operation='room_purchase'").count), 1);
  assert.equal(Number(one("SELECT COUNT(*) AS count FROM room_purchases WHERE user_id=" + concurrentBalanceUserId + " AND amount=20000").count), 1);
  assert.equal(Number(one("SELECT COUNT(*) AS count FROM room_purchases WHERE user_id=" + concurrentBalanceUserId + " AND idempotency_key IN ('concurrent-balance-intent-a-0001','concurrent-balance-intent-b-0001')").count), 1);

  // Thirty unique accounts must join concurrently: the retired 20-player cap is forbidden.
  const uncappedPlayerCount = 30;
  const uncappedBalances = new Map(Array.from({ length: uncappedPlayerCount }, (_, offset) => {
    const userId = 910033 + offset;
    return [userId, Number(one("SELECT balance FROM users WHERE id=" + userId).balance)];
  }));
  const uncappedRequests = await Promise.all(Array.from({ length: uncappedPlayerCount }, (_, offset) => {
    const index = offset + 1;
    return requestRoom("room50000", {
      method: "POST", action: "join", userId: 910032 + index,
      idempotencyKey: "uncapped-user-" + String(index).padStart(2, "0") + "-room50000",
      body: { cardsCount: 1, purchaseConfirmed: true },
    });
  }));
  assert.deepEqual(uncappedRequests.map((item) => item.status), Array(uncappedPlayerCount).fill(200),
    "Thirty concurrent unique accounts must all join one uncapped registration round");
  const uncappedRound = one("SELECT id,status FROM room_rounds WHERE room_id='room50000' ORDER BY sequence DESC LIMIT 1");
  assert.equal(uncappedRound.status, "registration_open");
  assert.equal(Number(one("SELECT COUNT(*) AS count FROM room_round_players WHERE round_id='" + uncappedRound.id + "'").count), uncappedPlayerCount);
  assert.equal(Number(one("SELECT COUNT(*) AS count FROM room_purchases WHERE round_id='" + uncappedRound.id + "'").count), uncappedPlayerCount);
  const uncappedWindow = one("SELECT registration_started_at,registration_deadline FROM room_rounds WHERE id='" + uncappedRound.id + "'");
  assert.equal(Number(uncappedWindow.registration_deadline) - Number(uncappedWindow.registration_started_at), ciRegistrationWindow,
    "An uncapped round must retain the exact fixed first-purchase registration window");
  // The shortened CI deadline has now been proven. Extend only this fixture so
  // slow per-account D1 balance assertions cannot race the scheduled alarm and
  // award a legitimate line prize while the test is still checking raw debits.
  const uncappedFixtureDeadline = Date.now() + 300_000;
  query("UPDATE room_rounds SET registration_deadline=" + uncappedFixtureDeadline +
    " WHERE id='" + uncappedRound.id + "' AND status='registration_open'");
  assert.equal(Number(one("SELECT registration_deadline FROM room_rounds WHERE id='" + uncappedRound.id + "'").registration_deadline),
    uncappedFixtureDeadline, "The uncapped financial fixture must remain open during its balance assertions");
  const uncappedSnapshot = await requestRoom("room50000", { userId: 910033 });
  assert.equal(uncappedSnapshot.status, 200);
  assert.equal(uncappedSnapshot.data.room.capacity, null);
  assert.equal(uncappedSnapshot.data.room.playerCount, uncappedPlayerCount,
    "The public lobby must count 30 distinct accounts, not cards or requests");
  assert.equal(uncappedSnapshot.data.room.cardCount, uncappedPlayerCount);
  for (const [userId, balance] of uncappedBalances) {
    assert.equal(Number(one("SELECT balance FROM users WHERE id=" + userId).balance), balance - 50_000);
  }
  assert.equal((await requestRoom("room50000", { userId: 910001 })).data.room.capacity, null);

  // GET action URLs are invalid and must not initialize or mutate DO state.
  const invalidGetBefore = one("SELECT COUNT(*) AS count FROM room_rounds WHERE room_id='room20000'");
  const invalidJoinGet = await requestRoom("room20000", { method: "GET", action: "join", userId: 910001 });
  const invalidReconcileGet = await requestRoom("room20000", { method: "GET", action: "reconcile", userId: 910001 });
  assert.equal(invalidJoinGet.status, 405);
  assert.equal(invalidReconcileGet.status, 405);
  assert.equal(Number(one("SELECT COUNT(*) AS count FROM room_rounds WHERE room_id='room20000'").count), Number(invalidGetBefore.count));

  // A sole player may make more than one purchase; every purchase must be refunded in full exactly once.
  const soloUserId = 910022;
  const soloBalanceBefore = Number(one("SELECT balance FROM users WHERE id=" + soloUserId).balance);
  const soloFirst = await requestRoom("room10000", {
    method:"POST",action:"join",userId:soloUserId,idempotencyKey:"solo-round-first-purchase-0001",
    body:{cardsCount:2,purchaseConfirmed:true}
  });
  assert.equal(soloFirst.status,200,JSON.stringify(soloFirst.data));
  const soloRoundId = String(soloFirst.data.purchase.roundId);
  assert.equal(Number(soloFirst.data.purchase.amount),20_000);
  const firstDeadline = Number(one("SELECT registration_deadline FROM room_rounds WHERE id='" + soloRoundId + "'").registration_deadline);
  const soloSecond = await requestRoom("room10000", {
    method:"POST",action:"join",userId:soloUserId,idempotencyKey:"solo-round-second-purchase-0001",
    body:{cardsCount:1,purchaseConfirmed:true}
  });
  assert.equal(soloSecond.status,200,JSON.stringify(soloSecond.data));
  assert.equal(String(soloSecond.data.purchase.roundId),soloRoundId);
  assert.equal(Number(soloSecond.data.purchase.amount),10_000);
  assert.equal(Number(one("SELECT registration_deadline FROM room_rounds WHERE id='" + soloRoundId + "'").registration_deadline),firstDeadline,
    "The second purchase must not extend or restart the first purchase's deadline");
  assert.equal(Number(one("SELECT COUNT(*) AS count FROM room_purchases WHERE round_id='" + soloRoundId + "'").count),2);

  query("CREATE TRIGGER ci_fail_room_refund BEFORE INSERT ON room_refunds WHEN NEW.round_id='" + soloRoundId + "' BEGIN SELECT RAISE(ABORT,'ci_room_refund_fault'); END");
  query("UPDATE room_rounds SET registration_deadline=0 WHERE id='" + soloRoundId + "' AND status='registration_open'");
  try {
    const failure=await requestRoom("room10000",{method:"POST",action:"reconcile"});
    assert.equal(failure.status,500);
    assert.equal(Number(one("SELECT balance FROM users WHERE id=" + soloUserId).balance),soloBalanceBefore-30_000);
    assert.equal(Number(one("SELECT COUNT(*) AS count FROM room_refunds WHERE round_id='" + soloRoundId + "'").count),0);
  } finally { query("DROP TRIGGER IF EXISTS ci_fail_room_refund"); }
  const repairs=await Promise.all(Array.from({length:10},()=>requestRoom("room10000",{method:"POST",action:"reconcile"})));
  assert.deepEqual(repairs.map(x=>x.status),Array(10).fill(200));
  const repairedSoloSnapshot = await waitForSnapshot("room10000",soloUserId,
    room=>room.status==="cancelled" && room.currentRoundStatus==="refunded" && room.refund?.completed===true,10_000);
  assert.equal(repairedSoloSnapshot.joined,false,
    "A refunded/cancelled round must no longer report the former player as joined");
  assert.equal(Number(repairedSoloSnapshot.refund.amount),30_000);
  assert.equal(Number(repairedSoloSnapshot.refund.purchaseCount),2);
  assert.equal(Number(one("SELECT balance FROM users WHERE id=" + soloUserId).balance),soloBalanceBefore);
  assert.equal(Number(one("SELECT COUNT(*) AS count FROM room_refunds WHERE round_id='" + soloRoundId + "'").count),2);
  assert.equal(Number(one("SELECT SUM(amount) AS total FROM room_refunds WHERE round_id='" + soloRoundId + "'").total),30_000);
  assert.equal(Number(one("SELECT COUNT(*) AS count FROM financial_ledger WHERE operation='room_refund' AND reference_type='room_purchase' AND reference_id IN (SELECT id FROM room_purchases WHERE round_id='" + soloRoundId + "')").count),2);
  assert.equal(Number(one("SELECT COUNT(*) AS count FROM transactions WHERE type='room_refund' AND round_id='" + soloRoundId + "'").count),2);
  const repeat=await requestRoom("room10000",{method:"POST",action:"reconcile"});
  assert.equal(repeat.status,200);
  assert.equal(Number(one("SELECT COUNT(*) AS count FROM room_refunds WHERE round_id='" + soloRoundId + "'").count),2);

  // The actual alarm (not a manual reconcile) cancels another sole-player round and refunds in full.
  const automaticBefore=Number(one("SELECT balance FROM users WHERE id=" + soloUserId).balance);
  const automatic=await requestRoom("room10000",{method:"POST",action:"join",userId:soloUserId,idempotencyKey:"solo-auto-alarm-0001",body:{cardsCount:3,purchaseConfirmed:true}});
  assert.equal(automatic.status,200);
  const automaticRoundId=String(automatic.data.purchase.roundId);
  assert.equal(Number(one("SELECT registration_deadline-registration_started_at AS ms FROM room_rounds WHERE id='" + automaticRoundId + "'").ms),ciRegistrationWindow);
  const cancelled=await waitForSnapshot("room10000",soloUserId,room=>room.status==="cancelled"&&room.currentRoundStatus==="refunded"&&room.refund?.completed===true,30_000,180);
  assert.equal(Number(cancelled.refund.amount),30_000);
  assert.equal(Number(cancelled.refund.purchaseCount),1);
  assert.equal(cancelled.joined,false,
    "The user must no longer appear joined after automatic cancellation/refund");
  assert.equal(Number(one("SELECT balance FROM users WHERE id=" + soloUserId).balance),automaticBefore);
  assert.equal(Number(one("SELECT COUNT(*) AS count FROM room_refunds WHERE round_id='" + automaticRoundId + "'").count),1);
  const retry=await requestRoom("room10000",{method:"POST",action:"reconcile"});
  assert.equal(retry.status,200);
  assert.equal(Number(one("SELECT COUNT(*) AS count FROM room_refunds WHERE round_id='" + automaticRoundId + "'").count),1);

  // A purchase after timeout belongs only to a new round; it cannot reopen the refunded round.
  const late=await requestRoom("room10000",{method:"POST",action:"join",userId:soloUserId,idempotencyKey:"post-timeout-new-round-0001",body:{cardsCount:1,purchaseConfirmed:true}});
  assert.equal(late.status,200);
  assert.notEqual(String(late.data.purchase.roundId),automaticRoundId);
  assert.equal(String(one("SELECT status FROM room_rounds WHERE id='" + automaticRoundId + "'").status),"refunded");
  assert.equal(Number(one("SELECT COUNT(*) AS count FROM room_refunds WHERE round_id='" + automaticRoundId + "'").count),1);

  // Fault-inject an Outbox INSERT error at the end of the purchase batch.
  // The wallet debit, purchase, player/card rows, ledger and room state must
  // all roll back together; the same key must be usable after the trigger drops.
  const outboxFaultUserId = 910031;
  const outboxFaultKey = "outbox-insert-fault-retry-0001";
  const outboxFaultBefore = {
    balance: Number(one("SELECT balance FROM users WHERE id=" + outboxFaultUserId).balance),
    rounds: Number(one("SELECT COUNT(*) AS count FROM room_rounds WHERE room_id='room10000'").count),
    purchases: Number(one("SELECT COUNT(*) AS count FROM room_purchases WHERE user_id=" + outboxFaultUserId).count),
    players: Number(one("SELECT COUNT(*) AS count FROM room_round_players WHERE user_id=" + outboxFaultUserId).count),
    cards: Number(one("SELECT COUNT(*) AS count FROM room_cards WHERE user_id=" + outboxFaultUserId).count),
    transactions: Number(one("SELECT COUNT(*) AS count FROM transactions WHERE user_id=" + outboxFaultUserId + " AND type='room_entry'").count),
    ledger: Number(one("SELECT COUNT(*) AS count FROM financial_ledger WHERE user_id=" + outboxFaultUserId + " AND operation='room_purchase'").count),
    outbox: Number(one("SELECT COUNT(*) AS count FROM room_outbox WHERE room_id='room10000' AND event_type='room.purchase.created'").count),
  };
  query(
    "CREATE TRIGGER ci_fail_room_outbox BEFORE INSERT ON room_outbox " +
    "WHEN NEW.event_type='room.purchase.created' AND NEW.room_id='room10000' " +
    "BEGIN SELECT RAISE(ABORT,'ci_room_outbox_fault'); END"
  );
  let outboxInsertFault;
  try {
    outboxInsertFault = await requestRoom("room10000", {
      method: "POST", action: "join", userId: outboxFaultUserId, idempotencyKey: outboxFaultKey,
      body: { cardsCount: 1, purchaseConfirmed: true },
    });
  } finally {
    query("DROP TRIGGER IF EXISTS ci_fail_room_outbox");
  }
  assert.equal(outboxInsertFault.status, 500, "An injected Outbox insert failure must fail the purchase request");
  assert.deepEqual({
    balance: Number(one("SELECT balance FROM users WHERE id=" + outboxFaultUserId).balance),
    rounds: Number(one("SELECT COUNT(*) AS count FROM room_rounds WHERE room_id='room10000'").count),
    purchases: Number(one("SELECT COUNT(*) AS count FROM room_purchases WHERE user_id=" + outboxFaultUserId).count),
    players: Number(one("SELECT COUNT(*) AS count FROM room_round_players WHERE user_id=" + outboxFaultUserId).count),
    cards: Number(one("SELECT COUNT(*) AS count FROM room_cards WHERE user_id=" + outboxFaultUserId).count),
    transactions: Number(one("SELECT COUNT(*) AS count FROM transactions WHERE user_id=" + outboxFaultUserId + " AND type='room_entry'").count),
    ledger: Number(one("SELECT COUNT(*) AS count FROM financial_ledger WHERE user_id=" + outboxFaultUserId + " AND operation='room_purchase'").count),
    outbox: Number(one("SELECT COUNT(*) AS count FROM room_outbox WHERE room_id='room10000' AND event_type='room.purchase.created'").count),
  }, outboxFaultBefore, "Outbox insert failure must leave every financial and room table unchanged");

  const outboxFaultRetry = await requestRoom("room10000", {
    method: "POST", action: "join", userId: outboxFaultUserId, idempotencyKey: outboxFaultKey,
    body: { cardsCount: 1, purchaseConfirmed: true },
  });
  assert.equal(outboxFaultRetry.status, 200, "The exact failed Outbox-insert request must succeed after removing the fault");
  assert.equal(outboxFaultRetry.data.purchase.replayed, false);
  assert.equal(Number(one("SELECT balance FROM users WHERE id=" + outboxFaultUserId).balance), outboxFaultBefore.balance - 10_000);
  const retryPurchase = one("SELECT id,round_id FROM room_purchases WHERE user_id=" + outboxFaultUserId + " AND idempotency_key='" + outboxFaultKey + "'");
  assert.ok(retryPurchase.id && retryPurchase.round_id);
  assert.equal(Number(one("SELECT COUNT(*) AS count FROM financial_ledger WHERE user_id=" + outboxFaultUserId + " AND operation='room_purchase' AND reference_id='" + retryPurchase.id + "'").count), 1);

  // Simulate a successful D1 commit followed by a lost HTTP response. The retry
  // must return the committed purchase without another debit/ledger/outbox row.
  const lostResponseUserId = 910032;
  const lostResponseKey = "post-commit-response-loss-0001";
  const lostResponseBefore = Number(one("SELECT balance FROM users WHERE id=" + lostResponseUserId).balance);
  await commitThenDropClientResponse("room10000", lostResponseUserId, lostResponseKey, {
    cardsCount: 1,
    purchaseConfirmed: true,
  });
  const committedDespiteDrop = one("SELECT id,round_id FROM room_purchases WHERE user_id=" + lostResponseUserId + " AND idempotency_key='" + lostResponseKey + "'");
  assert.ok(committedDespiteDrop.id && committedDespiteDrop.round_id,
    "The transaction must be committed even though the client received no response");
  const lostResponseState = {
    balance: Number(one("SELECT balance FROM users WHERE id=" + lostResponseUserId).balance),
    purchases: Number(one("SELECT COUNT(*) AS count FROM room_purchases WHERE user_id=" + lostResponseUserId + " AND idempotency_key='" + lostResponseKey + "'").count),
    transactions: Number(one("SELECT COUNT(*) AS count FROM transactions WHERE user_id=" + lostResponseUserId + " AND type='room_entry' AND round_id='" + committedDespiteDrop.round_id + "'").count),
    ledger: Number(one("SELECT COUNT(*) AS count FROM financial_ledger WHERE user_id=" + lostResponseUserId + " AND operation='room_purchase' AND reference_id='" + committedDespiteDrop.id + "'").count),
  };
  assert.equal(lostResponseState.balance, lostResponseBefore - 10_000);
  assert.equal(lostResponseState.purchases, 1);
  assert.equal(lostResponseState.transactions, 1);
  assert.equal(lostResponseState.ledger, 1);
  const lostResponseReplay = await requestRoom("room10000", {
    method: "POST", action: "join", userId: lostResponseUserId, idempotencyKey: lostResponseKey,
    body: { cardsCount: 1, purchaseConfirmed: true },
  });
  assert.equal(lostResponseReplay.status, 200, JSON.stringify(lostResponseReplay.data));
  assert.equal(lostResponseReplay.data.purchase.id, committedDespiteDrop.id);
  assert.equal(lostResponseReplay.data.purchase.replayed, true,
    "A retry after a lost response must replay the original committed purchase");
  assert.deepEqual({
    balance: Number(one("SELECT balance FROM users WHERE id=" + lostResponseUserId).balance),
    purchases: Number(one("SELECT COUNT(*) AS count FROM room_purchases WHERE user_id=" + lostResponseUserId + " AND idempotency_key='" + lostResponseKey + "'").count),
    transactions: Number(one("SELECT COUNT(*) AS count FROM transactions WHERE user_id=" + lostResponseUserId + " AND type='room_entry' AND round_id='" + committedDespiteDrop.round_id + "'").count),
    ledger: Number(one("SELECT COUNT(*) AS count FROM financial_ledger WHERE user_id=" + lostResponseUserId + " AND operation='room_purchase' AND reference_id='" + committedDespiteDrop.id + "'").count),
  }, lostResponseState, "The post-timeout idempotent retry must not duplicate any financial side effect");

  // A five-card purchase is valid, retries with the same key are replayed, a
  // changed payload is rejected, and a sixth card in that round is rejected.
  const firstBefore = Number(one("SELECT balance FROM users WHERE id=910023").balance);
  const first = await requestRoom("room5000", {
    method: "POST", action: "join", userId: 910023, idempotencyKey: "five-card-round-purchase-0001",
    body: { cardsCount: 5, purchaseConfirmed: true },
  });
  assert.equal(first.status, 200, JSON.stringify(first.data));
  assert.equal(Number(first.data.purchase.amount), 25_000);
  assert.equal(first.data.room.myCards.length, 5);
  first.data.room.myCards.forEach(assertValidCard);
  const firstRoundId = String(first.data.purchase.roundId);
  const firstRoundWindow = one(
    "SELECT registration_started_at,registration_deadline," +
    "registration_deadline-registration_started_at AS duration_ms FROM room_rounds WHERE id='" + firstRoundId + "'"
  );
  assert.equal(Number(firstRoundWindow.duration_ms), ciRegistrationWindow,
    "The local Worker must use the exact diagnostic registration window configured for the CI-only smoke");

  assert.equal(Number(one("SELECT COUNT(*) AS count FROM transactions WHERE type='room_entry' AND round_id='" + firstRoundId + "'").count), 1,
    "The purchase transaction must reference its exact round");

  const replay = await requestRoom("room5000", {
    method: "POST", action: "join", userId: 910023, idempotencyKey: "five-card-round-purchase-0001",
    body: { cardsCount: 5, purchaseConfirmed: true },
  });
  assert.equal(replay.status, 200);
  assert.equal(replay.data.purchase.replayed, true);
  const changedPayload = await requestRoom("room5000", {
    method: "POST", action: "join", userId: 910023, idempotencyKey: "five-card-round-purchase-0001",
    body: { cardsCount: 4, purchaseConfirmed: true },
  });
  assert.equal(changedPayload.status, 409);
  const sixth = await requestRoom("room5000", {
    method: "POST", action: "join", userId: 910023, idempotencyKey: "sixth-card-must-fail-0001",
    body: { cardsCount: 1, purchaseConfirmed: true },
  });
  assert.equal(sixth.status, 409);
  assert.equal(Number(one("SELECT balance FROM users WHERE id=910023").balance), firstBefore - 25_000);
  assert.equal(Number(one("SELECT COUNT(*) AS count FROM room_purchases WHERE user_id=910023 AND room_id='room5000'").count), 1);
  assert.equal(Number(one("SELECT COUNT(*) AS count FROM transactions WHERE type='room_entry' AND round_id='" + firstRoundId + "'").count), 1,
    "Replaying a purchase must not create another round-linked debit transaction");

  const second = await requestRoom("room5000", {
    method: "POST", action: "join", userId: 910024, idempotencyKey: "second-player-round-0001",
    body: { cardsCount: 1, purchaseConfirmed: true },
  });
  assert.equal(second.status, 200, JSON.stringify(second.data));
  assert.equal(Number(second.data.room.playerCount), 2);
  assert.equal(String(second.data.purchase.roundId), firstRoundId);
  assert.equal(Number(one("SELECT registration_deadline FROM room_rounds WHERE id='" + firstRoundId + "'").registration_deadline),
    Number(firstRoundWindow.registration_deadline), "A second account must not restart or extend the first purchase's fixed deadline");
  assert.equal(Number(second.data.room.registrationDeadline), Number(firstRoundWindow.registration_deadline),
    "Every participant must observe the same immutable deadline");
  assert.equal(Number(one("SELECT COUNT(*) AS count FROM transactions WHERE type='room_entry' AND round_id='" + firstRoundId + "'").count), 2,
    "Both players' entry transactions must reference the same round");

  // Force one identical card for two different users so the smoke test proves
  // simultaneous line/full winners are both recorded and share each prize.
  const sharedCard = JSON.stringify(second.data.room.myCards[0]).replace(/'/g, "''");
  query("UPDATE room_cards SET card_json='" + sharedCard + "' WHERE round_id='" + firstRoundId + "' AND user_id=910023");

  // A concurrent duplicate using the same key must produce one debit and one
  // purchase record, even when the caller sends both requests simultaneously.
  const concurrentBefore = Number(one("SELECT balance FROM users WHERE id=910025").balance);
  const concurrent = await Promise.all([
    requestRoom("room20000", {
      method: "POST", action: "join", userId: 910025, idempotencyKey: "concurrent-identical-key-0001",
      body: { cardsCount: 2, purchaseConfirmed: true },
    }),
    requestRoom("room20000", {
      method: "POST", action: "join", userId: 910025, idempotencyKey: "concurrent-identical-key-0001",
      body: { cardsCount: 2, purchaseConfirmed: true },
    }),
  ]);
  assert.deepEqual(concurrent.map((item) => item.status).sort(), [200, 200]);
  assert.equal(concurrent.filter((item) => item.data.purchase.replayed).length, 1);
  assert.equal(Number(one("SELECT balance FROM users WHERE id=910025").balance), concurrentBefore - 40_000);
  assert.equal(Number(one("SELECT COUNT(*) AS count FROM room_purchases WHERE user_id=910025 AND room_id='room20000'").count), 1);

  // The second round is accepted while the first game is playing. Once its
  // own 150-second-equivalent test deadline expires, it must wait in the queue.
  const firstPlaying = await waitForSnapshot("room5000", 910023, (room) => room.status === "playing", 30_000);
  assert.equal(firstPlaying.joined, true);
  assert.equal(firstPlaying.allPlayerCards.length, 6, "All six purchased cards must be visible to a player in the active round");
  assert.equal(new Set(firstPlaying.allPlayerCards.map((card) => card.playerName)).size, 2,
    "The active room view must include cards belonging to both participating players");

  // Inject the failure trigger before changing any card/round data. A Durable
  // Object alarm may run between D1 statements; pre-installing the trigger means
  // an alarm cannot commit a prize during the fault-injection window.
  const forcedLine = [1, 10, 20, 30, 40];
  const forcedCard = [
    [1, 10, 20, 30, 40, null, null, null, null],
    [3, null, 22, null, null, 52, null, 72, 82],
    [null, 12, null, 32, 42, 53, 63, null, null],
  ];
  const forcedCardSql = JSON.stringify(forcedCard).replace(/'/g, "''");
  const prizeLedgerCountBeforeFault = Number(one(
    "SELECT COUNT(*) AS count FROM financial_ledger WHERE operation='room_prize' AND reference_type='room_round_line' AND reference_id='" + firstRoundId + "'"
  ).count);
  let prizeBalancesBeforeFault;
  query(
    "CREATE TRIGGER ci_fail_room_prize BEFORE INSERT ON room_payouts " +
    "WHEN NEW.round_id='" + firstRoundId + "' AND NEW.prize_type='line' " +
    "BEGIN SELECT RAISE(ABORT,'ci_room_prize_fault'); END"
  );
  let prizeBaseline;
  let prizeFault;
  try {
    const preexistingPrizeState = one(
      "SELECT line_winners_json FROM room_rounds WHERE id='" + firstRoundId + "'"
    );
    assert.deepEqual(JSON.parse(preexistingPrizeState.line_winners_json), [],
      "The prize fault fixture must start before any natural line winner is paid");
    assert.equal(Number(one(
      "SELECT COUNT(*) AS count FROM room_payouts WHERE round_id='" + firstRoundId + "' AND prize_type='line'"
    ).count), 0, "The prize fault fixture must start before any line payout exists");
    prizeBalancesBeforeFault = [
      Number(one("SELECT balance FROM users WHERE id=910023").balance),
      Number(one("SELECT balance FROM users WHERE id=910024").balance),
    ];
    query(
      "UPDATE room_cards SET card_json='" + forcedCardSql + "' " +
      "WHERE round_id='" + firstRoundId + "' AND user_id IN (910023,910024)"
    );
    assert.equal(Number(one("SELECT COUNT(*) AS count FROM room_cards WHERE round_id='" + firstRoundId + "' AND user_id IN (910023,910024)").count), 6,
      "The deterministic fault fixture must cover all six purchased cards");
    for (const cardRow of query("SELECT card_json FROM room_cards WHERE round_id='" + firstRoundId + "' AND user_id IN (910023,910024)")) {
      assert.deepEqual(JSON.parse(cardRow.card_json), forcedCard,
        "The database must contain the exact deterministic line-winning card before fault injection");
    }
    query(
      "UPDATE room_rounds SET called_numbers_json='[1,10,20,30,40]',line_winners_json='[]'," +
      "full_winners_json='[]',line_prize_paid=0,full_prize_paid=0,site_commission=0,next_draw_at=0 " +
      "WHERE id='" + firstRoundId + "' AND status='playing'"
    );
    prizeBaseline = one(
      "SELECT called_numbers_json,line_winners_json,line_prize_paid FROM room_rounds WHERE id='" + firstRoundId + "'"
    );
    assert.equal(prizeBaseline.called_numbers_json, JSON.stringify(forcedLine));
    assert.deepEqual(JSON.parse(prizeBaseline.line_winners_json), [],
      "Prize fault injection must begin before any recorded line winners");

    prizeFault = await requestRoom("room5000", { method: "POST", action: "reconcile" });

    // Verify atomic rollback while the trigger is still installed. This prevents
    // a racing Durable Object alarm from retrying the prize between the failed
    // request and the post-failure assertions.
    assert.equal(prizeFault.status, 500, "Injected prize insert failure must surface as HTTP 500");
    const afterPrizeFault = one(
      "SELECT called_numbers_json,line_winners_json,line_prize_paid FROM room_rounds WHERE id='" + firstRoundId + "'"
    );
    assert.equal(afterPrizeFault.called_numbers_json, prizeBaseline.called_numbers_json);
    assert.equal(afterPrizeFault.line_winners_json, prizeBaseline.line_winners_json);
    assert.equal(Number(afterPrizeFault.line_prize_paid), Number(prizeBaseline.line_prize_paid));
    assert.deepEqual([
      Number(one("SELECT balance FROM users WHERE id=910023").balance),
      Number(one("SELECT balance FROM users WHERE id=910024").balance),
    ], prizeBalancesBeforeFault, "Failed prize batch must not partially credit either winner");
    assert.equal(Number(one("SELECT COUNT(*) AS count FROM room_payouts WHERE round_id='" + firstRoundId + "' AND prize_type='line'").count), 0);
    assert.equal(Number(one("SELECT COUNT(*) AS count FROM transactions WHERE type='room_prize' AND round_id='" + firstRoundId + "'").count), 0);
    assert.equal(Number(one(
      "SELECT COUNT(*) AS count FROM financial_ledger WHERE operation='room_prize' AND reference_type='room_round_line' AND reference_id='" + firstRoundId + "'"
    ).count), prizeLedgerCountBeforeFault,
      "Failed prize batch must not append a ledger record");
  } finally {
    query("DROP TRIGGER IF EXISTS ci_fail_room_prize");
  }

  const prizeRecovery = await requestRoom("room5000", { method: "POST", action: "reconcile" });
  assert.equal(prizeRecovery.status, 200, JSON.stringify(prizeRecovery.data));
  const recoveredLineWinners = JSON.parse(one("SELECT line_winners_json FROM room_rounds WHERE id='" + firstRoundId + "'").line_winners_json);
  assert.deepEqual(recoveredLineWinners.map((winner) => Number(winner.userId)).sort((a, b) => a - b), [910023, 910024]);
  assert.equal(Number(one("SELECT COUNT(*) AS count FROM room_payouts WHERE round_id='" + firstRoundId + "' AND prize_type='line'").count), 2);
  assert.equal(Number(one("SELECT SUM(amount) AS total FROM room_payouts WHERE round_id='" + firstRoundId + "' AND prize_type='line'").total), 3_000);
  assert.equal(Number(one("SELECT COUNT(*) AS count FROM financial_ledger WHERE operation='room_prize' AND reference_type='room_round_line' AND reference_id='" + firstRoundId + "'").count), prizeLedgerCountBeforeFault + 2,
    "Prize recovery must append exactly one ledger entry for each simultaneous winner");


  const nextA = await requestRoom("room5000", {
    method: "POST", action: "join", userId: 910026, idempotencyKey: "future-round-player-a-0001",
    body: { cardsCount: 1, purchaseConfirmed: true },
  });
  assert.equal(nextA.status, 200, JSON.stringify(nextA.data));
  assert.equal(nextA.data.room.status, "playing");
  assert.equal(nextA.data.room.joined, false, "Future-round players must not be mistaken for current-round players");
  const nextB = await requestRoom("room5000", {
    method: "POST", action: "join", userId: 910027, idempotencyKey: "future-round-player-b-0001",
    body: { cardsCount: 1, purchaseConfirmed: true },
  });
  assert.equal(nextB.status, 200, JSON.stringify(nextB.data));
  assert.equal(nextB.data.room.status, "playing");

  const queued = await waitForSnapshot("room5000", 910026,
    (room) => room.status === "playing" && room.nextRound?.status === "waiting_for_room", 30_000);
  assert.equal(queued.nextRound.joined, true);
  assert.equal(queued.nextRound.playerCount, 2);
  assert.equal(queued.nextRound.myCards.length, 1);
  assert.equal(queued.joined, false, "A future-round player must not see themselves as playing now");

  // Simulate a Worker process restart while the first round is active. D1 and
  // Durable Object storage use the same local persistence path.
  const calledBeforeRestart = queued.allCalledNumbers.length;
  await stopWorker();
  startWorker();
  await waitForServer();
  await assertWorkerHealth();
  const afterRestart = await waitForSnapshot("room5000", 910023,
    (room) => room.status === "playing" && room.allCalledNumbers.length > calledBeforeRestart, 12_000);
  assert.ok(afterRestart.allCalledNumbers.length > calledBeforeRestart,
    "The game must resume from durable state after the Worker restarts");

  const round1Id = queued.roundId;
  assert.equal(round1Id, firstRoundId, "Queued round identity must match the injected prize round");
  const completed = await waitForSnapshot("room5000", 910026,
    (room) => (room.recentSessions || []).some((session) => session.roundId === round1Id), 75_000);
  assert.equal(completed.status, "playing", "The queued round must begin after the first round completes");
  const playingCountWhenQueuedRoundStarts = Number(
    one("SELECT COUNT(*) AS count FROM room_rounds WHERE room_id='room5000' AND status='playing'").count
  );
  assert.equal(playingCountWhenQueuedRoundStarts, 1,
    "Exactly one game must be playing at the moment the queued round starts");
  const round1 = one("SELECT id,status,gross_revenue,line_prize_paid,full_prize_paid,site_commission,called_numbers_json,line_winners_json,full_winners_json FROM room_rounds WHERE room_id='room5000' AND sequence=1");
  assert.equal(round1.status, "completed");
  const lineWinners = JSON.parse(round1.line_winners_json);
  const fullWinners = JSON.parse(round1.full_winners_json);
  assert.deepEqual(lineWinners.map((winner) => Number(winner.userId)).sort((a, b) => a - b), [910023, 910024],
    "Both users with the same completed line must be recorded as simultaneous line winners");
  assert.deepEqual(fullWinners.map((winner) => Number(winner.userId)).sort((a, b) => a - b), [910023, 910024],
    "Both users with the same completed card must be recorded as simultaneous full winners");
  const gross = Number(round1.gross_revenue);
  assert.equal(gross, 30_000);
  assert.equal(Number(round1.line_prize_paid), Math.floor(gross * 10 / 100));
  assert.equal(Number(round1.full_prize_paid), Math.floor(gross * 75 / 100));
  assert.equal(Number(round1.site_commission), gross - Number(round1.line_prize_paid) - Number(round1.full_prize_paid));
  assert.equal(Number(round1.site_commission), Math.floor(gross * 15 / 100));
  const called = JSON.parse(round1.called_numbers_json);
  assert.equal(new Set(called).size, called.length, "A draw number must never repeat");
  assert.ok(called.every((number) => Number.isInteger(number) && number >= 1 && number <= 90));
  assert.equal(Number(one("SELECT COUNT(*) AS count FROM room_payouts WHERE round_id='" + round1.id + "' AND prize_type='line'").count), 2);
  assert.equal(Number(one("SELECT COUNT(*) AS count FROM room_payouts WHERE round_id='" + round1.id + "' AND prize_type='full'").count), 2);
  assert.equal(Number(one("SELECT SUM(amount) AS total FROM room_payouts WHERE round_id='" + round1.id + "' AND prize_type='line'").total), Number(round1.line_prize_paid),
    "The line prize must be split across every simultaneous winner without losing value");
  assert.equal(Number(one("SELECT SUM(amount) AS total FROM room_payouts WHERE round_id='" + round1.id + "' AND prize_type='full'").total), Number(round1.full_prize_paid),
    "The full prize must be split across every simultaneous winner without losing value");
  assert.equal(Number(one("SELECT COUNT(*) AS count FROM room_finances WHERE round_id='" + round1.id + "'").count), 1);
  const payoutCount = Number(one("SELECT COUNT(*) AS count FROM room_payouts WHERE round_id='" + round1.id + "'").count);
  const payoutTransactionCount = Number(one("SELECT COUNT(*) AS count FROM transactions WHERE type='room_prize' AND round_id='" + round1.id + "'").count);
  assert.equal(payoutTransactionCount, payoutCount, "Every prize payout must have exactly one round-linked transaction");
  assert.equal(Number(one("SELECT COUNT(*) AS count FROM room_outbox WHERE round_id='" + round1.id + "' AND event_type='round.completed'").count), 1);

  // Exercise all durable outbox states and lease recovery against local D1 only.
  const outboxNow = Date.now();
  query(
    "INSERT INTO room_outbox(event_id,room_id,round_id,event_type,payload_json,status,attempts,next_attempt_at,created_at) " +
    "VALUES('ci-outbox-pending-001','room5000','" + round1Id + "','ci.test.pending','{}','pending',0," + (outboxNow + 60_000) + "," + outboxNow + ")"
  );
  assert.equal(String(one("SELECT status FROM room_outbox WHERE event_id='ci-outbox-pending-001'").status), "pending");
  // Keep the fixture safely in the future until the Pending assertion is done;
  // only then make it due and race two reconcilers against the same message.
  query("UPDATE room_outbox SET next_attempt_at=0 WHERE event_id='ci-outbox-pending-001'");
  const pendingOutboxDrains = await Promise.all([
    requestRoom("room5000", { method: "POST", action: "reconcile" }),
    requestRoom("room5000", { method: "POST", action: "reconcile" }),
  ]);
  assert.deepEqual(pendingOutboxDrains.map((response) => response.status), [200, 200]);
  const pendingOutboxDone = one("SELECT status,attempts,lease_until,delivered_at FROM room_outbox WHERE event_id='ci-outbox-pending-001'");
  assert.equal(String(pendingOutboxDone.status), "delivered");
  assert.equal(Number(pendingOutboxDone.attempts), 1);
  assert.equal(pendingOutboxDone.lease_until, null);
  assert.ok(Number(pendingOutboxDone.delivered_at) > 0);

  query(
    "INSERT INTO room_outbox(event_id,room_id,round_id,event_type,payload_json,status,attempts,next_attempt_at,lease_until,created_at) " +
    "VALUES('ci-outbox-processing-001','room5000','" + round1Id + "','ci.test.processing','{}','processing',1,0," + (Date.now() + 60_000) + "," + Date.now() + ")"
  );
  const protectedLeaseDrain = await requestRoom("room5000", { method: "POST", action: "reconcile" });
  assert.equal(protectedLeaseDrain.status, 200);
  const protectedLease = one("SELECT status,attempts FROM room_outbox WHERE event_id='ci-outbox-processing-001'");
  assert.equal(String(protectedLease.status), "processing");
  assert.equal(Number(protectedLease.attempts), 1);
  query("UPDATE room_outbox SET lease_until=0,next_attempt_at=0 WHERE event_id='ci-outbox-processing-001'");
  const expiredLeaseDrain = await requestRoom("room5000", { method: "POST", action: "reconcile" });
  assert.equal(expiredLeaseDrain.status, 200);
  const recoveredLease = one("SELECT status,attempts,lease_until,delivered_at FROM room_outbox WHERE event_id='ci-outbox-processing-001'");
  assert.equal(String(recoveredLease.status), "delivered");
  assert.equal(Number(recoveredLease.attempts), 2);
  assert.equal(recoveredLease.lease_until, null);
  assert.ok(Number(recoveredLease.delivered_at) > 0);


  // Crash after the CAS claim has been committed but before the delivery
  // acknowledgement. The first claim must persist a real 30-second lease;
  // after that lease expires, the next reconciliation may claim it exactly once.
  query(
    "INSERT INTO room_outbox(event_id,room_id,round_id,event_type,payload_json,status,attempts,next_attempt_at,created_at) " +
    "VALUES('ci-outbox-crash-001','room5000','" + round1Id + "','ci.test.crash','{}','pending',0," + (Date.now() + 60_000) + "," + Date.now() + ")"
  );
  // The due transition and request are adjacent; if a scheduled alarm claims it
  // first, the following request can safely observe the already-crashed lease.
  query("UPDATE room_outbox SET next_attempt_at=0 WHERE event_id='ci-outbox-crash-001'");
  const crashClaimStartedAt = Date.now();
  const simulatedCrash = await requestRoom("room5000", { method: "POST", action: "reconcile" });
  assert.ok([200, 500].includes(simulatedCrash.status),
    "The direct reconcile may either deliver the injected failure or observe a claim already failed by the scheduled alarm");
  const crashedClaim = one("SELECT status,attempts,lease_until,delivered_at FROM room_outbox WHERE event_id='ci-outbox-crash-001'");
  assert.equal(String(crashedClaim.status), "processing");
  assert.equal(Number(crashedClaim.attempts), 1);
  assert.equal(crashedClaim.delivered_at, null);
  assert.ok(Number(crashedClaim.lease_until) >= crashClaimStartedAt + 25_000 &&
    Number(crashedClaim.lease_until) <= crashClaimStartedAt + 35_000,
    "The persisted processing lease must be approximately the specified 30 seconds");
  const leaseExpiredRecovery = await waitFor(async () => {
    const current = one("SELECT status,attempts,lease_until,delivered_at FROM room_outbox WHERE event_id='ci-outbox-crash-001'");
    if (current.status === "delivered" && Number(current.attempts) === 2) return current;
    if (Number(current.lease_until) <= Date.now()) {
      const recovery = await requestRoom("room5000", { method: "POST", action: "reconcile" });
      assert.equal(recovery.status, 200, "Reconciliation after the actual lease expiry must succeed");
    }
    return null;
  }, "crashed Outbox claim lease expiry and recovery", 40_000, 250);
  assert.equal(String(leaseExpiredRecovery.status), "delivered");
  assert.equal(Number(leaseExpiredRecovery.attempts), 2);
  assert.equal(leaseExpiredRecovery.lease_until, null);
  assert.ok(Number(leaseExpiredRecovery.delivered_at) > 0);

  query(
    "INSERT INTO room_outbox(event_id,room_id,round_id,event_type,payload_json,status,attempts,next_attempt_at,created_at) " +
    "VALUES('ci-outbox-dead-letter-001','room5000','" + round1Id + "','ci.test.dead-letter','{}','pending',0,0," + Date.now() + ")"
  );
  for (let attempt = 1; attempt <= 20; attempt += 1) {
    const failedDelivery = await requestRoom("room5000", { method: "POST", action: "reconcile" });
    assert.equal(failedDelivery.status, 200,
      "A simulated Outbox delivery failure must be recorded and retried, not crash reconciliation");
    const failedEvent = one("SELECT status,attempts,lease_until,last_error FROM room_outbox WHERE event_id='ci-outbox-dead-letter-001'");
    assert.equal(Number(failedEvent.attempts), attempt,
      "Outbox attempt count must increment exactly once per failed claim");
    assert.equal(failedEvent.lease_until, null,
      "A failed Outbox delivery must release its lease before retry");
    assert.match(String(failedEvent.last_error), /simulated Outbox delivery failure/);
    if (attempt < 20) {
      assert.equal(String(failedEvent.status), "pending",
        "Attempts below the configured maximum must be retriable");
      query("UPDATE room_outbox SET next_attempt_at=0 WHERE event_id='ci-outbox-dead-letter-001' AND status='pending'");
    } else {
      assert.equal(String(failedEvent.status), "dead_letter",
        "The twentieth failed Outbox claim must become terminal Dead Letter");
    }
  }
  const deadLetterRetry = await requestRoom("room5000", { method: "POST", action: "reconcile" });
  assert.equal(deadLetterRetry.status, 200);
  const deadLetterFinal = one("SELECT status,attempts,lease_until FROM room_outbox WHERE event_id='ci-outbox-dead-letter-001'");
  assert.equal(String(deadLetterFinal.status), "dead_letter");
  assert.equal(Number(deadLetterFinal.attempts), 20,
    "A terminal Dead Letter event must never be attempted a twenty-first time");
  assert.equal(deadLetterFinal.lease_until, null);
  assert.equal(completed.status, "playing", "A queued round must start after the current round completes");
  assert.equal(completed.joined, true);

  // The actual active-round invariant was asserted immediately when the
  // queued round entered Playing. The 30-second Outbox lease test below can
  // outlast this accelerated 400ms CI game, so the final snapshot is allowed
  // to observe that same round already completed.
  const playingCountAfterOutboxRecovery = Number(
    one("SELECT COUNT(*) AS count FROM room_rounds WHERE room_id='room5000' AND status='playing'").count
  );
  assert.ok(playingCountAfterOutboxRecovery <= 1,
    "A room must never contain more than one simultaneously playing game");
  const secondRound = one("SELECT status FROM room_rounds WHERE room_id='room5000' AND sequence=2");
  assert.ok(["playing", "completed"].includes(String(secondRound.status)),
    "The oldest queued round must have started before it can remain playing or finish");

  // Verify the append-only database contract is enforced, not merely documented.
  const ledgerRow = one("SELECT id FROM financial_ledger WHERE user_id=910023 AND operation='room_purchase' LIMIT 1");
  let updateBlocked = false;
  try {
    query("UPDATE financial_ledger SET amount=amount WHERE id='" + String(ledgerRow.id).replace(/'/g, "''") + "'");
  } catch {
    updateBlocked = true;
  }
  assert.equal(updateBlocked, true, "Financial ledger UPDATE must be rejected by the database trigger");
  let deleteBlocked = false;
  try {
    query("DELETE FROM financial_ledger WHERE id='" + String(ledgerRow.id).replace(/'/g, "''") + "'");
  } catch {
    deleteBlocked = true;
  }
  assert.equal(deleteBlocked, true, "Financial ledger DELETE must be rejected by the database trigger");
  assert.equal(Number(one("SELECT COUNT(*) AS count FROM financial_ledger WHERE id='" + String(ledgerRow.id).replace(/'/g, "''") + "'").count), 1,
    "A rejected ledger DELETE must not remove the original financial record");

  const unlinkedRoomTransactions = Number(one(
    "SELECT COUNT(*) AS count FROM transactions WHERE type IN ('room_entry','room_refund','room_prize') AND round_id IS NULL"
  ).count);
  assert.equal(unlinkedRoomTransactions, 0, "Every new room purchase, refund and prize transaction must link to its round");

  let invalidRoundLinkBlocked = false;
  try {
    query("INSERT INTO transactions(user_id,type,amount,description,created_at,round_id) VALUES(910023,'room_entry',-1,'invalid foreign-key probe',CURRENT_TIMESTAMP,'missing-round-for-fk-check')");
  } catch {
    invalidRoundLinkBlocked = true;
  }
  assert.equal(invalidRoundLinkBlocked, true, "D1 must reject a room transaction referencing a nonexistent round");
  assert.equal(Number(one("SELECT COUNT(*) AS count FROM transactions WHERE description='invalid foreign-key probe'").count), 0,
    "A rejected foreign-key probe must not leave a transaction row");

  for (const [label, sql] of [
    ["room purchases", "SELECT COUNT(*) AS count FROM room_purchases p LEFT JOIN room_rounds r ON r.id=p.round_id WHERE r.id IS NULL"],
    ["room cards", "SELECT COUNT(*) AS count FROM room_cards c LEFT JOIN room_rounds r ON r.id=c.round_id WHERE r.id IS NULL"],
    ["room payouts", "SELECT COUNT(*) AS count FROM room_payouts p LEFT JOIN room_rounds r ON r.id=p.round_id WHERE r.id IS NULL"],
    ["room finance records", "SELECT COUNT(*) AS count FROM room_finances f LEFT JOIN room_rounds r ON r.id=f.round_id WHERE r.id IS NULL"],
  ]) {
    assert.equal(Number(one(sql).count), 0, "No orphaned " + label + " may exist");
  }

  // Reconcile every synthetic account, not only the individual scenario fixtures.
  // User 910030 is deliberately reset by the insufficient-balance and concurrency
  // fixtures; its final fixture opening balance is therefore 20,000, while all
  // other synthetic accounts retain the seeded 1,000,000 opening balance.
  const balanceRows = query(
    "SELECT u.id,u.balance," +
    "COALESCE(t.delta,0) AS transaction_delta," +
    "COALESCE(l.delta,0) AS ledger_delta," +
    "COALESCE(t.entry_count,0) AS transaction_count," +
    "COALESCE(l.entry_count,0) AS ledger_count " +
    "FROM users u " +
    "LEFT JOIN (SELECT user_id,SUM(amount) AS delta,COUNT(*) AS entry_count FROM transactions " +
    "WHERE type IN ('room_entry','room_refund','room_prize') GROUP BY user_id) t ON t.user_id=u.id " +
    "LEFT JOIN (SELECT user_id,SUM(amount) AS delta,COUNT(*) AS entry_count FROM financial_ledger " +
    "WHERE asset='toman' AND operation IN ('room_purchase','room_refund','room_prize') GROUP BY user_id) l ON l.user_id=u.id " +
    "WHERE u.id BETWEEN 910001 AND 910064 ORDER BY u.id"
  );
  assert.equal(balanceRows.length, 64, "All sixty-four synthetic accounts must be included in the final balance reconciliation");
  const transactionGroups = query(
    "SELECT user_id,type,COUNT(*) AS entry_count,SUM(amount) AS delta FROM transactions " +
    "WHERE user_id BETWEEN 910001 AND 910064 AND type IN ('room_entry','room_refund','room_prize') " +
    "GROUP BY user_id,type"
  );
  const ledgerGroups = query(
    "SELECT user_id,operation,COUNT(*) AS entry_count,SUM(amount) AS delta FROM financial_ledger " +
    "WHERE user_id BETWEEN 910001 AND 910064 AND asset='toman' " +
    "AND operation IN ('room_purchase','room_refund','room_prize') GROUP BY user_id,operation"
  );
  const transactionByAccountAndType = new Map(
    transactionGroups.map((row) => [Number(row.user_id) + ":" + String(row.type), row])
  );
  const ledgerByAccountAndType = new Map(
    ledgerGroups.map((row) => [Number(row.user_id) + ":" + String(row.operation), row])
  );
  const ledgerTypeByTransaction = {
    room_entry: "room_purchase",
    room_refund: "room_refund",
    room_prize: "room_prize",
  };
  for (const row of balanceRows) {
    const userId = Number(row.id);
    const openingBalance = userId === 910030 ? 20_000 : 1_000_000;
    const expectedBalance = openingBalance + Number(row.transaction_delta || 0);
    assert.equal(Number(row.balance), expectedBalance,
      "Account " + userId + " balance must equal opening balance plus all room financial transactions");
    assert.equal(Number(row.transaction_delta || 0), Number(row.ledger_delta || 0),
      "Account " + userId + " transaction delta must exactly match its immutable Toman ledger delta");
    assert.equal(Number(row.transaction_count || 0), Number(row.ledger_count || 0),
      "Account " + userId + " must have one ledger row for every room financial transaction");
    for (const transactionType of ["room_entry", "room_refund", "room_prize"]) {
      const key = userId + ":" + transactionType;
      const transaction = transactionByAccountAndType.get(key);
      const ledger = ledgerByAccountAndType.get(userId + ":" + ledgerTypeByTransaction[transactionType]);
      const transactionCount = Number(transaction?.entry_count || 0);
      const ledgerCount = Number(ledger?.entry_count || 0);
      const transactionDelta = Number(transaction?.delta || 0);
      const ledgerDelta = Number(ledger?.delta || 0);
      assert.equal(ledgerCount, transactionCount,
        "Account " + userId + " " + transactionType + " transaction/ledger entry counts must match");
      assert.equal(ledgerDelta, transactionDelta,
        "Account " + userId + " " + transactionType + " transaction/ledger amounts must match");
    }
  }

  console.log("Account-level financial reconciliation passed: all 64 synthetic accounts match opening balance plus purchases, refunds and prizes; every room transaction matches its immutable Toman ledger entry.");
  console.log("Room coordinator integration checks passed: live health, GET read-only, insufficient-balance no-op, atomic room_entry and Outbox-insert rollbacks, same-key retry, post-commit response-loss replay, distinct-key purchase, invalid six-card rejection, injected refund rollback and 10-way reconciliation recovery, one-time refund, idempotent/concurrent purchases, uncapped 30-player concurrency, five-card cap, injected prize rollback and recovery, simultaneous winners, exact 10/75/15 payout splits, round-linked transactions, ledger UPDATE/DELETE protection, Outbox single-claim concurrency, real 30-second crash lease recovery, pending/processing/delivered/dead_letter states, foreign-key enforcement, no orphaned room records, and 64-account balance/ledger reconciliation.");
}

try {
  await main();
} catch (error) {
  failed = true;
  console.error(error);
  console.error("--- Local Durable Object Worker log ---");
  console.error(workerLog);
  process.exitCode = 1;
} finally {
  await stopWorker();
  try {
    await verifyLocalD1Integrity();
  } catch (integrityError) {
    failed = true;
    console.error("Local D1 integrity verification failed:", integrityError);
    process.exitCode = 1;
  }
  console.log("Local D1 and Durable Object state was kept outside the repository at: " + persist);
}
