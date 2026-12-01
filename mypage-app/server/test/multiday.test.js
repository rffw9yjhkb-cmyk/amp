/* ============================================================
   複数日予約（最大7日）テスト
   ------------------------------------------------------------
   オーナー決定の料金ルールと空き判定の検証：
   - 料金 = 24時間ブロック×日数 ＋ 端数（≦6h→6h、≦12h→12h、
     >12h→24hブロック）。各セグメントの日区分は、その時間帯の
     うち平日の暦日に属する時間と土日祝の暦日に属する時間の
     多い方で決める（多数決。同点は土日祝）。
   - 合計24時間以上の場合、2つ目以降のセグメントは20%OFF。
   - 最小6時間・最大168時間（7日）。7日超は 400 invalid_duration。
   - 空き判定：[開始, 終了) が触れる全日のブロック日（貸出不可日）と、
     確定済み予約（provisional / cancelled 以外）との重なりを 409 で拒否。
     provisional 同士は重なってもよい（未払いの仮押さえはブロックしない）。
   - 保険判定の期間窓は durationHours から全期間を出す。
   実行: npm test
   ============================================================ */
import { test, before } from "node:test";
import assert from "node:assert/strict";
import worker from "../worker.js";
import { createTestDb } from "./d1-shim.js";
import { createSoftwareAuthenticator } from "./software-authenticator.js";
import { computePriceJPY, planNameFor } from "../src/pricing.js";
import { rentalWindowFromBooking } from "../src/insurance-judgement.js";

const ORIGIN = "https://app.example.com";
const RP_ID = "app.example.com";

let db;
let env;
let alice;
let bob;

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
    ADMIN_TOKEN: "test-admin-token",
    /* 貸出不可日は 2026-12-26 のみとして差し替える */
    AVAILABILITY_FETCH: async () => ({
      ok: true,
      json: async () => ({ unavailable: ["2026-12-26"] })
    })
  };
}

before(() => {
  db = createTestDb();
  env = baseEnv(db);
});

async function call(method, path, { body, token, headers = {} } = {}) {
  const h = { ...headers };
  if (body !== undefined) h["Content-Type"] = "application/json";
  if (token) h["Authorization"] = "Bearer " + token;
  h["Origin"] = ORIGIN;
  const res = await worker.fetch(new Request("https://amp-api.test" + path, {
    method,
    headers: h,
    body: body !== undefined ? JSON.stringify(body) : undefined
  }), env);
  const text = await res.text();
  let data = null;
  try { data = JSON.parse(text); } catch { /* noop */ }
  return { res, status: res.status, data, text };
}

async function registerUser(name, email) {
  const authenticator = createSoftwareAuthenticator({ rpId: RP_ID, origin: ORIGIN });
  const opt = await call("POST", "/auth/webauthn/register/options", { body: { name, email } });
  assert.equal(opt.status, 200, "register/options: " + opt.text);
  const userId = Buffer.from(opt.data.options.user.id, "base64url").toString("utf8");
  const cred = authenticator.createCredential({ challenge: opt.data.options.challenge, userHandle: userId });
  const ver = await call("POST", "/auth/webauthn/register/verify", {
    body: { flowId: opt.data.flowId, response: cred }
  });
  assert.equal(ver.status, 200, "register/verify: " + ver.text);
  return { token: ver.data.token, userId };
}

function bookingRow(bookingNo) {
  const row = db._sqlite.prepare("SELECT * FROM bookings WHERE booking_no = ?").get(bookingNo);
  return row ? { ...row, parsed: JSON.parse(row.data) } : null;
}

/* ---------- 料金（単体） ---------- */

test("複数日料金：平日開始30時間 = 24h平日 + 6h平日×0.8（2日目割引）", () => {
  /* 2026-11-16（月）10:00開始30h：24hブロック ¥12,000 ＋
     端数6h（火曜10:00〜16:00・平日）¥6,000×0.8 = ¥4,800 */
  assert.equal(computePriceJPY({ date: "2026-11-16", startTime: "10:00", durationHours: 30 }), 16800);
});

test("複数日料金：木曜10:00から48時間（多数決で両ブロック平日）", () => {
  /* ブロック1 木14h＋金10h＝平日のみ ¥12,000。
     ブロック2 金14h（平日）vs 土10h（土日祝）→ 平日が多数で
     ¥12,000×0.8 = ¥9,600 */
  assert.equal(computePriceJPY({ date: "2026-11-19", startTime: "10:00", durationHours: 48 }), 21600);
});

