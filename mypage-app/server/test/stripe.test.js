/* ============================================================
   Stripe 本人確認（Identity）＋支払い（Checkout）結合テスト
   ------------------------------------------------------------
   - Stripe API は env.STRIPE_FETCH へのモック注入で差し替える
     （実キー・実ネットワークは使わない）。
   - 検証観点:
     * STRIPE_API_KEY 未設定時は新エンドポイントが 503 を返し、
       既存機能（/health 等）に影響しない
     * 本人確認セッションの作成→状態取得（verified への反映）と
       予約 stripe フィールドへの紐付け
     * Checkout の金額は予約内容からサーバー側で再計算される
       （予約レコードの priceJPY が間違っていても正しい金額になる）
     * 他人の予約には触れない（404）
     * 支払い状態の取得で booking.stripe が paid に反映される
     * Stripe 側エラーは 502 + code で返る
   実行: npm test
   ============================================================ */
import { test, before } from "node:test";
import assert from "node:assert/strict";
import worker from "../worker.js";
import { createTestDb } from "./d1-shim.js";
import { createSoftwareAuthenticator } from "./software-authenticator.js";
import { computePriceJPY, isWeekendOrHoliday, planNameFor } from "../src/pricing.js";

const ORIGIN = "https://app.example.com";
const RP_ID = "app.example.com";
const TEST_KEY = "rk_test_dummy_key";

/* ---------- Stripe API モック ---------- */
const stripeMock = {
  seq: 0,
  identity: new Map(),   // id -> status
  checkout: new Map(),   // id -> { status, payment_status, payment_intent }
  lastIdentity: null,    // { params, auth }
  lastCheckout: null,    // { params, auth }
  failNext: null         // { status, code, message }
};

function stripeJson(status, obj) {
  return new Response(JSON.stringify(obj), {
    status, headers: { "Content-Type": "application/json" }
  });
}

async function fakeStripeFetch(url, init) {
  const path = new URL(url).pathname;
  if (stripeMock.failNext) {
    const f = stripeMock.failNext;
    stripeMock.failNext = null;
    return stripeJson(f.status, { error: { code: f.code, message: f.message } });
  }
  if (init.method === "POST" && path === "/v1/identity/verification_sessions") {
    const id = "vs_test_" + (++stripeMock.seq);
    stripeMock.identity.set(id, "requires_input");
    stripeMock.lastIdentity = {
      params: new URLSearchParams(init.body),
      auth: init.headers.Authorization
    };
    return stripeJson(200, { id, status: "requires_input", url: "https://verify.stripe.com/test/" + id });
  }
  const vsGet = path.match(/^\/v1\/identity\/verification_sessions\/(.+)$/);
  if (init.method === "GET" && vsGet) {
    const id = decodeURIComponent(vsGet[1]);
    if (!stripeMock.identity.has(id)) {
      return stripeJson(404, { error: { code: "resource_missing", message: "not found" } });
    }
    return stripeJson(200, { id, status: stripeMock.identity.get(id) });
  }
  if (init.method === "POST" && path === "/v1/checkout/sessions") {
    const id = "cs_test_" + (++stripeMock.seq);
    stripeMock.checkout.set(id, { status: "open", payment_status: "unpaid", payment_intent: null });
    stripeMock.lastCheckout = {
      params: new URLSearchParams(init.body),
      auth: init.headers.Authorization
    };
    return stripeJson(200, {
      id, status: "open", payment_status: "unpaid",
      url: "https://checkout.stripe.com/test/" + id, payment_intent: null
    });
  }
  const csGet = path.match(/^\/v1\/checkout\/sessions\/(.+)$/);
  if (init.method === "GET" && csGet) {
    const id = decodeURIComponent(csGet[1]);
    const s = stripeMock.checkout.get(id);
    if (!s) return stripeJson(404, { error: { code: "resource_missing", message: "not found" } });
    return stripeJson(200, { id, ...s });
  }
  return stripeJson(404, { error: { code: "resource_missing", message: "unknown path" } });
}

/* ---------- テスト環境 ---------- */
let db;
let env;      // キー設定あり
let envNoKey; // キー未設定

function baseEnv(database) {
  return {
    DB: database,
    RP_ID,
    RP_NAME: "AMP.",
    ALLOWED_ORIGINS: ORIGIN,
    EXPECTED_ORIGINS: ORIGIN,
    MYPAGE_URL: ORIGIN + "/mypage.html",
    FACEBOOK_APP_ID: "123456789012345",
    FACEBOOK_APP_SECRET: "test-fb-secret",
    SESSION_SECRET: "test-session-secret-0123456789abcdef",
    ADMIN_TOKEN: "test-admin-token"
  };
}

