/* ============================================================
   AMP. 予約ウィザード — 登録・仮予約・お支払い・本人確認モジュール
   ------------------------------------------------------------
   ウィザードの構成（オーナー決定で変更）:
     ステップ1: 日時（登録・保険プラン選択はここには無い）
     ステップ2: 登録・お支払い ← 本モジュールが担当
     ステップ3: 保険（プラン選択＋加入確認・スクショ判定表示）
     ステップ4: 申し込み完了

   役割:
   - ステップ2で初めてマイページ登録（パスキー / Facebook）を出す。
     未ログインなら登録UIを表示し、登録完了後に仮予約
     （POST /api/bookings）を作成して「お支払いへ進む」を有効化する。
     ログイン済みなら登録UIは出さず、そのまま仮予約作成→支払いへ。
     登録の実処理は wizard-auth.js の AmpAuth.registerMethod を使う。
   - 「お支払いへ進む」を Worker の Stripe Checkout エンドポイント
     （/api/bookings/{bookingNo}/checkout）へ接続する。
   - 本人確認（Stripe Identity）は「支払いの後」（オーナー決定）。
     支払い完了後（Checkout から戻ったタイミング）で本人確認が
     未完了なら、保険ステップ（ステップ3）と完了画面（ステップ4）に
     本人確認の案内とボタンを表示する。マイページの予約カードにも
     同じ条件でボタンが出る（mypage.js）。
   - config.js の BOOKING_LIVE が false の間は完全に無効：
     ボタンは index.html の「準備中」表示・無効状態のままで、
     このモジュールは何もしない（DOMも書き換えない）。
   - BOOKING_LIVE を true にすると、読み込み時にステップ2の
     ダミーボタン（span）が実ボタンに置き換わり、「現在は準備中です」
     の案内が隠れる。有効化の前提は Worker 側の STRIPE_API_KEY 登録と
     migrations/0002_stripe.sql の適用（server/README.md 参照）。
   - 金額はサーバー側で再計算されるため、ここでは金額を一切送らない。
   - 予約番号は、ステップ2で支払いを開始する前に、このモジュールが
     POST /api/bookings で仮予約レコード（provisional）を作成して
     setBookingRef() で保持する（sessionStorage にも保存し、Stripe
     からの戻りでも使えるようにする）。サーバー側で同一内容の
     仮予約は冪等に返されるため、再作成でも重複しない。仮予約の
     入力は日時・開始時刻・利用時間のみで、保険プランは含まない
     （保険プランは支払い後の保険ステップで選ぶ）。
   - 選択値（日付・開始時刻・利用時間）は index.html のウィザード状態
     （グローバル変数 booking：ステップ1の確定処理で設定済み）から
     取得し、無ければ DOM の選択要素（bk-time / bk-dur）と
     calSelected にフォールバックする。どちらでも確定できない場合は
     作成しない。

   依存：config.js → auth-client.js → wizard-auth.js → 本モジュール
   の順に読み込むこと。
   ============================================================ */