test("複数日料金：金曜開始48時間 = 平日ブロック + 土日ブロック×0.8", () => {
  /* 2026-11-20（金）10:00開始：ブロック1 金14h vs 土10h → 平日
     ¥12,000。ブロック2 土・日で土日祝 ¥14,000×0.8 = ¥11,200 */
  assert.equal(computePriceJPY({ date: "2026-11-20", startTime: "10:00", durationHours: 48 }), 23200);
});

test("複数日料金：金曜21:00から24時間は土日祝が多数", () => {
  /* 金曜分3h（平日）vs 土曜分21h（土日祝）→ 土日祝 ¥14,000 */
  assert.equal(computePriceJPY({ date: "2026-11-20", startTime: "21:00", durationHours: 24 }), 14000);
});

test("複数日料金：金曜12:00から24時間は同点で土日祝扱い", () => {
  /* 金曜分12h vs 土曜分12h → 同点は土日祝 ¥14,000 */
  assert.equal(computePriceJPY({ date: "2026-11-20", startTime: "12:00", durationHours: 24 }), 14000);
});

test("複数日料金：7日ちょうど（168時間）", () => {
  /* 2026-11-16（月）10:00開始：ブロック単価は平日×5＋土日祝×2
     （金曜開始ブロックは平日14h＞土10hで平日扱い）。
     1ブロック目 ¥12,000 ＋ 残り6ブロック（平日¥12,000×4＋
     土日祝¥14,000×2 = ¥76,000）×0.8 = ¥60,800 */
  assert.equal(computePriceJPY({ date: "2026-11-16", startTime: "10:00", durationHours: 168 }), 72800);
});

test("複数日料金：端数の寄せ（7h→12h、13h→24h、25h→24h+6h×0.8）", () => {
  assert.equal(computePriceJPY({ date: "2026-11-16", startTime: "10:00", durationHours: 7 }), 9000);
  assert.equal(computePriceJPY({ date: "2026-11-16", startTime: "10:00", durationHours: 13 }), 12000);
  /* 25h：24h ¥12,000 ＋ 端数1h分を6hパックで ¥6,000×0.8 = ¥4,800 */
  assert.equal(computePriceJPY({ date: "2026-11-16", startTime: "10:00", durationHours: 25 }), 16800);
});

test("複数日料金：7日超・6時間未満は null、プラン名", () => {
  assert.equal(computePriceJPY({ date: "2026-11-16", startTime: "10:00", durationHours: 169 }), null);
  assert.equal(computePriceJPY({ date: "2026-11-16", startTime: "10:00", durationHours: 5 }), null);
  assert.equal(planNameFor(48), "2日間プラン");
  assert.equal(planNameFor(168), "7日間プラン");
  assert.equal(planNameFor(30), "30時間プラン");
  assert.equal(planNameFor(24), "24時間プラン");
});

/* ---------- 予約作成（結合） ---------- */

test("複数日予約：48時間が作成され、料金・終了日時・プラン名が入る", async () => {
  alice = await registerUser("複数日 花子", "multiday-alice@example.com");
  const created = await call("POST", "/api/bookings", {
    token: alice.token,
    body: { date: "2026-11-20", startTime: "10:00", durationHours: 48 } // 金曜開始
  });
  assert.equal(created.status, 200, created.text);
  assert.equal(created.data.priceJPY, 23200, "金曜開始24h（多数決で平日）12000 + 土日24h 14000×0.8=11200");
  const b = bookingRow(created.data.bookingNo).parsed;
  assert.equal(b.durationHours, 48);
  assert.equal(b.endDate, "2026-11-22");
  assert.equal(b.endTime, "10:00");
  assert.equal(b.planName, "2日間プラン");
});

test("複数日予約：7日ちょうどは作成でき、7日超は 400", async () => {
  const ok = await call("POST", "/api/bookings", {
    token: alice.token,
    body: { date: "2027-02-01", startTime: "10:00", durationHours: 168 } // 月曜開始
  });
  assert.equal(ok.status, 200, ok.text);
  /* 2/1（月）10:00開始：ブロック単価は平日×5＋土日祝×2（2/11は期間外）。
     12,000 ＋（12,000×4＋14,000×2）×0.8 = 72,800 */
  assert.equal(ok.data.priceJPY, 72800);

  const over = await call("POST", "/api/bookings", {
    token: alice.token,
    body: { date: "2027-03-01", startTime: "10:00", durationHours: 169 }
  });
  assert.equal(over.status, 400);
  assert.equal(over.data.error, "invalid_duration");
});

/* ---------- 空き判定：既存予約との重なり ---------- */

