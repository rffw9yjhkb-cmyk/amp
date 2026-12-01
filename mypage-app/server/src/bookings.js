/* ============================================================
   予約データAPI + セッション確認
   ------------------------------------------------------------
   - GET /bookings/me（セッション必須）：本人の予約だけを返す。
     内部管理用フィールド（stripe / userId / statusHistory）は除去。
     代わりに支払い・本人確認の進捗要約 progress
     （{ payment: "paid"|"unpaid", identity: "verified"|"unverified" }）
     を付ける。要約は予約の stripe フィールドと stripe 系テーブルの
     保存済み記録から算出し、セッションID等の内部IDは含めない。
     本人確認は「人」単位の確認のため、本人の verified なセッションが
     1件でもあれば全予約で verified とみなす。
   - POST /api/bookings（セッション任意）：ウィザードのお支払い
     ステップで、仮予約レコード（status: provisional）を作成する。
     金額は src/pricing.js でサーバー側再計算し、クライアント
     申告額は受け取らない。ログイン中なら本人の予約として作成し、
     同一ユーザー・同一内容の provisional があればそれを返す（冪等）。
     セッションが無い場合はゲスト予約として作成し、claim token を
     発行してレスポンスでのみ返す（サーバーにはハッシュだけ保存。
     src/booking-access.js 参照）。ゲスト予約の所有者は "guest"。
     支払い・本人確認の完了後は、オーナー側フローが管理APIで
     awaiting_insurance へ遷移させる想定。
   - POST /api/bookings/{bookingNo}/claim（セッション必須＋
     claim token 提示）：ゲスト予約をログインユーザーに紐付ける。
     同じユーザーの再 claim は成功扱い（冪等）。別のユーザーに
     紐付け済みの予約は claim できない（409）。
   - PUT /admin/bookings/{bookingNo}（X-Admin-Token 必須）：
     オーナー側フローが予約レコードを作成/更新する。
     ボディは docs/data-model.md の Booking 形式（所有者は userId）。
   - GET /auth/me（セッション必須）：ログイン中ユーザーの公開情報と
     利用中の認証手段（hasPasskey / facebookLinked）を返す。
   - POST /auth/logout：セッション Cookie を消す（トークン自体は
     stateless なため、フロント側でも破棄すること）。
   ============================================================ */
import * as db from "./db.js";
import { json, readJson, nowIso, randomToken } from "./util.js";
import { sessionFromRequest, clearSessionCookie } from "./session.js";
import {
  computePriceJPY, planNameFor, segmentIsWeekendOrHoliday, isValidDurationHours
} from "./pricing.js";
import { rentalWindowFromBooking } from "./insurance-judgement.js";
import {
  GUEST_USER_ID, hashClaimToken, authorizeBooking
} from "./booking-access.js";

/* 仮予約の固定値（docs/data-model.md の例・既存レコードに合わせる） */
const FIXED_VEHICLE = "Tesla Model 3";
const FIXED_PLATE = "品川 342 り 802";
const FIXED_PICKUP = "東京都中央区湊3-13-11";

export async function authMe(env, request) {
  const session = await sessionFromRequest(env, request);
  if (!session) return json(env, request, 401, { error: "unauthorized" });
  const user = await db.getUserById(env.DB, session.sub);
  if (!user) return json(env, request, 401, { error: "unauthorized" });
  const creds = await db.listCredentialsByUser(env.DB, user.id);
  return json(env, request, 200, {
    user: {
      id: user.id,
      name: user.name,
      email: user.email,
      hasPasskey: creds.length > 0,
      facebookLinked: !!user.facebook_id
    }
  });
}

export async function authLogout(env, request) {
  return json(env, request, 200, { ok: true }, { "Set-Cookie": clearSessionCookie() });
}

