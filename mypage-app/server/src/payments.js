/* ============================================================
   Stripe 本人確認（Identity）＋予約支払い（Checkout）API
   ------------------------------------------------------------
   - POST /api/identity/session（セッション or claim）:
     Stripe Identity の verification session を作成し、ホスト型の
     本人確認URLを返す。セッションIDと状態は stripe_identity_sessions
     に保存し、bookingRef があれば予約の stripe フィールドにも紐付ける。
     ウィザードのステップ2（支払いと同じ画面）でも本人確認を
     始められるよう、予約番号つきの場合は Checkout 系と同じ claim
     認可（src/booking-access.js）でも作成できる。その場合の記録は
     予約の所有者（ゲスト予約なら "guest"）名義になり、登録時の
     claim で本人へ付け替わる。
   - GET /api/identity/status（セッション or claim）:
     最新の本人確認セッションを Stripe から再取得して状態を反映する
     （webhook は使わず、戻り時・表示時の取得で足りる設計）。
     ゲスト時は bookingRef＋claim token で認可し、その予約に紐付く
     セッションの状態を返す。
   - POST /api/bookings/{bookingNo}/checkout（セッション or claim）:
     予約金額を pricing.js でサーバー側再計算し、Checkout session を
     作成する。クライアント申告額は受け取らない。
   - GET /api/bookings/{bookingNo}/payment-status（セッション or claim）:
     Checkout session を Stripe から再取得し、予約の支払い状態に反映。

   STRIPE_API_KEY 未設定の間は全エンドポイントが 503
   （error: "stripe_not_configured"）を返し、既存機能に影響しない。
   予約は本人のものだけ操作できる（他人の予約は存在を伏せて 404）。
   ウィザードが「ゲストのまま支払い→最後に登録」構成のため、
   Checkout 系はログインセッション（所有者）のほか、ゲスト予約の
   claim token（src/booking-access.js）でも認可できる。
   本人確認（Identity）も、予約番号つきの場合に限り claim 認可で
   利用できる（ステップ2でゲストのまま本人確認を始めるため）。
   予約番号なしの本人確認は従来どおりセッション必須。
   ============================================================ */
import { json, readJson, safeReturnTo, nowIso } from "./util.js";
import { sessionFromRequest } from "./session.js";
import { authorizeBooking } from "./booking-access.js";
import * as db from "./db.js";
import {
  stripeConfigured, StripeApiError,
  createIdentityVerificationSession, retrieveIdentityVerificationSession,
  createCheckoutSession, retrieveCheckoutSession
} from "./stripe.js";
import { computePriceJPY, planNameFor } from "./pricing.js";

function notConfigured(env, request) {
  return json(env, request, 503, { error: "stripe_not_configured" });
}

function stripeFailure(env, request, e) {
  if (e instanceof StripeApiError) {
    return json(env, request, 502, { error: "stripe_error", code: e.code });
  }
  throw e;
}

/* ---------- 予約の読み書き（bookings.data の JSON が本体） ---------- */

async function loadBooking(env, bookingNo) {
  if (!bookingNo) return null;
  const row = await env.DB.prepare(
    "SELECT data FROM bookings WHERE booking_no = ?"
  ).bind(bookingNo).first();
  if (!row) return null;
  try { return JSON.parse(row.data); } catch { return null; }
}

/* 予約の stripe フィールドへ部分更新して保存する */
async function patchBookingStripe(env, booking, patch) {
  booking.stripe = { ...(booking.stripe || {}), ...patch };
  booking.updatedAt = nowIso();
  await db.upsertBooking(env.DB, booking);
  return booking;
}

/* ---------- Identity（本人確認） ---------- */