before(() => {
  db = createTestDb();
  env = { ...baseEnv(db), STRIPE_API_KEY: TEST_KEY, STRIPE_FETCH: fakeStripeFetch };
  envNoKey = baseEnv(createTestDb());
});

async function callWith(e, method, path, { body, token, headers = {} } = {}) {
  const h = { ...headers };
  if (body !== undefined) h["Content-Type"] = "application/json";
  if (token) h["Authorization"] = "Bearer " + token;
  h["Origin"] = ORIGIN;
  const res = await worker.fetch(new Request("https://amp-api.test" + path, {
    method,
    headers: h,
    body: body !== undefined ? JSON.stringify(body) : undefined
  }), e);
  const text = await res.text();
  let data = null;
  try { data = JSON.parse(text); } catch { /* noop */ }
  return { res, status: res.status, data, text };
}
const call = (method, path, opts) => callWith(env, method, path, opts);

async function registerUser(e, name, email) {
  const authenticator = createSoftwareAuthenticator({ rpId: RP_ID, origin: ORIGIN });
  const opt = await callWith(e, "POST", "/auth/webauthn/register/options", { body: { name, email } });
  assert.equal(opt.status, 200, "register/options: " + opt.text);
  const userId = Buffer.from(opt.data.options.user.id, "base64url").toString("utf8");
  const cred = authenticator.createCredential({ challenge: opt.data.options.challenge, userHandle: userId });
  const ver = await callWith(e, "POST", "/auth/webauthn/register/verify", {
    body: { flowId: opt.data.flowId, response: cred }
  });
  assert.equal(ver.status, 200, "register/verify: " + ver.text);
  return { token: ver.data.token, userId };
}

/* ---------- pricing（単体） ---------- */

test("料金再計算：平日・土日・祝日・不正な入力", () => {
  assert.equal(isWeekendOrHoliday("2026-11-16"), false); // 月曜
  assert.equal(isWeekendOrHoliday("2026-11-21"), true);  // 土曜
  assert.equal(isWeekendOrHoliday("2026-11-23"), true);  // 月曜だが祝日リスト
  assert.equal(computePriceJPY({ date: "2026-11-16", startTime: "10:00", durationHours: 6 }), 6000);
  assert.equal(computePriceJPY({ date: "2026-11-21", startTime: "10:00", durationHours: 12 }), 11000);
  assert.equal(computePriceJPY({ date: "2026-11-23", startTime: "10:00", durationHours: 6 }), 8000);
  assert.equal(computePriceJPY({ date: "2027-01-01", startTime: "10:00", durationHours: 24 }), 14000); // 祝日
  /* 複数日対応：8時間は12時間ブロックに寄せて計算される（月曜・平日） */
  assert.equal(computePriceJPY({ date: "2026-11-16", startTime: "10:00", durationHours: 8 }), 9000);
  assert.equal(computePriceJPY({ date: "2026-11-16", startTime: "10:00", durationHours: 169 }), null); // 7日超
  assert.equal(computePriceJPY({ date: "2026-11-16", startTime: "10:00", durationHours: 5 }), null);   // 最小6時間未満
  assert.equal(computePriceJPY({ date: "2026/11/16", startTime: "10:00", durationHours: 6 }), null);
  assert.equal(computePriceJPY({}), null);
  assert.equal(planNameFor(12), "12時間プラン");
  assert.equal(planNameFor(8), "8時間プラン");
  assert.equal(planNameFor(169), null);
});

/* ---------- キー未設定時 ---------- */

test("キー未設定：新エンドポイントは 503、既存機能は無事", async () => {
  const u = await registerUser(envNoKey, "未設定 太郎", "nokey@example.com");
  const idCreate = await callWith(envNoKey, "POST", "/api/identity/session", { token: u.token, body: {} });
  assert.equal(idCreate.status, 503);
  assert.equal(idCreate.data.error, "stripe_not_configured");
  const idStatus = await callWith(envNoKey, "GET", "/api/identity/status", { token: u.token });
  assert.equal(idStatus.status, 503);
  const co = await callWith(envNoKey, "POST", "/api/bookings/AMP-2026-9999/checkout", { token: u.token, body: {} });
  assert.equal(co.status, 503);
  const ps = await callWith(envNoKey, "GET", "/api/bookings/AMP-2026-9999/payment-status", { token: u.token });
  assert.equal(ps.status, 503);
  const health = await callWith(envNoKey, "GET", "/health");
  assert.equal(health.status, 200);
});