export async function bookingsMe(env, request) {
  const session = await sessionFromRequest(env, request);
  if (!session) return json(env, request, 401, { error: "unauthorized" });

  const all = await db.listBookingsByUser(env.DB, session.sub);
  const visible = all.filter((b) => b.status !== "cancelled");

  /* 支払い・本人確認の進捗要約の材料（stripe 系テーブルの保存済み記録）。
     ここでは Stripe へ再取得しに行かない。最新化は payment-status /
     identity-status エンドポイントが担う。 */
  const payLatest = new Map(); /* booking_ref -> payment_status（最新） */
  const idLatest = new Map();  /* booking_ref -> status（最新） */
  let userIdentityVerified = false;
  try {
    const co = await env.DB.prepare(
      "SELECT booking_ref, payment_status FROM stripe_checkout_sessions WHERE user_id = ? ORDER BY created_at DESC"
    ).bind(session.sub).all();
    for (const r of co.results || []) {
      if (r.booking_ref && !payLatest.has(r.booking_ref)) {
        payLatest.set(r.booking_ref, r.payment_status);
      }
    }
    const idn = await env.DB.prepare(
      "SELECT booking_ref, status FROM stripe_identity_sessions WHERE user_id = ? ORDER BY created_at DESC"
    ).bind(session.sub).all();
    for (const r of idn.results || []) {
      if (r.status === "verified") userIdentityVerified = true;
      if (r.booking_ref && !idLatest.has(r.booking_ref)) {
        idLatest.set(r.booking_ref, r.status);
      }
    }
  } catch { /* stripe 系テーブルが無い環境では予約側の記録だけで算出する */ }

  const isPaid = (v) => v === "paid" || v === "no_payment_required";
  const bookings = visible.map((b) => {
    const stripe = b.stripe || {};
    const payment = (isPaid(stripe.paymentStatus) || isPaid(payLatest.get(b.bookingNo)))
      ? "paid" : "unpaid";
    const identity = (stripe.identityStatus === "verified" ||
      idLatest.get(b.bookingNo) === "verified" || userIdentityVerified)
      ? "verified" : "unverified";
    const copy = { ...b };
    delete copy.stripe;
    delete copy.userId;
    delete copy.statusHistory;
    copy.progress = { payment, identity };
    return copy;
  });
  bookings.sort((a, b) => (a.date < b.date ? 1 : -1));
  return json(env, request, 200, { bookings });
}

export async function adminPutBooking(env, request, bookingNo) {
  if (!env.ADMIN_TOKEN || request.headers.get("X-Admin-Token") !== env.ADMIN_TOKEN) {
    return json(env, request, 403, { error: "forbidden" });
  }
  const body = await readJson(request);
  if (!body || body.bookingNo !== bookingNo || !body.userId) {
    return json(env, request, 400, { error: "bookingNo / userId required" });
  }
  const user = await db.getUserById(env.DB, body.userId);
  if (!user) return json(env, request, 400, { error: "userId not found" });
  body.updatedAt = new Date().toISOString();
  await db.upsertBooking(env.DB, body);
  return json(env, request, 200, { ok: true, bookingNo });
}

/* ---------- 仮予約の作成（POST /api/bookings） ---------- */

/* "6:00" / "06:00" を "06:00" に正規化する。不正な形式は null。 */
function normalizeStartTime(v) {
  if (typeof v !== "string") return null;
  const m = v.match(/^(\d{1,2}):([0-5]\d)$/);
  if (!m) return null;
  const h = Number(m[1]);
  if (h > 23) return null;
  return String(h).padStart(2, "0") + ":" + m[2];
}

/* date + startTime + durationHours から終了の日付 "YYYY-MM-DD" と
   時刻 "HH:MM" を求める（暦日ベースの単純加算。JST は DST が無いため
   この naive な計算で実時刻と一致する。24時間プランでは終了時刻が
   開始時刻と同値になり、終了日は翌日になる） */
function computeEndDateTime(date, startTime, durationHours) {
  const [y, mo, d] = date.split("-").map(Number);
  const [hh, mm] = startTime.split(":").map(Number);
  const end = new Date(Date.UTC(y, mo - 1, d, hh, mm) + durationHours * 3600 * 1000);
  const p2 = (n) => String(n).padStart(2, "0");
  return {
    endDate: `${end.getUTCFullYear()}-${p2(end.getUTCMonth() + 1)}-${p2(end.getUTCDate())}`,
    endTime: p2(end.getUTCHours()) + ":" + p2(end.getUTCMinutes())
  };
}

/* ---------- 空き判定（ブロック日・既存予約との重なり） ---------- */

