/* 車両コントロール（src/vehicle.js）の認可テスト。
   - 未認証は 401、他人の予約は 404
   - in_use 以外・利用時間帯の外は 403（コマンドは積まれない）
   - in_use かつ時間帯内だけ 202 でキューに入る
   - 管理トークンなしでは pending を引き取れない */
import { test, before } from "node:test";
import assert from "node:assert/strict";
import worker from "../worker.js";
import { createTestDb } from "./d1-shim.js";
import { signSession } from "../src/session.js";

const ORIGIN = "https://app.example.com";
let db, env, aliceToken, bobToken;

function jstDateTime(offsetMs) {
  const d = new Date(Date.now() + offsetMs + 9 * 3600 * 1000);
  const date = d.toISOString().slice(0, 10);
  const startTime = d.toISOString().slice(11, 16);
  return { date, startTime };
}

async function insertBooking(no, userId, status, offsetMs, durationHours) {
  const { date, startTime } = jstDateTime(offsetMs);
  const booking = {
    bookingNo: no, userId, status, date, startTime, durationHours
  };
  await db.prepare(
    "INSERT INTO bookings (booking_no, user_id, status, data, claim_hash, updated_at) VALUES (?, ?, ?, ?, NULL, ?)"
  ).bind(no, userId, status, JSON.stringify(booking), new Date().toISOString()).run();
}

function req(path, { method = "GET", token, admin, body } = {}) {
  const headers = { Origin: ORIGIN };
  if (token) headers.Authorization = "Bearer " + token;
  if (admin) headers["X-Admin-Token"] = admin;
  if (body !== undefined) headers["Content-Type"] = "application/json";
  return worker.fetch(new Request("https://worker.example.com" + path, {
    method, headers, body: body !== undefined ? JSON.stringify(body) : undefined
  }), env);
}

before(async () => {
  db = createTestDb();
  env = {
    DB: db, RP_ID: "app.example.com", RP_NAME: "AMP.",
    ALLOWED_ORIGINS: ORIGIN, EXPECTED_ORIGINS: ORIGIN,
    MYPAGE_URL: ORIGIN + "/mypage.html",
    SESSION_SECRET: "test-secret", ADMIN_TOKEN: "test-admin"
  };
  aliceToken = await signSession(env, { id: "usr_alice", name: "Alice" });
  bobToken = await signSession(env, { id: "usr_bob", name: "Bob" });
  /* 利用中（1時間前に開始・24時間） */
  await insertBooking("AMP-TEST-1", "usr_alice", "in_use", -3600e3, 24);
  /* キー送付済みだが利用前ステータス */
  await insertBooking("AMP-TEST-2", "usr_alice", "key_sent", -3600e3, 24);
  /* in_use だが時間帯は明日 */
  await insertBooking("AMP-TEST-3", "usr_alice", "in_use", 24 * 3600e3, 24);
});

test("未認証は 401", async () => {
  const r = await req("/api/bookings/AMP-TEST-1/vehicle-command", {
    method: "POST", body: { command: "lock" }
  });
  assert.equal(r.status, 401);
});

test("他人の予約は 404", async () => {
  const r = await req("/api/bookings/AMP-TEST-1/vehicle-command", {
    method: "POST", token: bobToken, body: { command: "unlock" }
  });
  assert.equal(r.status, 404);
});

test("in_use 以外は 403", async () => {
  const r = await req("/api/bookings/AMP-TEST-2/vehicle-command", {
    method: "POST", token: aliceToken, body: { command: "climate_on" }
  });
  assert.equal(r.status, 403);
});

test("利用時間帯の外は 403", async () => {
  const r = await req("/api/bookings/AMP-TEST-3/vehicle-command", {
    method: "POST", token: aliceToken, body: { command: "climate_on" }
  });
  assert.equal(r.status, 403);
});

test("不正コマンド・温度・目的地は 400", async () => {
  for (const body of [
    { command: "honk" },
    { command: "set_temp", tempC: 40 },
    { command: "navigation", destination: "" }
  ]) {
    const r = await req("/api/bookings/AMP-TEST-1/vehicle-command", {
      method: "POST", token: aliceToken, body
    });
    assert.equal(r.status, 400, JSON.stringify(body));
  }
});

test("in_use かつ時間帯内は 202、pending 引き取りと結果反映", async () => {
  const r = await req("/api/bookings/AMP-TEST-1/vehicle-command", {
    method: "POST", token: aliceToken,
    body: { command: "set_temp", tempC: 22 }
  });
  assert.equal(r.status, 202);
  const { id } = await r.json();

  const noAdmin = await req("/admin/vehicle-commands/pending");
  assert.equal(noAdmin.status, 401);

  const pending = await req("/admin/vehicle-commands/pending", { admin: "test-admin" });
  assert.equal(pending.status, 200);
  const { commands } = await pending.json();
  assert.equal(commands.length, 1);
  assert.equal(commands[0].id, id);
  assert.equal(commands[0].params.tempC, 22);

  const result = await req(`/admin/vehicle-commands/${id}/result`, {
    method: "POST", admin: "test-admin", body: { ok: true, detail: "ok" }
  });
  assert.equal(result.status, 200);

  const st = await req(`/api/bookings/AMP-TEST-1/vehicle-command/${id}`, {
    token: aliceToken
  });
  assert.equal((await st.json()).status, "done");

  const other = await req(`/api/bookings/AMP-TEST-1/vehicle-command/${id}`, {
    token: bobToken
  });
  assert.equal(other.status, 404);
});