export async function createIdentitySession(env, request) {
  if (!stripeConfigured(env)) return notConfigured(env, request);
  const body = (await readJson(request)) || {};
  const bookingRef = typeof body.bookingRef === "string" && body.bookingRef ? body.bookingRef : null;
  const returnUrl = safeReturnTo(env, body.returnTo);

  const session = await sessionFromRequest(env, request);
  let user = null;
  if (session) {
    user = await db.getUserById(env.DB, session.sub);
    if (!user) return json(env, request, 401, { error: "unauthorized" });
  }

  /* 予約番号つきの場合は、所有者セッション or claim token で認可を
     試みる。認可できれば操作主体は予約の所有者（ゲスト予約なら
     "guest"）になり、その予約へ紐付ける。認可できなくても
     ログイン中なら従来どおり本人のセッションとして作成する
     （予約への紐付けはしない）。未ログインで認可できなければ拒否。 */
  let actorId = user ? user.id : null;
  let linkedBooking = null;
  if (bookingRef) {
    const access = await authorizeBooking(env, request, bookingRef, body);
    if (access.booking) {
      linkedBooking = access.booking;
      actorId = access.userId;
    } else if (!user) {
      if (access.error === "unauthorized") {
        return json(env, request, 401, { error: "unauthorized" });
      }
      return json(env, request, 404, { error: "booking_not_found" });
    }
  }
  if (!actorId) return json(env, request, 401, { error: "unauthorized" });

  let vs;
  try {
    vs = await createIdentityVerificationSession(env, {
      returnUrl,
      /* メールの事前入力は、操作主体がログインユーザー本人のときだけ */
      email: user && actorId === user.id ? (user.email || null) : null,
      userId: actorId,
      bookingRef
    });
  } catch (e) {
    return stripeFailure(env, request, e);
  }

  const t = nowIso();
  await env.DB.prepare(
    `INSERT INTO stripe_identity_sessions (id, user_id, booking_ref, status, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)`
  ).bind(vs.id, actorId, bookingRef, vs.status || "requires_input", t, t).run();

  /* 認可済みの予約があれば、参照IDを紐付ける */
  if (linkedBooking) {
    await patchBookingStripe(env, linkedBooking, {
      identitySessionId: vs.id,
      identityStatus: vs.status || "requires_input"
    });
  }

  return json(env, request, 200, {
    ok: true,
    sessionId: vs.id,
    status: vs.status || "requires_input",
    url: vs.url || null
  });
}

export async function identityStatus(env, request) {
  if (!stripeConfigured(env)) return notConfigured(env, request);
  const session = await sessionFromRequest(env, request);

  const url = new URL(request.url);
  const bookingRef = url.searchParams.get("bookingRef") || null;

  /* 予約番号つきの場合は、所有者セッション or claim token で認可を
     試み、認可できればその予約の所有者名義のセッションを引く
     （ゲスト時は "guest" 名義）。未ログインで認可できなければ拒否。
     ログイン中でも引けなければ、従来の「本人の最新セッション」
     へフォールバックする。 */
  let row = null;
  let linkedBooking = null;
  let authorized = !!session;
  if (bookingRef) {
    const access = await authorizeBooking(env, request, bookingRef, null);
    if (access.booking) {
      authorized = true;
      linkedBooking = access.booking;
      row = await env.DB.prepare(
        `SELECT * FROM stripe_identity_sessions WHERE booking_ref = ? AND user_id = ?
         ORDER BY created_at DESC LIMIT 1`
      ).bind(bookingRef, access.userId).first();
    } else if (!session) {
      if (access.error === "unauthorized") {
        return json(env, request, 401, { error: "unauthorized" });
      }
      return json(env, request, 404, { error: "booking_not_found" });
    }
  }
  if (!row && session) {
    if (bookingRef) {
      row = await env.DB.prepare(
        `SELECT * FROM stripe_identity_sessions WHERE user_id = ? AND booking_ref = ?
         ORDER BY created_at DESC LIMIT 1`
      ).bind(session.sub, bookingRef).first();
    } else {
      row = await env.DB.prepare(
        `SELECT * FROM stripe_identity_sessions WHERE user_id = ?
         ORDER BY created_at DESC LIMIT 1`
      ).bind(session.sub).first();
    }
  }
  if (!row) {
    if (!authorized) return json(env, request, 401, { error: "unauthorized" });
    return json(env, request, 200, { ok: true, sessionId: null, status: "not_started", verified: false });
  }

  let vs;
  try {
    vs = await retrieveIdentityVerificationSession(env, row.id);
  } catch (e) {
    return stripeFailure(env, request, e);
  }
  const status = vs.status || row.status;
  if (status !== row.status) {
    await env.DB.prepare(
      "UPDATE stripe_identity_sessions SET status = ?, updated_at = ? WHERE id = ?"
    ).bind(status, nowIso(), row.id).run();
  }

  /* 予約に紐付いていれば状態を同期する（所有者はセッション記録の
     user_id。ゲスト時は "guest" で予約側と一致する） */
  if (row.booking_ref) {
    const booking = (linkedBooking && linkedBooking.bookingNo === row.booking_ref)
      ? linkedBooking
      : await loadBooking(env, row.booking_ref);
    if (booking && booking.userId === row.user_id &&
        booking.stripe && booking.stripe.identitySessionId === row.id) {
      await patchBookingStripe(env, booking, { identityStatus: status });
    }
  }

  return json(env, request, 200, {
    ok: true,
    sessionId: row.id,
    status,
    verified: status === "verified"
  });
}

/* ---------- Checkout（予約の支払い） ---------- */

/* success / cancel の戻り先（許可オリジン内のみ。safeReturnTo で検証） */
function checkoutReturnUrls(env, returnTo, bookingNo) {
  const base = safeReturnTo(env, returnTo);
  const mk = (result) => {
    const u = new URL(base);
    u.searchParams.set("checkout", result);
    u.searchParams.set("booking", bookingNo);
    return u.toString();
  };
  return { successUrl: mk("success"), cancelUrl: mk("cancel") };
}