/* ---------- Identity ---------- */

let alice;
let identitySessionId;

test("本人確認：未ログインは 401", async () => {
  const anon = await call("POST", "/api/identity/session", { body: {} });
  assert.equal(anon.status, 401);
  const anonStatus = await call("GET", "/api/identity/status");
  assert.equal(anonStatus.status, 401);
});

test("本人確認：セッション作成で URL が返り、DBと Stripe 送信内容が正しい", async () => {
  alice = await registerUser(env, "山田 太郎", "stripe-alice@example.com");
  const before = await call("GET", "/api/identity/status", { token: alice.token });
  assert.equal(before.data.status, "not_started");

  const created = await call("POST", "/api/identity/session", { token: alice.token, body: {} });
  assert.equal(created.status, 200, created.text);
  assert.ok(created.data.sessionId);
  assert.ok(created.data.url && created.data.url.startsWith("https://verify.stripe.com/"));
  assert.equal(created.data.status, "requires_input");
  identitySessionId = created.data.sessionId;

  /* Stripe へ送られた内容（キー・種別・メタデータ） */
  assert.equal(stripeMock.lastIdentity.auth, "Bearer " + TEST_KEY);
  assert.equal(stripeMock.lastIdentity.params.get("type"), "document");
  assert.equal(stripeMock.lastIdentity.params.get("metadata[user_id]"), alice.userId);
  assert.equal(stripeMock.lastIdentity.params.get("provided_details[email]"), "stripe-alice@example.com");

  const row = db._sqlite.prepare(
    "SELECT * FROM stripe_identity_sessions WHERE id = ?"
  ).get(identitySessionId);
  assert.equal(row.user_id, alice.userId);
  assert.equal(row.status, "requires_input");
});

test("本人確認：状態取得で Stripe 側の verified が反映される", async () => {
  const mid = await call("GET", "/api/identity/status", { token: alice.token });
  assert.equal(mid.data.status, "requires_input");
  assert.equal(mid.data.verified, false);

  stripeMock.identity.set(identitySessionId, "verified");
  const done = await call("GET", "/api/identity/status", { token: alice.token });
  assert.equal(done.data.status, "verified");
  assert.equal(done.data.verified, true);

  const row = db._sqlite.prepare(
    "SELECT status FROM stripe_identity_sessions WHERE id = ?"
  ).get(identitySessionId);
  assert.equal(row.status, "verified");
});

test("本人確認：予約に紐付けると booking.stripe へ ID と状態が同期される", async () => {
  const booking = {
    bookingNo: "AMP-2026-0101", userId: alice.userId,
    status: "awaiting_insurance", date: "2026-11-21", startTime: "10:00", endTime: "22:00",
    durationHours: 12, planName: "12時間プラン", priceJPY: 11000,
    rateNote: "土日祝料金・充電代込み", vehicle: "Tesla Model 3", plate: "品川 342 り 802",
    pickup: "東京都中央区湊3-13-11", renterName: "山田 太郎", insurance: null,
    key: { sendAt: "2026-11-21T10:00+09:00", shareLink: null, invitationId: null }
  };
  const put = await call("PUT", "/admin/bookings/AMP-2026-0101", {
    body: booking, headers: { "X-Admin-Token": env.ADMIN_TOKEN }
  });
  assert.equal(put.status, 200, put.text);

  const created = await call("POST", "/api/identity/session", {
    token: alice.token, body: { bookingRef: "AMP-2026-0101" }
  });
  assert.equal(created.status, 200, created.text);
  const vsId = created.data.sessionId;

  const row1 = db._sqlite.prepare("SELECT data FROM bookings WHERE booking_no = ?").get("AMP-2026-0101");
  assert.equal(JSON.parse(row1.data).stripe.identitySessionId, vsId);

  stripeMock.identity.set(vsId, "verified");
  const st = await call("GET", "/api/identity/status?bookingRef=AMP-2026-0101", { token: alice.token });
  assert.equal(st.data.verified, true);
  const row2 = db._sqlite.prepare("SELECT data FROM bookings WHERE booking_no = ?").get("AMP-2026-0101");
  assert.equal(JSON.parse(row2.data).stripe.identityStatus, "verified");
});