window.AmpBooking = (function () {
  "use strict";

  var C = window.AmpAuthClient;
  var REF_KEY = "amp.booking.no";
  var bookingRef = null;
  /* このページセッションで仮予約を作成したときの選択キー。
     戻り復元された予約番号（createdFor === null）は内容照合せず信頼する */
  var createdFor = null;
  var paymentBtn = null;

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
    /* ステップ2用と、本人確認欄（保険ステップ・完了画面）用の受け皿に書く */
    ["step3-booking-note", "cf-identity-note", "ins-identity-note"].forEach(function (id) {
      var el = document.getElementById(id);
      if (el) { el.textContent = text || ""; el.style.display = text ? "block" : "none"; }
    });
  }
  function regNote3(text) {
    var el = document.getElementById("step3-reg-note");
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
  function selectionKey(sel) {
    return sel ? (sel.date + "|" + sel.startTime + "|" + sel.durationHours) : null;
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
        createdFor = selectionKey(sel);
        return { mode: "ok", bookingNo: data.bookingNo };
      }
      return { mode: "error" };
    }).catch(function (e) {
      note(C.friendlyError(e));
      return { mode: "error" };
    });
  }

  /* 支払い/本人確認の前提として、予約番号が使える状態にする。
     既存の予約番号が現在の選択と一致すれば再利用し、未作成なら
     ログイン済みのときだけ仮予約を作成する。未ログインなら
     登録UIのあるステップ2で登録を完了してもらう（ここでは作らない）。
     戻り値: {mode:"ok", bookingNo} | {mode:"not-signed-in"} |
             {mode:"no-booking"} | {mode:"error"} */
  function ensureBooking() {
    var sel = currentSelection();
    var no = getBookingRef();
    if (no && (!createdFor || !sel || createdFor === selectionKey(sel))) {
      return Promise.resolve({ mode: "ok", bookingNo: no });
    }
    return C.me().then(function (user) {
      if (user) return createProvisional();
      note("お支払い・本人確認にはマイページ登録が必要です。「登録・お支払い」のステップで登録を完了してから、もう一度お試しください。");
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

  /* ==========================================================
     ステップ2：マイページ登録UI（BOOKING_LIVE のときだけ注入）
     ========================================================== */
  function setPaymentEnabled(v) {
    if (paymentBtn) paymentBtn.disabled = !v;
  }
  function setRegButtonsVisible(v) {
    ["btn-reg-passkey", "btn-reg-facebook"].forEach(function (id) {
      var b = document.getElementById(id);
      if (!b) return;
      var p = b.parentNode;
      if (p && p.tagName === "P") { p.style.display = v ? "" : "none"; }
      else { b.style.display = v ? "" : "none"; }
    });
  }
  function setRegButtonsEnabled(v) {
    ["btn-reg-passkey", "btn-reg-facebook"].forEach(function (id) {
      var b = document.getElementById(id);
      if (b) b.disabled = !v;
    });
  }
  function setRegUiSignedIn() {
    setRegButtonsVisible(false);
    var done = document.getElementById("step3-reg-done");
    if (done) done.style.display = "";
  }
  function setRegUiSignedOut() {
    setRegButtonsVisible(true);
    var done = document.getElementById("step3-reg-done");
    if (done) done.style.display = "none";
  }
  function markMethods(user) {
    if (typeof window.markRegDone !== "function" || !user) return;
    if (user.hasPasskey) window.markRegDone("passkey");
    if (user.facebookLinked) window.markRegDone("facebook");
  }

  function buildRegBlock(beforeNode) {
    if (document.getElementById("step3-reg")) return;
    var paySpan = document.getElementById("btn-payment");
    var anchor = beforeNode || (paySpan && paySpan.parentNode);
    if (!anchor || !anchor.parentNode) return;
    var box = document.createElement("div");
    box.id = "step3-reg";
    box.style.marginTop = "22px";
    box.innerHTML =
      '<p id="step3-reg-done" style="display:none;font-size:13px;color:var(--text)">マイページ登録は完了しています。</p>' +
      '<p><button type="button" class="btn-main" id="btn-reg-passkey">パスキーで登録する</button></p>' +
      '<p style="margin-top:12px"><button type="button" class="btn-main" id="btn-reg-facebook">Facebookで登録する</button></p>' +
      '<p id="step3-reg-note" style="font-size:13px;color:var(--sub);margin-top:12px;display:none"></p>';
    anchor.parentNode.insertBefore(box, anchor);
    var pk = box.querySelector("#btn-reg-passkey");
    var fb = box.querySelector("#btn-reg-facebook");
    if (pk) pk.addEventListener("click", function () { startStep3Registration("passkey"); });
    if (fb) fb.addEventListener("click", function () { startStep3Registration("facebook"); });
  }

  /* 登録が完了したら、仮予約を作成して支払いを有効化する */
  function afterRegistered() {
    setRegUiSignedIn();
    regNote3("");
    return ensureBooking().then(function (r) {
      if (r.mode === "ok") setPaymentEnabled(true);
      return r;
    });
  }

  function handleStep3RegResult(res) {
    if (!res) return;
    if (res.methods) {
      if (res.methods.passkey && typeof window.markRegDone === "function") window.markRegDone("passkey");
      if (res.methods.facebook && typeof window.markRegDone === "function") window.markRegDone("facebook");
    }
    if (res.mode === "signup-completed" || res.mode === "passkey-added" || res.mode === "already-signed-in") {
      afterRegistered();
    } else if (res.mode === "facebook-redirect") {
      /* OAuth へ遷移中。そのままページを離れる */
    } else if (res.mode === "facebook-unavailable") {
      regNote3("Facebook登録は現在準備中のためご利用いただけません。パスキーでの登録をお願いします。");
    } else if (res.mode === "deferred") {
      regNote3("お支払いにはマイページ登録が必要です。登録を完了してからお支払いへお進みください。");
    } else {
      regNote3("マイページ登録を完了できませんでした。もう一度お試しください。");
    }
  }

  /* ステップ2の登録ボタンから呼ばれる。実処理は wizard-auth.js。 */
  function startStep3Registration(key) {
    if (!window.AmpAuth || typeof window.AmpAuth.registerMethod !== "function") {
      regNote3("登録を開始できませんでした。通信環境をご確認のうえ、もう一度お試しください。");
      return Promise.resolve({ mode: "error" });
    }
    setRegButtonsEnabled(false);
    return window.AmpAuth.registerMethod(key, window.booking || {}).then(function (res) {
      setRegButtonsEnabled(true);
      handleStep3RegResult(res);
      return res;
    }).catch(function () {
      setRegButtonsEnabled(true);
      regNote3("マイページ登録を完了できませんでした。もう一度お試しください。");
      return { mode: "error" };
    });
  }

  /* ステップ2に入ったときに index.html から呼ばれる。
     ログイン済みなら登録UIを出さず仮予約を作成して支払いを有効化し、
     未ログインなら登録UIを出し、支払いは無効のままにする。 */
  function preparePayment() {
    if (!live()) return Promise.resolve({ mode: "preparing" });
    setPaymentEnabled(false);
    return C.me().then(function (user) {
      if (user) {
        markMethods(user);
        setRegUiSignedIn();
        return ensureBooking().then(function (r) {
          if (r.mode === "ok") setPaymentEnabled(true);
          return r;
        });
      }
      setRegUiSignedOut();
      return { mode: "not-signed-in" };
    }).catch(function () {
      setRegUiSignedOut();
      return { mode: "error" };
    });
  }

  /* BOOKING_LIVE のときだけ、ステップ2のダミーを実ボタンへ置き換え、
     登録UIを注入する。本人確認は支払いの後のため、このステップでは
     本人確認ボタンを出さず、お支払いボタンだけを置く（有効化は
     preparePayment / 登録完了後に行う）。 */
  function activatePaymentPane() {
    if (!live()) return;
    var noteBox = document.getElementById("step3-preparing-note");
    if (noteBox) noteBox.style.display = "none";

    /* 本人確認ボタン（ダミー）はこのステップでは非表示にする */
    var idSpan = document.getElementById("btn-identity");
    var idWrap = null;
    if (idSpan) {
      idSpan.style.display = "none";
      idWrap = idSpan.parentNode;
      if (idWrap && idWrap.tagName === "P") idWrap.style.display = "none";
    }

    /* 登録UIは本人確認ダミーの直前に差し込む */
    buildRegBlock(idWrap && idWrap.tagName === "P" ? idWrap : null);

    var mk = function (spanId, label, handler) {
      var span = document.getElementById(spanId);
      if (!span) return;
      var btn = document.createElement("button");
      btn.type = "button";
      btn.id = spanId;
      btn.className = span.className;
      btn.textContent = label;
      btn.addEventListener("click", function () {
        btn.disabled = true;
        handler().then(function () { btn.disabled = false; });
      });
      span.replaceWith(btn);
      return btn;
    };
    paymentBtn = mk("btn-payment", "お支払いへ進む", startPayment) || null;
    /* 支払いは「登録完了＋仮予約作成」が済むまで有効化しない */
    setPaymentEnabled(false);

    var anchor = document.getElementById("btn-payment");
    if (anchor && anchor.parentNode) {
      if (!document.getElementById("step3-order-note")) {
        var guide = document.createElement("p");
        guide.id = "step3-order-note";
        guide.style.cssText = "font-size:13px;color:var(--sub);margin-top:12px";
        guide.textContent = "お支払い完了後に本人確認（免許証）へ進みます。お支払いが終わると、次の「保険」ステップと完了画面、マイページから本人確認ができます。";
        anchor.parentNode.appendChild(guide);
      }
      if (!document.getElementById("step3-booking-note")) {
        var p = document.createElement("p");
        p.id = "step3-booking-note";
        p.style.cssText = "font-size:13px;color:var(--sub);margin-top:12px;display:none";
        anchor.parentNode.appendChild(p);
      }
    }
  }

  /* ==========================================================
     本人確認の案内（支払い完了後：保険ステップ＋完了画面）
     ========================================================== */
  function fillIdentityGuidance(boxId, textId, btnId, paid, identity) {
    var box = document.getElementById(boxId);
    if (!box) return;
    if (!paid) { box.style.display = "none"; return; }
    var verified = !!(identity && identity.verified);
    var text = document.getElementById(textId);
    var btn = document.getElementById(btnId);
    if (verified) {
      if (text) text.textContent = "お支払いと本人確認が完了しています。";
      if (btn) btn.style.display = "none";
    } else {
      if (text) text.textContent = "お支払いが完了しました。続いて、運転免許証による本人確認をお願いします（スマートフォンで免許証を撮影するだけ、通常1〜3分ほどで終わります）。";
      if (btn) btn.style.display = "";
    }
    box.style.display = "";
  }

  /* 支払い・本人確認の最新状態を、保険ステップと完了画面の
     本人確認欄の両方へ反映する（未払いなら両方とも出さない）。 */
  function applyIdentityGuidance(st) {
    var paid = !!(st && st.payment && st.payment.paid);
    var identity = st && st.identity;
    fillIdentityGuidance("ins-identity", "ins-identity-text", "ins-identity-btn", paid, identity);
    fillIdentityGuidance("cf-identity", "cf-identity-text", "cf-identity-btn", paid, identity);
    if (paid) {
      /* 完了画面の仮の番号を、実際の予約番号で直す */
      var no = getBookingRef();
      var cfNo = document.getElementById("cf-no");
      if (no && cfNo) cfNo.textContent = no;
    }
  }

  function refreshIdentityGuidance() {
    if (!live()) return Promise.resolve(null);
    return refreshStatuses().then(function (st) {
      applyIdentityGuidance(st);
      return st;
    }).catch(function () { return null; });
  }

  /* 互換用：完了画面の本人確認欄だけを「支払い済み」前提で埋める */
  function showCompletionIdentity(identity) {
    applyIdentityGuidance({ payment: { paid: true }, identity: identity });
  }

  /* Checkout の success 戻り（?checkout=success&booking=...）を検知し、
     支払い状態を確認して、paid なら「保険」ステップ（ステップ3）へ進め、
     本人確認の案内を反映する。本人確認から戻った場合も同じURLで
     戻るため、そのときは verified 表示に切り替わる。 */
  function handleReturn() {
    if (!live()) return;
    var qs;
    try { qs = new URLSearchParams(location.search || ""); } catch (e) { return; }
    if (qs.get("checkout") !== "success") return;
    var no = qs.get("booking") || getBookingRef();
    if (!no) return;
    setBookingRef(no);
    refreshStatuses().then(function (st) {
      if (!st || !st.payment || !st.payment.paid) return;
      if (typeof window.goStep === "function") window.goStep(3);
      applyIdentityGuidance(st);
    }).catch(function () { /* 確認できなくても画面は壊さない */ });
  }

  /* 本人確認ボタンの配線（保険ステップ・完了画面の両方） */
  function wireIdentityButtons() {
    ["cf-identity-btn", "ins-identity-btn"].forEach(function (id) {
      var btn = document.getElementById(id);
      if (!btn || btn.dataset.ampWired) return;
      btn.dataset.ampWired = "1";
      btn.addEventListener("click", function () {
        btn.disabled = true;
        startIdentity().then(function () { btn.disabled = false; });
      });
    });
  }

  if (typeof document !== "undefined") {
    if (document.readyState === "loading") {
      document.addEventListener("DOMContentLoaded", function () {
        activatePaymentPane();
        wireIdentityButtons();
        handleReturn();
      });
    } else {
      activatePaymentPane();
      wireIdentityButtons();
      handleReturn();
    }
  }

  return {
    live: live,
    setBookingRef: setBookingRef,
    getBookingRef: getBookingRef,
    startIdentity: startIdentity,
    startPayment: startPayment,
    refreshStatuses: refreshStatuses,
    onEnterPayment: preparePayment,
    refreshIdentityGuidance: refreshIdentityGuidance
  };
})();