test("空き判定：確定済み予約と重なる期間は 409、接するだけなら作成できる", async () => {
  /* 確定済み予約（管理APIで作成）：2026-12-07（月）10:00 から48時間 */
  const confirmed = {
    bookingNo: "AMP-2026-9001",
    userId: alice.userId,
    status: "confirmed",
    date: "2026-12-07",
    startTime: "10:00",
    endTime: "10:00",
    durationHours: 48,
    planName: "2日間プラン",
    priceJPY: 24000,
    rateNote: "平日料金・充電代込み",
    vehicle: "Tesla Model 3",
    plate: "品川 342 り 802",
    pickup: "東京都中央区湊3-13-11",
    insurance: null,
    key: {},
    stripe: {},
    statusHistory: [{ status: "confirmed", at: "2026-12-01T00:00:00+09:00", by: "flow" }]
  };
  const put = await call("PUT", "/admin/bookings/AMP-2026-9001", {
    body: confirmed, headers: { "X-Admin-Token": env.ADMIN_TOKEN }
  });
  assert.equal(put.status, 200, put.text);

  /* 期間の途中（火曜12:00から6時間）は重なる */
  const overlap = await call("POST", "/api/bookings", {
    token: alice.token,
    body: { date: "2026-12-08", startTime: "12:00", durationHours: 6 }
  });
  assert.equal(overlap.status, 409, overlap.text);
  assert.equal(overlap.data.error, "date_unavailable");

  /* 終了ちょうど（水曜10:00）から始まる予約は重ならない */
  const adjacent = await call("POST", "/api/bookings", {
    token: alice.token,
    body: { date: "2026-12-09", startTime: "10:00", durationHours: 6 }
  });
  assert.equal(adjacent.status, 200, adjacent.text);

  /* 開始ちょうど（月曜10:00）に終わる予約も重ならない */
  const before = await call("POST", "/api/bookings", {
    token: alice.token,
    body: { date: "2026-12-07", startTime: "04:00", durationHours: 6 }
  });
  assert.equal(before.status, 200, before.text);
});

test("空き判定：provisional 同士は重なっても作成できる", async () => {
  bob = await registerUser("複数日 次郎", "multiday-bob@example.com");
  const a = await call("POST", "/api/bookings", {
    token: alice.token,
    body: { date: "2026-12-14", startTime: "10:00", durationHours: 24 }
  });
  assert.equal(a.status, 200, a.text);
  const b = await call("POST", "/api/bookings", {
    token: bob.token,
    body: { date: "2026-12-14", startTime: "10:00", durationHours: 24 }
  });
  assert.equal(b.status, 200, b.text);
  assert.notEqual(a.data.bookingNo, b.data.bookingNo);
});

/* ---------- 空き判定：ブロック日 ---------- */

test("空き判定：期間の途中に貸出不可日を含むと 409、含まなければ作成できる", async () => {
  /* モックの貸出不可日は 2026-12-26。12/24 10:00 から48時間は
     24・25・26日に触れるため拒否される */
  const hit = await call("POST", "/api/bookings", {
    token: alice.token,
    body: { date: "2026-12-24", startTime: "10:00", durationHours: 48 }
  });
  assert.equal(hit.status, 409, hit.text);
  assert.equal(hit.data.error, "date_unavailable");

  /* 24時間なら 24・25日だけに触れるため作成できる */
  const ok = await call("POST", "/api/bookings", {
    token: alice.token,
    body: { date: "2026-12-24", startTime: "10:00", durationHours: 24 }
  });
  assert.equal(ok.status, 200, ok.text);

  /* 貸出不可日そのものから始まる予約も拒否される */
  const onBlocked = await call("POST", "/api/bookings", {
    token: alice.token,
    body: { date: "2026-12-26", startTime: "10:00", durationHours: 6 }
  });
  assert.equal(onBlocked.status, 409, onBlocked.text);
});

/* ---------- 保険判定の期間窓 ---------- */

test("保険判定：複数日予約の期間窓は durationHours 全体になる", () => {
  const w = rentalWindowFromBooking({
    date: "2026-11-16", startTime: "10:00", endTime: "10:00", durationHours: 48
  });
  assert.equal(new Date(w.end).getTime() - new Date(w.start).getTime(), 48 * 3600 * 1000);
  /* durationHours が無い旧形式は従来どおり endTime ベース（24時間） */
  const legacy = rentalWindowFromBooking({
    date: "2026-11-16", startTime: "06:00", endTime: "06:00"
  });
  assert.equal(new Date(legacy.end).getTime() - new Date(legacy.start).getTime(), 24 * 3600 * 1000);
});