/* ---------- Checkout ---------- */

const CHECKOUT_BOOKING = {
  bookingNo: "AMP-2026-0102",
  status: "awaiting_insurance",
  date: "2026-11-21",           // 土曜 → 土日祝料金
  startTime: "10:00", endTime: "22:00",
  durationHours: 12,
  planName: "12時間プラン",
  priceJPY: 1,                  // わざと誤った金額。再計算で 11000 になるはず
  rateNote: "土日祝料金・充電代込み",
  vehicle: "Tesla Model 3", plate: "品川 342 り 802",
  pickup: "東京都中央区湊3-13-11", renterName: "山田 太郎", insurance: null,
  key: { sendAt: "2026-11-21T10:00+09:00", shareLink: null, invitationId: null }
};
let checkoutSessionId;

test("支払い：金額はサーバー側で再計算され、予約レコードの誤金額に引きずられない", async () => {
  const put = await call("PUT", "/admin/bookings/AMP-2026-0102", {
    body: { ...CHECKOUT_BOOKING, userId: alice.userId },
    headers: { "X-Admin-Token": env.ADMIN_TOKEN }
  });
  assert.equal(put.status, 200, put.text);

  const beforeStatus = await call("GET", "/api/bookings/AMP-2026-0102/payment-status", { token: alice.token });
  assert.equal(beforeStatus.data.status, "not_started");
  assert.equal(beforeStatus.data.paid, false);

  const created = await call("POST", "/api/bookings/AMP-2026-0102/checkout", {
    token: alice.token, body: {}
  });
  assert.equal(created.status, 200, created.text);
  assert.equal(created.data.amountJPY, 11000, "土曜12時間は土日祝料金 11000");
  assert.ok(created.data.url && created.data.url.startsWith("https://checkout.stripe.com/"));
  checkoutSessionId = created.data.sessionId;

  /* Stripe へ送られた金額・通貨・メタデータ */
  const p = stripeMock.lastCheckout.params;
  assert.equal(p.get("line_items[0][price_data][unit_amount]"), "11000");
  assert.equal(p.get("line_items[0][price_data][currency]"), "jpy");
  assert.equal(p.get("mode"), "payment");
  assert.equal(p.get("metadata[booking_no]"), "AMP-2026-0102");

  const srow = db._sqlite.prepare(
    "SELECT * FROM stripe_checkout_sessions WHERE id = ?"
  ).get(checkoutSessionId);
  assert.equal(srow.amount_jpy, 11000);
  assert.equal(srow.booking_ref, "AMP-2026-0102");

  const brow = db._sqlite.prepare("SELECT data FROM bookings WHERE booking_no = ?").get("AMP-2026-0102");
  const saved = JSON.parse(brow.data);
  assert.equal(saved.stripe.checkoutSessionId, checkoutSessionId);
  assert.equal(saved.stripe.paymentStatus, "unpaid");
});

test("支払い：他人の予約・存在しない予約は 404", async () => {
  const bob = await registerUser(env, "他人 次郎", "stripe-bob@example.com");
  const others = await call("POST", "/api/bookings/AMP-2026-0102/checkout", { token: bob.token, body: {} });
  assert.equal(others.status, 404);
  const othersStatus = await call("GET", "/api/bookings/AMP-2026-0102/payment-status", { token: bob.token });
  assert.equal(othersStatus.status, 404);
  const missing = await call("POST", "/api/bookings/AMP-2026-9999/checkout", { token: alice.token, body: {} });
  assert.equal(missing.status, 404);
});

test("支払い：状態取得で paid が予約の stripe フィールドへ反映される", async () => {
  const unpaid = await call("GET", "/api/bookings/AMP-2026-0102/payment-status", { token: alice.token });
  assert.equal(unpaid.data.paymentStatus, "unpaid");
  assert.equal(unpaid.data.paid, false);

  const s = stripeMock.checkout.get(checkoutSessionId);
  s.status = "complete";
  s.payment_status = "paid";
  s.payment_intent = "pi_test_1";

  const paid = await call("GET", "/api/bookings/AMP-2026-0102/payment-status", { token: alice.token });
  assert.equal(paid.data.paid, true);
  assert.equal(paid.data.paymentStatus, "paid");
  assert.equal(paid.data.amountJPY, 11000);

  const brow = db._sqlite.prepare("SELECT data FROM bookings WHERE booking_no = ?").get("AMP-2026-0102");
  const saved = JSON.parse(brow.data);
  assert.equal(saved.stripe.paymentStatus, "paid");
  assert.equal(saved.stripe.paymentId, "pi_test_1");
  assert.ok(saved.stripe.paidAt);

  /* マイページ向けレスポンスでは stripe フィールドが除去される（既存仕様の維持） */
  const mine = await call("GET", "/bookings/me", { token: alice.token });
  const target = mine.data.bookings.find((b) => b.bookingNo === "AMP-2026-0102");
  assert.ok(target);
  assert.equal(target.stripe, undefined);
});

