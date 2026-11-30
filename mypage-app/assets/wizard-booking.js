/* ============================================================
   AMP. 予約ウィザード — 仮予約・お支払い・登録・本人確認モジュール
   ------------------------------------------------------------
   ウィザードの構成（オーナー決定で変更）:
     ステップ1: 日時
     ステップ2: お支払い（ゲストのまま） ← 本モジュールが担当
     ステップ3: 保険（プラン選択＋加入確認・スクショ判定表示）
     ステップ4: 登録（マイページ登録） ← 本モジュールが担当
     ステップ5: 申し込み完了（本人確認の案内＋マイページ導線）

   役割:
   - ステップ2では登録を求めない。仮予約（POST /api/bookings）を
     匿名（ゲスト）で作成し、Stripe Checkout で支払う。ゲスト作成時
     サーバーが claim token を発行し、auth-client.js が
     sessionStorage に保持する（その予約専用の認可トークン）。
     ログイン済みの場合は従来どおり本人の予約として作成される。
   - 保険ステップ（ステップ3）のアップロードは claim token 認可で
     予約番号に紐付く（auth-client.js がヘッダーを自動付与）。
   - 登録は最後（ステップ4）。登録完了後に claim
     （POST /api/bookings/{no}/claim）で予約をアカウントへ紐付け、
     完了ステップ（ステップ5）へ進む。登録の実処理は
     wizard-auth.js の AmpAuth.registerMethod を使う。
   - 本人確認（Stripe Identity）はステップ2でお支払いと同じ画面に
     置く（オーナー決定）：「Stripe 本人確認」「Stripe ご決済」の
     2ボタンを上下に並べ、どちらからでも始められ、それぞれの状態
     （未完了／確認中／完了）をその場に表示する。本人確認は
     予約番号つき claim 認可でゲストのまま開始できる（サーバー側で
     ゲスト名義に記録され、登録時の claim で本人へ付け替わる）。
     保険ステップへ進む条件は支払い完了のみで、本人確認は
     未完了でも進める。完了ステップとマイページの本人確認導線は
     バックストップとして残す。
   - config.js の BOOKING_LIVE が false の間は完全に無効：
     ボタンは index.html の「準備中」表示・無効状態のままで、
     このモジュールは何もしない（DOMも書き換えない）。
   - 金額はサーバー側で再計算されるため、ここでは金額を一切送らない。
   - 予約番号は sessionStorage（amp.booking.no）にも保存し、
     Stripe からの戻りでも使えるようにする。仮予約の入力は
     日時・開始時刻・利用時間のみで、保険プランは含まない
     （保険プランは支払い後の保険ステップで選ぶ）。
   - Stripe へ遷移する前には予約ドラフト（選択内容＋予約番号＋
     claim token＋現在ステップ）を wizard-auth.js の saveDraft で
     保存し、戻り時に index.html の復元処理が使えるようにする。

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
  function getClaimToken() {
    return (C && C.getClaimToken) ? C.getClaimToken() : null;
  }
  /* OAuth 戻りなど、ドラフトから予約番号と claim token を復元する */
  function setClaimState(no, token) {
    if (no) setBookingRef(no);
    if (token && C && C.setClaimToken) C.setClaimToken(token);
  }

  function note(text) {
    /* お支払いステップ用と、完了画面の本人確認欄用の受け皿に書く */
    ["pay-note", "cf-identity-note"].forEach(function (id) {
      var el = document.getElementById(id);
      if (el) { el.textContent = text || ""; el.style.display = text ? "block" : "none"; }
    });
  }
  function regNote(text) {
    var el = document.getElementById("step4-reg-note");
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

  /* OAuth・Stripe 遷移前のドラフト（復元用）。
     step は「戻った後に居るべきステップ」の目印：
       3 = 支払い前（戻り後は保険ステップへ。遷移は handleReturn が判断）
       4 = 登録ステップ（戻り後に登録ステップへ戻って claim する）
       5 = 完了ステップ（本人確認からの戻り） */
  function draftObject(step) {
    var b = window.booking || {};
    var d = {};
    for (var k in b) { if (Object.prototype.hasOwnProperty.call(b, k)) d[k] = b[k]; }
    d.bookingNo = getBookingRef();
    d.claimToken = getClaimToken();
    d.step = step;
    return d;
  }
  function saveDraft(step) {
    if (window.AmpAuth && AmpAuth.saveDraft) AmpAuth.saveDraft(draftObject(step));
  }

  /* 仮予約レコードを作成し、予約番号を保持する。
     ゲスト作成ではサーバーが claim token を返し、auth-client.js が
     sessionStorage に保持する（このモジュールは関与しない）。 */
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

  /* 支払いの前提として、予約番号が使える状態にする。
     既存の予約番号が現在の選択と一致すれば再利用し、未作成なら
     仮予約を作成する（ゲスト・ログイン中どちらでも作成できる）。
     戻り値: {mode:"ok", bookingNo} | {mode:"no-booking"} | {mode:"error"} */
  function ensureBooking() {
    var sel = currentSelection();
    var no = getBookingRef();
    if (no && (!createdFor || !sel || createdFor === selectionKey(sel))) {
      return Promise.resolve({ mode: "ok", bookingNo: no });
    }
    return createProvisional();
  }

  /* お支払いを開始する。成功時は Stripe Checkout へ遷移する。 */
  function startPayment() {
    if (!live()) return Promise.resolve({ mode: "preparing" });
    return ensureBooking().then(function (r) {
      if (r.mode !== "ok") return r;
      saveDraft(3);
      return C.createCheckoutSession(r.bookingNo).then(function (data) {
        if (data && data.url) { location.href = data.url; return { mode: "redirect" }; }
        return { mode: "error" };
      });
    }).catch(function (e) {
      note(C.friendlyError(e));
      return { mode: "error" };
    });
  }

  /* 本人確認を開始する（セッション or 予約番号つき claim 認可）。
     成功時は Stripe のホスト型画面へ遷移する。
     draftStep は戻り先ステップの目印：ステップ2のボタンからは 2、
     完了ステップのボタンからは 5（既定）を保存する。 */
  function startIdentity(draftStep) {
    if (!live()) return Promise.resolve({ mode: "preparing" });
    return ensureBooking().then(function (r) {
      if (r.mode !== "ok") return r;
      saveDraft(draftStep || 5);
      return C.createIdentitySession(getBookingRef()).then(function (data) {
        if (data && data.url) { location.href = data.url; return { mode: "redirect" }; }
        return { mode: "error" };
      });
    }).catch(function (e) {
      note(C.friendlyError(e));
      return { mode: "error" };
    });
  }

  /* Stripe から戻ったとき用：本人確認・支払いの最新状態を取得する。
     どちらも予約番号つきで、セッション or claim token 認可で
     取得できる（ゲスト時は auth-client.js が X-Claim-Token を
     自動付与する）。 */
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
     ステップ2：本人確認＋お支払い（ゲストのまま。登録UIは出さない）
     ========================================================== */
  var identityBtn = null;

  function setStep2ButtonsEnabled(v) {
    if (identityBtn) identityBtn.disabled = !v;
    if (paymentBtn) paymentBtn.disabled = !v;
  }

  function setStatusText(id, text) {
    var el = document.getElementById(id);
    if (!el) return;
    el.textContent = text || "";
    el.style.display = text ? "block" : "none";
  }

  /* 本人確認の状態表示（未完了／確認中／完了がその場で分かるように） */
  function identityStatusText(st) {
    if (!st) return "";
    if (st.verified || st.status === "verified") return "本人確認：完了しています";
    if (st.status === "processing") return "本人確認：確認中です（結果はこの画面とマイページに反映されます）";
    return "本人確認：未完了です（この後、完了画面やマイページからでも手続きできます）";
  }
  function paymentStatusText(st) {
    if (!st) return "";
    if (st.paid) return "お支払い：完了しています";
    return "お支払い：未完了です";
  }

  /* 取得した最新状態をステップ2の表示へ反映する。
     完了済みのボタンは押せなくする（未完了側はそのまま押せる）。 */
  function applyStep2Statuses(st) {
    if (!st) return;
    setStatusText("pay-identity-status", identityStatusText(st.identity));
    setStatusText("pay-payment-status", paymentStatusText(st.payment));
    if (identityBtn && st.identity && (st.identity.verified || st.identity.status === "verified")) {
      identityBtn.disabled = true;
    }
    if (paymentBtn && st.payment && st.payment.paid) {
      paymentBtn.disabled = true;
    }
  }

  function refreshStep2Statuses() {
    return refreshStatuses().then(function (st) {
      applyStep2Statuses(st);
      return st;
    }).catch(function () { return null; });
  }

  /* 保険ステップへ進む（支払い完了が必須。本人確認は未完了でも
     進める。未払いならその場に留まり、案内を出す）。 */
  function proceedToInsurance() {
    return refreshStatuses().then(function (st) {
      applyStep2Statuses(st);
      if (st && st.payment && st.payment.paid) {
        if (typeof window.goStep3 === "function") window.goStep3();
        return { mode: "ok" };
      }
      note("お支払いが完了していません。先に「Stripe ご決済」からお支払いください。本人確認は、この後でも手続きできます。");
      return { mode: "unpaid" };
    }).catch(function () {
      note("お支払いの状態を確認できませんでした。通信環境をご確認のうえ、もう一度お試しください。");
      return { mode: "error" };
    });
  }

  /* 静的な「保険の手続きへ」（inline onclick）を、live のときだけ
     支払いゲート付きのボタンに差し替える */
  function gateInsuranceButton() {
    var old = document.getElementById("btn-to-insurance");
    if (!old || old.dataset.ampGated) return;
    var btn = document.createElement("button");
    btn.type = "button";
    btn.id = "btn-to-insurance";
    btn.className = old.className;
    btn.textContent = old.textContent;
    btn.dataset.ampGated = "1";
    btn.addEventListener("click", function () {
      btn.disabled = true;
      proceedToInsurance().then(function () { btn.disabled = false; });
    });
    old.replaceWith(btn);
  }

  /* ステップ2に入ったときに index.html から呼ばれる。
     仮予約を作成（ゲスト or ログイン中）して両ボタンを有効化し、
     本人確認・支払いの状態表示を最新化する。登録は求めない。 */
  function preparePayment() {
    if (!live()) return Promise.resolve({ mode: "preparing" });
    setStep2ButtonsEnabled(false);
    return ensureBooking().then(function (r) {
      if (r.mode === "ok") {
        setStep2ButtonsEnabled(true);
        return refreshStep2Statuses().then(function () { return r; });
      }
      return r;
    });
  }

  /* BOOKING_LIVE のときだけ、ステップ2のダミーを実ボタンへ置き換える。
     上に「Stripe 本人確認」、下に「Stripe ご決済」の2ボタンを並べる
     （有効化は preparePayment が仮予約を作成してから行う）。 */
  function activatePaymentPane() {
    if (!live()) return;
    var noteBox = document.getElementById("pay-preparing-note");
    if (noteBox) noteBox.style.display = "none";

    var mk = function (spanId, label, handler) {
      var span = document.getElementById(spanId);
      if (!span) return null;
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
    identityBtn = mk("btn-identity-step2", "Stripe 本人確認", function () { return startIdentity(2); });
    paymentBtn = mk("btn-payment", "Stripe ご決済", startPayment);
    /* 両ボタンとも仮予約の作成が済むまで有効化しない */
    setStep2ButtonsEnabled(false);
    gateInsuranceButton();

    var anchor = document.getElementById("btn-payment");
    if (anchor && anchor.parentNode && !document.getElementById("pay-note")) {
      var p = document.createElement("p");
      p.id = "pay-note";
      p.style.cssText = "font-size:13px;color:var(--sub);margin-top:12px;display:none";
      anchor.parentNode.appendChild(p);
    }
  }

  /* ==========================================================
     ステップ4：マイページ登録（最後）＋ claim
     ========================================================== */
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
    var done = document.getElementById("step4-reg-done");
    if (done) done.style.display = "";
  }
  function setRegUiSignedOut() {
    setRegButtonsVisible(true);
    var done = document.getElementById("step4-reg-done");
    if (done) done.style.display = "none";
  }
  function markMethods(user) {
    if (typeof window.markRegDone !== "function" || !user) return;
    if (user.hasPasskey) window.markRegDone("passkey");
    if (user.facebookLinked) window.markRegDone("facebook");
  }

  function buildRegBlock() {
    var box = document.getElementById("step4-reg");
    if (!box || box.dataset.ampBuilt) return;
    box.dataset.ampBuilt = "1";
    box.style.marginTop = "22px";
    box.innerHTML =
      '<p id="step4-reg-done" style="display:none;font-size:13px;color:var(--text)">マイページ登録は完了しています。</p>' +
      '<p><button type="button" class="btn-main" id="btn-reg-passkey">パスキーで登録する</button></p>' +
      '<p style="margin-top:12px"><button type="button" class="btn-main" id="btn-reg-facebook">Facebookで登録する</button></p>' +
      '<p id="step4-reg-note" style="font-size:13px;color:var(--sub);margin-top:12px;display:none"></p>';
    var pk = box.querySelector("#btn-reg-passkey");
    var fb = box.querySelector("#btn-reg-facebook");
    if (pk) pk.addEventListener("click", function () { startRegistration("passkey"); });
    if (fb) fb.addEventListener("click", function () { startRegistration("facebook"); });
  }

  /* 登録済みになったら claim して完了ステップへ進む。
     claim token が無い（＝予約が最初から本人のもの）場合も、
     claim API が冪等に成功を返すため同じ経路でよい。 */
  function claimAndFinish() {
    var no = getBookingRef();
    if (!no) {
      if (typeof window.goStep === "function") window.goStep(5);
      return Promise.resolve({ mode: "no-booking" });
    }
    return C.claimBooking(no).then(function () {
      regNote("");
      if (typeof window.goStep === "function") window.goStep(5);
      return { mode: "claimed" };
    }).catch(function (e) {
      regNote(C.friendlyError(e) + " お手数ですが、もう一度お試しください。");
      return { mode: "error" };
    });
  }

  function handleRegResult(res) {
    if (!res) return;
    if (res.methods) {
      if (res.methods.passkey && typeof window.markRegDone === "function") window.markRegDone("passkey");
      if (res.methods.facebook && typeof window.markRegDone === "function") window.markRegDone("facebook");
    }
    if (res.mode === "signup-completed" || res.mode === "passkey-added" || res.mode === "already-signed-in") {
      setRegUiSignedIn();
      claimAndFinish();
    } else if (res.mode === "facebook-redirect") {
      /* OAuth へ遷移中。そのままページを離れる（戻りは復元処理が担当） */
    } else if (res.mode === "facebook-unavailable") {
      regNote("Facebook登録は現在準備中のためご利用いただけません。パスキーでの登録をお願いします。");
    } else if (res.mode === "deferred") {
      regNote("申し込みの完了にはマイページ登録が必要です。登録を完了してからお進みください。");
    } else {
      regNote("マイページ登録を完了できませんでした。もう一度お試しください。");
    }
  }

  /* ステップ4の登録ボタンから呼ばれる。実処理は wizard-auth.js。
     ドラフトには予約番号・claim token・現在ステップ（4）を含め、
     Facebook OAuth の往復から登録ステップへ戻れるようにする。 */
  function startRegistration(key) {
    if (!window.AmpAuth || typeof window.AmpAuth.registerMethod !== "function") {
      regNote("登録を開始できませんでした。通信環境をご確認のうえ、もう一度お試しください。");
      return Promise.resolve({ mode: "error" });
    }
    setRegButtonsEnabled(false);
    return window.AmpAuth.registerMethod(key, draftObject(4)).then(function (res) {
      setRegButtonsEnabled(true);
      handleRegResult(res);
      return res;
    }).catch(function () {
      setRegButtonsEnabled(true);
      regNote("マイページ登録を完了できませんでした。もう一度お試しください。");
      return { mode: "error" };
    });
  }

  /* ステップ4に入ったときに index.html から呼ばれる。
     ログイン済みなら登録UIを出さず、そのまま claim して完了へ。
     未ログインなら登録UIを出す。 */
  function prepareRegister() {
    if (!live()) return Promise.resolve({ mode: "preparing" });
    var prep = document.getElementById("step4-preparing-note");
    if (prep) prep.style.display = "none";
    buildRegBlock();
    return C.me().then(function (user) {
      if (user) {
        markMethods(user);
        setRegUiSignedIn();
        return claimAndFinish();
      }
      setRegUiSignedOut();
      return { mode: "not-signed-in" };
    }).catch(function () {
      setRegUiSignedOut();
      return { mode: "error" };
    });
  }

  /* ==========================================================
     本人確認の案内（支払い完了後：完了ステップ）
     ========================================================== */
  function applyIdentityGuidance(st) {
    var box = document.getElementById("cf-identity");
    if (!box) return;
    var paid = !!(st && st.payment && st.payment.paid);
    if (!paid) { box.style.display = "none"; return; }
    var identity = st && st.identity;
    var verified = !!(identity && identity.verified);
    var text = document.getElementById("cf-identity-text");
    var btn = document.getElementById("cf-identity-btn");
    if (verified) {
      if (text) text.textContent = "お支払いと本人確認が完了しています。";
      if (btn) btn.style.display = "none";
    } else {
      if (text) text.textContent = "お支払いが完了しました。続いて、運転免許証による本人確認をお願いします（スマートフォンで免許証を撮影するだけ、通常1〜3分ほどで終わります）。";
      if (btn) btn.style.display = "";
    }
    box.style.display = "";
    /* 完了画面の仮の番号を、実際の予約番号で直す */
    var no = getBookingRef();
    var cfNo = document.getElementById("cf-no");
    if (no && cfNo) cfNo.textContent = no;
  }

  function refreshIdentityGuidance() {
    if (!live()) return Promise.resolve(null);
    return refreshStatuses().then(function (st) {
      applyIdentityGuidance(st);
      return st;
    }).catch(function () { return null; });
  }

  /* Checkout の success 戻り（?checkout=success&booking=...）を検知し、
     支払い状態を確認して、paid なら「保険」ステップ（ステップ3）へ
     進める。処理後はURLから checkout パラメータを取り除く
     （本人確認からの戻りで再発火させないため）。 */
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
      try {
        var u = new URL(location.href);
        u.searchParams.delete("checkout");
        u.searchParams.delete("booking");
        history.replaceState(null, "", u.toString());
      } catch (e) { /* URLを直せなくても遷移は続ける */ }
      if (typeof window.goStep3 === "function") window.goStep3();
      else if (typeof window.goStep === "function") window.goStep(3);
      applyIdentityGuidance(st);
    }).catch(function () { /* 確認できなくても画面は壊さない */ });
  }

  /* 本人確認ボタンの配線（完了ステップ） */
  function wireIdentityButtons() {
    var btn = document.getElementById("cf-identity-btn");
    if (!btn || btn.dataset.ampWired) return;
    btn.dataset.ampWired = "1";
    btn.addEventListener("click", function () {
      btn.disabled = true;
      startIdentity().then(function () { btn.disabled = false; });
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
    setClaimState: setClaimState,
    getClaimToken: getClaimToken,
    startIdentity: startIdentity,
    startPayment: startPayment,
    refreshStatuses: refreshStatuses,
    refreshStep2Statuses: refreshStep2Statuses,
    proceedToInsurance: proceedToInsurance,
    onEnterPayment: preparePayment,
    onEnterRegister: prepareRegister,
    refreshIdentityGuidance: refreshIdentityGuidance
  };
})();
