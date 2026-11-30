/* ============================================================
   AMP. 予約ウィザード — 本人確認・お支払い（Stripe）モジュール
   ------------------------------------------------------------
   役割:
   - ステップ3の「ご本人様確認をはじめる」「お支払いへ進む」を
     Worker の Stripe 系エンドポイント（/api/identity/session、
     /api/bookings/{bookingNo}/checkout）へ接続する配線だけを提供する。
   - config.js の BOOKING_LIVE が false の間は完全に無効：
     ボタンは index.html の「準備中」表示・無効状態のままで、
     このモジュールは何もしない（DOMも書き換えない）。
   - BOOKING_LIVE を true にすると、読み込み時にステップ3の
     ダミーボタン（span）が実ボタンに置き換わり、「現在は準備中です」
     の案内が隠れる。有効化の前提は Worker 側の STRIPE_API_KEY 登録と
     migrations/0002_stripe.sql の適用（server/README.md 参照）。
   - 金額はサーバー側で再計算されるため、ここでは金額を一切送らない。
   - 予約番号は、ステップ3で本人確認/支払いを開始する前に、この
     モジュールが POST /api/bookings で仮予約レコード（provisional）を
     作成して setBookingRef() で保持する（sessionStorage にも保存し、
     Stripe からの戻りでも使えるようにする）。サーバー側で同一内容の
     仮予約は冪等に返されるため、再クリックでも重複作成しない。
   - 未ログインの場合は、先に wizard-auth.js の既存フロー
     （AmpAuth.onStep1Continue）で登録/ログインを完了させてから
     仮予約を作成する。登録が完了しなかった場合は開始しない。
   - 選択値（日付・開始時刻・利用時間）は index.html のウィザード状態
     （グローバル変数 booking：goStep2() で確定済み）から取得し、
     無ければ DOM の選択要素（bk-time / bk-dur）と calSelected に
     フォールバックする。どちらでも確定できない場合は作成しない。

   依存：config.js → auth-client.js → wizard-auth.js → 本モジュール
   の順に読み込むこと。
   ============================================================ */