/* 貸出不可日の正本はサイトの availability.json（GitHub Pages）。
   取得できない場合はブロック日なしとして扱う（フェイルオープン：
   空き判定のために予約作成自体を止めない）。テストでは
   env.AVAILABILITY_FETCH / env.AVAILABILITY_URL で差し替え可能。 */
const DEFAULT_AVAILABILITY_URL =
  "https://rffw9yjhkb-cmyk.github.io/amp/availability.json";

async function fetchBlockedDates(env) {
  try {
    const fetcher = env.AVAILABILITY_FETCH || fetch;
    const url = env.AVAILABILITY_URL || DEFAULT_AVAILABILITY_URL;
    const init = (typeof AbortSignal !== "undefined" && AbortSignal.timeout)
      ? { signal: AbortSignal.timeout(3000) } : {};
    const res = await fetcher(url, init);
    if (!res || !res.ok) return [];
    const j = await res.json();
    return Array.isArray(j && j.unavailable) ? j.unavailable : [];
  } catch {
    return [];
  }
}

/* [開始, 終了) が触れる JST の暦日をすべて返す（終了が 0:00 ちょうどの
   場合はその日には触れない） */
function touchedDates(date, startTime, durationHours) {
  const [y, mo, d] = date.split("-").map(Number);
  const [hh, mm] = startTime.split(":").map(Number);
  const startMs = Date.UTC(y, mo - 1, d, hh, mm);
  const endMs = startMs + durationHours * 3600 * 1000;
  const p2 = (n) => String(n).padStart(2, "0");
  const out = [];
  for (let t = Date.UTC(y, mo - 1, d); t < endMs; t += 24 * 3600 * 1000) {
    const dt = new Date(t);
    out.push(`${dt.getUTCFullYear()}-${p2(dt.getUTCMonth() + 1)}-${p2(dt.getUTCDate())}`);
  }
  return out;
}

/* 重なりを禁止する既存予約のステータス：
   provisional（未払いの仮押さえ）と cancelled は対象外。
   それ以外（awaiting_insurance / confirmed / key_sent / in_use /
   returned 等の確定済み予約）と重なる場合は作成を拒否する。 */
const NON_BLOCKING_STATUSES = new Set(["provisional", "cancelled"]);

/**
 * 新規予約 [date, startTime, +durationHours) の空きを判定する。
 * @returns {Promise<null | {error: string, message: string}>}
 *          null = 空きあり。オブジェクト = 拒否理由。
 */
async function checkAvailability(env, { date, startTime, durationHours }) {
  const blocked = await fetchBlockedDates(env);
  if (blocked.length) {
    const hit = touchedDates(date, startTime, durationHours)
      .find((d) => blocked.includes(d));
    if (hit) {
      return {
        error: "date_unavailable",
        message: "ご指定の期間には貸出できない日が含まれています。別の日時でお試しください。"
      };
    }
  }
  const start = new Date(`${date}T${startTime}:00+09:00`).getTime();
  const end = start + durationHours * 3600 * 1000;
  const { results } = await env.DB.prepare(
    "SELECT status, data FROM bookings"
  ).all();
  for (const row of results || []) {
    if (NON_BLOCKING_STATUSES.has(row.status)) continue;
    let other;
    try { other = JSON.parse(row.data); } catch { continue; }
    const w = rentalWindowFromBooking(other);
    if (!w) continue;
    const oStart = new Date(w.start).getTime();
    const oEnd = new Date(w.end).getTime();
    if (start < oEnd && oStart < end) {
      return {
        error: "date_unavailable",
        message: "ご指定の期間は既にご予約が入っています。別の日時でお試しください。"
      };
    }
  }
  return null;
}

/* その年の既存 bookingNo の最大連番（無ければ 0） */
async function maxBookingSeq(database, year) {
  const { results } = await database.prepare(
    "SELECT booking_no FROM bookings WHERE booking_no LIKE ?"
  ).bind(`AMP-${year}-%`).all();
  let max = 0;
  for (const r of results || []) {
    const m = String(r.booking_no).match(/-(\d+)$/);
    if (m) max = Math.max(max, Number(m[1]));
  }
  return max;
}