export async function createBookingCheckout(env, request, bookingNo) {
  if (!stripeConfigured(env)) return notConfigured(env, request);
  const body = (await readJson(request)) || {};

  /* 所有者セッション or ゲスト予約の claim token で認可する */
  const access = await authorizeBooking(env, request, bookingNo, body);
  if (!access.booking) {
    if (access.error === "unauthorized") {
      return json(env, request, 401, { error: "unauthorized" });
    }
    return json(env, request, 404, { error: "booking_not_found" });
  }
  const booking = access.booking;
  const actorId = access.userId;

  /* 金額は予約内容からサーバー側で再計算する（申告額は受け取らない） */
  const amountJPY = computePriceJPY({
    date: booking.date,
    startTime: booking.startTime,
    durationHours: booking.durationHours
  });
  if (amountJPY === null) {
    return json(env, request, 400, { error: "price_not_computable" });
  }

  const user = access.via === "session" ? await db.getUserById(env.DB, actorId) : null;
  const { successUrl, cancelUrl } = checkoutReturnUrls(env, body.returnTo, bookingNo);
  const planName = planNameFor(booking.durationHours) || booking.planName || "レンタカー";
  const description = `AMP. レンタカー ${planName}（${booking.date}）`;

  let cs;
  try {
    cs = await createCheckoutSession(env, {
      amountJPY,
      description,
      successUrl,
      cancelUrl,
      email: user ? user.email : null,
      userId: actorId,
      bookingRef: bookingNo
    });
  } catch (e) {
    return stripeFailure(env, request, e);
  }

  const t = nowIso();
  await env.DB.prepare(
    `INSERT INTO stripe_checkout_sessions
       (id, user_id, booking_ref, amount_jpy, currency, status, payment_status, payment_intent_id, created_at, updated_at)
     VALUES (?, ?, ?, ?, 'jpy', ?, ?, ?, ?, ?)`
  ).bind(
    cs.id, actorId, bookingNo, amountJPY,
    cs.status || "open", cs.payment_status || "unpaid",
    typeof cs.payment_intent === "string" ? cs.payment_intent : null, t, t
  ).run();

  await patchBookingStripe(env, booking, {
    checkoutSessionId: cs.id,
    paymentStatus: cs.payment_status || "unpaid"
  });

  return json(env, request, 200, {
    ok: true,
    sessionId: cs.id,
    url: cs.url || null,
    amountJPY
  });
}

export async function bookingPaymentStatus(env, request, bookingNo) {
  if (!stripeConfigured(env)) return notConfigured(env, request);

  /* 所有者セッション or ゲスト予約の claim token で認可する */
  const access = await authorizeBooking(env, request, bookingNo, null);
  if (!access.booking) {
    if (access.error === "unauthorized") {
      return json(env, request, 401, { error: "unauthorized" });
    }
    return json(env, request, 404, { error: "booking_not_found" });
  }
  const booking = access.booking;

  /* 予約へのアクセス認可が済んでいるため、Checkout セッションは
     予約番号で引く（ゲスト作成→claim 後など user_id が変わっても
     同じセッションを追える） */
  const row = await env.DB.prepare(
    `SELECT * FROM stripe_checkout_sessions WHERE booking_ref = ?
     ORDER BY created_at DESC LIMIT 1`
  ).bind(bookingNo).first();
  if (!row) {
    return json(env, request, 200, {
      ok: true, sessionId: null, status: "not_started", paymentStatus: null, paid: false
    });
  }

  let cs;
  try {
    cs = await retrieveCheckoutSession(env, row.id);
  } catch (e) {
    return stripeFailure(env, request, e);
  }
  const status = cs.status || row.status;
  const paymentStatus = cs.payment_status || row.payment_status;
  const paymentIntentId =
    (typeof cs.payment_intent === "string" ? cs.payment_intent : null) || row.payment_intent_id;

  if (status !== row.status || paymentStatus !== row.payment_status ||
      paymentIntentId !== row.payment_intent_id) {
    await env.DB.prepare(
      `UPDATE stripe_checkout_sessions
       SET status = ?, payment_status = ?, payment_intent_id = ?, updated_at = ? WHERE id = ?`
    ).bind(status, paymentStatus, paymentIntentId, nowIso(), row.id).run();
  }

  const paid = paymentStatus === "paid" || paymentStatus === "no_payment_required";
  const patch = { checkoutSessionId: row.id, paymentStatus };
  if (paymentIntentId) patch.paymentId = paymentIntentId;
  if (paid && !(booking.stripe && booking.stripe.paidAt)) patch.paidAt = nowIso();
  await patchBookingStripe(env, booking, patch);

  return json(env, request, 200, {
    ok: true,
    sessionId: row.id,
    status,
    paymentStatus,
    paid,
    amountJPY: row.amount_jpy
  });
}