window.AmpBooking = (function () {
  "use strict";

  var C = window.AmpAuthClient;
  var REF_KEY = "amp.booking.no";
  var bookingRef = null;

  function live() {
    return typeof window.AMP_BOOKING_LIVE === "function" && window.AMP_BOOKING_LIVE();
  }

  function setBookingRef(no) {
    bookingRef = no || null;
    try {
      if (no) { sessionStorage.setItem(REF_KEY, no); }
      else { sessionStorage.removeItem(REF_KEY); }
    } catch (e) { /* 保存できなくてもメモリ上の値で継続できる */ }
    return bookingRef;
  }
  function getBookingRef() {
    if (bookingRef) return bookingRef;
    try { bookingRef = sessionStorage.getItem(REF_KEY); } catch (e) { /* noop */ }
    return bookingRef;
  }

  function note(text) {
    var el = document.getElementById("step3-booking-note");
    if (el) { el.textContent = text || ""; el.style.display = text ? "block" : "none"; }
  }

  /* ウィザードの現在の選択値 { date, startTime, durationHours } を返す。
     取得元は index.html の状態管理（グローバル変数 booking）に合わせ、
     無ければ DOM の選択要素とカレンダーの選択日から補う。
     確定できない場合は null（推測で予約を作らない）。 */
  function currentSelection() {
    var b = window.booking || {};
    var date = b.date || "";
    var time = b.time || "";
    var dur = parseInt(b.dur, 10) || 0;
    if (!date || !time || !dur) {
      var tEl = document.getElementById("bk-time");
      var dEl = document.getElementById("bk-dur");
      if (!time && tEl) time = tEl.value || "";
      if (!dur && dEl) dur = parseInt(dEl.value || "0", 10) || 0;
      if (!date && typeof window.calSelected === "string") date = window.calSelected || "";
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return null;
    if (!time) return null;
    if (dur !== 6 && dur !== 12 && dur !== 24) return null;
    return { date: date, startTime: time, durationHours: dur };
  }

  /* 仮予約レコードを作成し、予約番号を保持する */
  function createProvisional() {
    var sel = currentSelection();
    if (!sel) {
      note("ご予約内容（日付・時間・利用時間）を確認できませんでした。お手数ですが、ステップ1から選び直してください。");
      return Promise.resolve({ mode: "no-booking" });
    }
    return C.createBooking(sel).then(function (data) {
      if (data && data.bookingNo) {
        setBookingRef(data.bookingNo);
        return { mode: "ok", bookingNo: data.bookingNo };
      }
      return { mode: "error" };
    }).catch(function (e) {
      note(C.friendlyError(e));
      return { mode: "error" };
    });
  }

  /* 本人確認/支払いの前提として、予約番号が使える状態にする。
     未作成なら仮予約を作成する。未ログインなら wizard-auth.js の
     既存フローで登録/ログインを完了させてから作成する。
     戻り値: {mode:"ok", bookingNo} | {mode:"not-signed-in"} |
             {mode:"redirect"}（Facebook OAuth へ遷移中） |
             {mode:"no-booking"} | {mode:"error"} */
  function ensureBooking() {
    var no = getBookingRef();
    if (no) return Promise.resolve({ mode: "ok", bookingNo: no });
    return C.me().then(function (user) {
      if (user) return createProvisional();
      if (window.AmpAuth && typeof window.AmpAuth.onStep1Continue === "function") {
        return window.AmpAuth.onStep1Continue(window.booking || {}).then(function (res) {
          if (res && res.mode === "facebook-redirect") return { mode: "redirect" };
          return C.me().then(function (u2) {
            if (!u2) {
              note("ご本人様確認・お支払いにはマイページ登録（ログイン）が必要です。ステップ1で登録を完了してから、もう一度お試しください。");
              return { mode: "not-signed-in" };
            }
            return createProvisional();
          });
        });
      }
      note("ご本人様確認・お支払いにはマイページ登録（ログイン）が必要です。ステップ1で登録を完了してから、もう一度お試しください。");
      return { mode: "not-signed-in" };
    });
  }

  /* 本人確認を開始する。成功時は Stripe のホスト型画面へ遷移する。 */
  function startIdentity() {
    if (!live()) return Promise.resolve({ mode: "preparing" });
    return ensureBooking().then(function (r) {
      if (r.mode !== "ok") return r;
      return C.createIdentitySession(getBookingRef()).then(function (data) {
        if (data && data.url) { location.href = data.url; return { mode: "redirect" }; }
        return { mode: "error" };
      });
    }).catch(function (e) {
      note(C.friendlyError(e));
      return { mode: "error" };
    });
  }

  /* お支払いを開始する。成功時は Stripe Checkout へ遷移する。 */
  function startPayment() {
    if (!live()) return Promise.resolve({ mode: "preparing" });
    return ensureBooking().then(function (r) {
      if (r.mode !== "ok") return r;
      return C.createCheckoutSession(r.bookingNo).then(function (data) {
        if (data && data.url) { location.href = data.url; return { mode: "redirect" }; }
        return { mode: "error" };
      });
    }).catch(function (e) {
      note(C.friendlyError(e));
      return { mode: "error" };
    });
  }

  /* Stripe から戻ったとき用：本人確認・支払いの最新状態を取得する */
  function refreshStatuses() {
    if (!live()) return Promise.resolve(null);
    var no = getBookingRef();
    var jobs = [C.identityStatus(no || undefined).catch(function () { return null; })];
    if (no) jobs.push(C.paymentStatus(no).catch(function () { return null; }));
    return Promise.all(jobs).then(function (r) {
      return { identity: r[0], payment: r[1] || null };
    });
  }

  /* BOOKING_LIVE のときだけ、ステップ3のダミーを実ボタンへ置き換える */
  function activateStep3() {
    if (!live()) return;
    var noteBox = document.getElementById("step3-preparing-note");
    if (noteBox) noteBox.style.display = "none";

    var mk = function (spanId, label, handler) {
      var span = document.getElementById(spanId);
      if (!span) return;
      var btn = document.createElement("button");
      btn.type = "button";
      btn.className = span.className;
      btn.textContent = label;
      btn.addEventListener("click", function () {
        btn.disabled = true;
        handler().then(function () { btn.disabled = false; });
      });
      span.replaceWith(btn);
    };
    mk("btn-identity", "ご本人様確認をはじめる", startIdentity);
    mk("btn-payment", "お支払いへ進む", startPayment);

    if (!document.getElementById("step3-booking-note")) {
      var p = document.createElement("p");
      p.id = "step3-booking-note";
      p.style.cssText = "font-size:13px;color:var(--sub);margin-top:12px;display:none";
      var anchor = document.getElementById("btn-payment");
      if (anchor && anchor.parentNode) anchor.parentNode.appendChild(p);
    }
  }

  if (typeof document !== "undefined") {
    if (document.readyState === "loading") {
      document.addEventListener("DOMContentLoaded", activateStep3);
    } else {
      activateStep3();
    }
  }

  return {
    live: live,
    setBookingRef: setBookingRef,
    getBookingRef: getBookingRef,
    startIdentity: startIdentity,
    startPayment: startPayment,
    refreshStatuses: refreshStatuses
  };
})();