export async function createBooking(env, request) {
  /* セッションがあれば本人の予約、無ければゲスト予約として作る。
     セッショントークンがあるのにユーザーが引けない場合は
     ゲストに格下げせず 401（壊れたセッションを黙って通さない）。 */
  const session = await sessionFromRequest(env, request);
  let user = null;
  if (session) {
    user = await db.getUserById(env.DB, session.sub);
    if (!user) return json(env, request, 401, { error: "unauthorized" });
  }
  const isGuest = !user;
  const ownerId = user ? user.id : GUEST_USER_ID;

  const body = (await readJson(request)) || {};
  const durationHours = Number(body.durationHours);
  /* 6時間〜7日（168時間）の整数のみ。複数日も可（料金は pricing.js が
     24時間ブロック＋端数で再計算する） */
  if (!isValidDurationHours(durationHours)) {
    return json(env, request, 400, { error: "invalid_duration" });
  }
  const startTime = normalizeStartTime(body.startTime);
  if (!startTime) {
    return json(env, request, 400, { error: "invalid_start_time" });
  }
  /* 金額はサーバー側で再計算する（日付の妥当性検証も兼ねる） */
  const priceJPY = computePriceJPY({ date: body.date, startTime, durationHours });
  if (priceJPY === null) {
    return json(env, request, 400, { error: "invalid_date" });
  }
  const date = body.date;

  /* 冪等性：ログイン中は、同一内容の仮予約が既にあれば
     新規作成せずそれを返す。ゲストは識別できないため冪等化しない
     （フロントが予約番号＋claim token を保持して再利用する）。 */
  if (user) {
    const mine = await db.listBookingsByUser(env.DB, user.id);
    const existing = mine.find((b) =>
      b.status === "provisional" &&
      b.date === date && b.startTime === startTime && b.durationHours === durationHours
    );
    if (existing) {
      return json(env, request, 200, {
        ok: true, bookingNo: existing.bookingNo, priceJPY: existing.priceJPY, status: existing.status
      });
    }
  }

  /* 空き判定：[開始, 終了) が触れる全日について、ブロック日と
     確定済み予約との重なりをチェックする（冪等な再作成は上の分岐で
     既に返しているため、ここに来るのは新規作成のみ） */
  const conflict = await checkAvailability(env, { date, startTime, durationHours });
  if (conflict) {
    return json(env, request, 409, conflict);
  }

  /* ゲスト予約には claim token を発行する（平文はレスポンスでのみ
     返し、サーバーにはハッシュだけを保存する） */
  const claimToken = isGuest ? randomToken(32) : null;
  const claimHash = isGuest ? await hashClaimToken(claimToken) : null;

  const year = date.slice(0, 4);
  const t = nowIso();
  const { endDate, endTime } = computeEndDateTime(date, startTime, durationHours);
  const booking = {
    bookingNo: null, /* 採番してから埋める */
    userId: ownerId,
    renterName: user ? user.name : null,
    status: "provisional",
    date,
    startTime,
    endDate,
    endTime,
    durationHours,
    planName: planNameFor(durationHours),
    priceJPY,
    /* 日区分ラベルは料金計算と同じ多数決方式（全期間を通して
       土日祝の時間が多い＝同点を含む → 土日祝料金）で付ける */
    rateNote: segmentIsWeekendOrHoliday(
      date,
      Number(startTime.split(":")[0]) * 60 + Number(startTime.split(":")[1]),
      durationHours
    ) ? "土日祝料金・充電代込み" : "平日料金・充電代込み",
    vehicle: FIXED_VEHICLE,
    plate: FIXED_PLATE,
    pickup: FIXED_PICKUP,
    insurance: null,
    key: {},
    stripe: {},
    source: "amp_direct",
    statusHistory: [{ status: "provisional", at: t, by: ownerId }],
    createdAt: t,
    updatedAt: t
  };

  /* 採番（年ごとの最大連番+1）。PK競合時は再採番してリトライする。
     upsert ではなく素の INSERT を使い、既存レコードを上書きしない。 */
  for (let attempt = 0; attempt < 5; attempt++) {
    const seq = (await maxBookingSeq(env.DB, year)) + 1;
    booking.bookingNo = `AMP-${year}-${String(seq).padStart(4, "0")}`;
    try {
      await env.DB.prepare(
        "INSERT INTO bookings (booking_no, user_id, status, data, claim_hash, updated_at) VALUES (?, ?, ?, ?, ?, ?)"
      ).bind(booking.bookingNo, booking.userId, booking.status, JSON.stringify(booking), claimHash, t).run();
      const out = {
        ok: true, bookingNo: booking.bookingNo, priceJPY, status: booking.status
      };
      if (isGuest) out.claimToken = claimToken;
      return json(env, request, 200, out);
    } catch (e) {
      /* PK競合（同時作成など）の可能性があるため再採番して再試行 */
      if (attempt === 4) throw e;
    }
  }
  return json(env, request, 500, { error: "booking_number_failed" });
}