/* ---------- Stripe エラー ---------- */

test("Stripe 側エラーは 502 + code で返る", async () => {
  stripeMock.failNext = { status: 400, code: "parameter_invalid_empty", message: "bad param" };
  const failed = await call("POST", "/api/identity/session", { token: alice.token, body: {} });
  assert.equal(failed.status, 502);
  assert.equal(failed.data.error, "stripe_error");
  assert.equal(failed.data.code, "parameter_invalid_empty");
});

/* ---------- progress 要約（GET /bookings/me） ---------- */

test("progress：既存フローの支払い済み予約も paid / verified と要約される", async () => {
  const mine = await call("GET", "/bookings/me", { token: alice.token });
  const t = mine.data.bookings.find((b) => b.bookingNo === "AMP-2026-0102");
  assert.ok(t);
  assert.equal(t.progress.payment, "paid");
  /* alice は本人確認済み（verified なセッションあり） */
  assert.equal(t.progress.identity, "verified");
  /* 要約に内部ID・セッションIDが含まれないこと */
  assert.deepEqual(Object.keys(t.progress).sort(), ["identity", "payment"]);
});

test("progress：未払い・未確認の仮予約は unpaid / unverified", async () => {
  const carol = await registerUser(env, "進捗 三郎", "stripe-carol@example.com");
  const created = await call("POST", "/api/bookings", {
    token: carol.token,
    body: { date: "2026-11-16", startTime: "10:00", durationHours: 6 }
  });
  assert.equal(created.status, 200, created.text);
  const mine = await call("GET", "/bookings/me", { token: carol.token });
  const t = mine.data.bookings.find((b) => b.bookingNo === created.data.bookingNo);
  assert.ok(t);
  assert.deepEqual(t.progress, { payment: "unpaid", identity: "unverified" });
  assert.equal(t.stripe, undefined);
});

test("progress：支払い完了で paid、本人確認完了で verified に変わる（新フロー通し）", async () => {
  const dave = await registerUser(env, "進捗 四郎", "stripe-dave@example.com");
  const created = await call("POST", "/api/bookings", {
    token: dave.token,
    body: { date: "2026-11-16", startTime: "12:00", durationHours: 12 }
  });
  assert.equal(created.status, 200, created.text);
  const no = created.data.bookingNo;
  const progressOf = async () => {
    const mine = await call("GET", "/bookings/me", { token: dave.token });
    const t = mine.data.bookings.find((b) => b.bookingNo === no);
    assert.ok(t, "bookings/me に仮予約が含まれる");
    return t.progress;
  };

  /* Checkout 作成直後（未払い） */
  const co = await call("POST", "/api/bookings/" + no + "/checkout", { token: dave.token, body: {} });
  assert.equal(co.status, 200, co.text);
  assert.deepEqual(await progressOf(), { payment: "unpaid", identity: "unverified" });

  /* 支払い完了 → payment-status で同期 → paid（本人確認はまだ） */
  const s = stripeMock.checkout.get(co.data.sessionId);
  s.status = "complete";
  s.payment_status = "paid";
  s.payment_intent = "pi_test_dave";
  const ps = await call("GET", "/api/bookings/" + no + "/payment-status", { token: dave.token });
  assert.equal(ps.data.paid, true);
  assert.deepEqual(await progressOf(), { payment: "paid", identity: "unverified" });

  /* 本人確認（支払いの後・予約番号つき）→ verified */
  const idn = await call("POST", "/api/identity/session", {
    token: dave.token, body: { bookingRef: no }
  });
  assert.equal(idn.status, 200, idn.text);
  stripeMock.identity.set(idn.data.sessionId, "verified");
  const ist = await call("GET", "/api/identity/status?bookingRef=" + no, { token: dave.token });
  assert.equal(ist.data.verified, true);
  assert.deepEqual(await progressOf(), { payment: "paid", identity: "verified" });
});