/* ---------- ゲスト予約の claim（POST /api/bookings/{no}/claim） ---------- */

export async function claimBooking(env, request, bookingNo) {
  const session = await sessionFromRequest(env, request);
  if (!session) return json(env, request, 401, { error: "unauthorized" });
  const user = await db.getUserById(env.DB, session.sub);
  if (!user) return json(env, request, 401, { error: "unauthorized" });

  const body = (await readJson(request)) || {};
  const access = await authorizeBooking(env, request, bookingNo, body);
  if (!access.booking) {
    if (access.error === "not_found") {
      return json(env, request, 404, { error: "booking_not_found" });
    }
    /* 所有者が別ユーザーで token も一致しない場合は存在を伏せる。
       ただし予約自体が「別の実ユーザーに紐付け済み」と分かる場合は
       409 を返す（下の分岐）。ここに来るのは token 不一致の
       ゲスト予約＝存在を伏せて 404。 */
    const row = await env.DB.prepare(
      "SELECT user_id FROM bookings WHERE booking_no = ?"
    ).bind(bookingNo).first();
    if (row && row.user_id !== GUEST_USER_ID) {
      return json(env, request, 409, { error: "already_claimed" });
    }
    return json(env, request, 404, { error: "booking_not_found" });
  }

  const booking = access.booking;

  /* 既に自分の予約なら冪等に成功（再 claim） */
  if (booking.userId === user.id) {
    return json(env, request, 200, { ok: true, bookingNo, claimed: true });
  }
  /* 自分以外の実ユーザーの予約は、token が一致しても claim しない */
  if (booking.userId !== GUEST_USER_ID) {
    return json(env, request, 409, { error: "already_claimed" });
  }
  /* ここに来るのは via: "claim" で token が一致したゲスト予約のみ
     （authorizeBooking は所有者セッションか token 一致でしか
     booking を返さない） */

  const t = nowIso();
  booking.userId = user.id;
  if (!booking.renterName) booking.renterName = user.name;
  booking.statusHistory = [
    ...(booking.statusHistory || []),
    { status: booking.status, at: t, by: user.id, event: "claim" }
  ];
  booking.updatedAt = t;
  await db.upsertBooking(env.DB, booking);

  /* claim token を失効させ、ゲスト名義で作られた参照レコード
     （Checkout セッション・本人確認セッション・保険アップロード）を
     本人へ付け替える。これで /bookings/me の進捗要約やマイページの
     保険表示にもゲスト時代の記録がそのまま現れる。 */
  await env.DB.prepare(
    "UPDATE bookings SET claim_hash = NULL WHERE booking_no = ?"
  ).bind(bookingNo).run();
  try {
    await env.DB.prepare(
      "UPDATE stripe_checkout_sessions SET user_id = ? WHERE booking_ref = ? AND user_id = ?"
    ).bind(user.id, bookingNo, GUEST_USER_ID).run();
    await env.DB.prepare(
      "UPDATE stripe_identity_sessions SET user_id = ? WHERE booking_ref = ? AND user_id = ?"
    ).bind(user.id, bookingNo, GUEST_USER_ID).run();
    await env.DB.prepare(
      "UPDATE insurance_uploads SET user_id = ? WHERE booking_ref = ? AND user_id = ?"
    ).bind(user.id, bookingNo, GUEST_USER_ID).run();
  } catch { /* stripe/保険テーブルが無い環境では付け替え不要 */ }

  return json(env, request, 200, { ok: true, bookingNo, claimed: true });
}
