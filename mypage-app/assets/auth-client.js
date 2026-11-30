/* ============================================================
   AMP. 認証クライアント（自前API向け）
   ------------------------------------------------------------
   認証+予約API（Cloudflare Worker）への呼び出しをまとめたもの。
   マイページ（mypage.js）と予約ウィザード（wizard-auth.js）で共用。

   - パスキー：@simplewebauthn/browser（CDN・OSS）を遅延読み込みし、
     Worker の WebAuthn エンドポイントとセレモニーを行う。
   - Facebook：Worker の /auth/facebook/start へ遷移（OAuth）。
   - セッション：Worker が発行した署名付きトークンを sessionStorage に
     保持し Authorization ヘッダーで送る。あわせて httpOnly Cookie も
     Worker が発行するため、OAuth 復帰直後などトークン未保持でも
     credentials: 'include' でログイン状態を復元できる。
   ============================================================ */
window.AmpAuthClient = (function () {
  "use strict";

  var cfg = window.AMP_CONFIG || {};
  var TOKEN_KEY = "amp.session.token";
  var SWB_URL = "https://cdn.jsdelivr.net/npm/@simplewebauthn/browser@13.3.0/dist/bundle/index.umd.min.js";
  var swbPromise = null;

  function apiBase() { return (cfg.API_BASE || "").replace(/\/$/, ""); }
  function configured() {
    return typeof window.AMP_AUTH_CONFIGURED === "function" && window.AMP_AUTH_CONFIGURED();
  }

  function getToken() {
    try { return sessionStorage.getItem(TOKEN_KEY); } catch (e) { return null; }
  }
  function setToken(t) {
    try {
      if (t) { sessionStorage.setItem(TOKEN_KEY, t); }
      else { sessionStorage.removeItem(TOKEN_KEY); }
    } catch (e) { /* 保存できなくても Cookie セッションで継続できる */ }
  }

  function api(path, opts) {
    opts = opts || {};
    var headers = {};
    var token = getToken();
    if (token) headers["Authorization"] = "Bearer " + token;
    var init = {
      method: opts.method || "GET",
      headers: headers,
      credentials: "include"
    };
    if (opts.body !== undefined) {
      headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(opts.body);
    }
    return fetch(apiBase() + path, init).then(function (r) {
      return r.json().catch(function () { return {}; }).then(function (data) {
        if (!r.ok) {
          var err = new Error(data.message || data.error || ("HTTP " + r.status));
          err.code = data.error;
          err.status = r.status;
          throw err;
        }
        return data;
      });
    });
  }

  function loadSimpleWebAuthn() {
    if (window.SimpleWebAuthnBrowser) return Promise.resolve(window.SimpleWebAuthnBrowser);
    if (swbPromise) return swbPromise;
    swbPromise = new Promise(function (resolve, reject) {
      var s = document.createElement("script");
      s.src = SWB_URL;
      s.onload = function () {
        if (window.SimpleWebAuthnBrowser) { resolve(window.SimpleWebAuthnBrowser); }
        else { reject(new Error("webauthn_load_failed")); }
      };
      s.onerror = function () { reject(new Error("webauthn_load_failed")); };
      document.head.appendChild(s);
    });
    return swbPromise;
  }

  function friendlyError(e) {
    if (!e) return "エラーが発生しました。もう一度お試しください。";
    if (e.code === "already_registered") return e.message;
    if (e.name === "NotAllowedError") return "パスキーの操作がキャンセルされました。";
    if (e.name === "InvalidStateError") return "この端末のパスキーは既に登録されています。「パスキーでログイン」をお試しください。";
    if (e.message === "webauthn_load_failed") return "認証ライブラリの読み込みに失敗しました。通信環境をご確認ください。";
    if (e.name === "TypeError") return "認証サーバーに接続できませんでした。通信環境をご確認ください。";
    return e.message || "エラーが発生しました。もう一度お試しください。";
  }

  /* ---------- パスキー初回登録（お名前のみ。メールは収集しない） ---------- */
  function registerWithPasskey(name, email) {
    var flow;
    var body = { name: name };
    /* email は任意（後方互換用）。空なら送信ボディに含めない */
    if (email) body.email = email;
    return api("/auth/webauthn/register/options", { method: "POST", body: body })
      .then(function (data) {
        flow = data;
        return loadSimpleWebAuthn();
      })
      .then(function (SWB) { return SWB.startRegistration({ optionsJSON: flow.options }); })
      .then(function (resp) {
        return api("/auth/webauthn/register/verify", {
          method: "POST", body: { flowId: flow.flowId, response: resp }
        });
      })
      .then(function (data) {
        if (data.token) setToken(data.token);
        return data.user;
      });
  }

  /* ---------- パスキーログイン（discoverable） ---------- */
  function signInWithPasskey() {
    var flow;
    return api("/auth/webauthn/auth/options", { method: "POST", body: {} })
      .then(function (data) {
        flow = data;
        return loadSimpleWebAuthn();
      })
      .then(function (SWB) { return SWB.startAuthentication({ optionsJSON: flow.options }); })
      .then(function (resp) {
        return api("/auth/webauthn/auth/verify", {
          method: "POST", body: { flowId: flow.flowId, response: resp }
        });
      })
      .then(function (data) {
        if (data.token) setToken(data.token);
        return data.user;
      });
  }

  /* ---------- パスキー追加（ログイン済みユーザー） ---------- */
  function addPasskey() {
    var flow;
    return api("/auth/webauthn/add/options", { method: "POST", body: {} })
      .then(function (data) {
        flow = data;
        return loadSimpleWebAuthn();
      })
      .then(function (SWB) { return SWB.startRegistration({ optionsJSON: flow.options }); })
      .then(function (resp) {
        return api("/auth/webauthn/add/verify", {
          method: "POST", body: { flowId: flow.flowId, response: resp }
        });
      })
      .then(function (data) { return data.user; });
  }

  /* ---------- Facebook（OAuth遷移） ---------- */
  function signInWithFacebook(returnTo) {
    location.href = apiBase() + "/auth/facebook/start?return_to=" +
      encodeURIComponent(returnTo || location.href);
  }

  /* ---------- セッション ---------- */
  function me() {
    if (!configured()) return Promise.resolve(null);
    return api("/auth/me").then(function (d) { return d.user; })
      .catch(function () { return null; });
  }

  function signOut() {
    return api("/auth/logout", { method: "POST", body: {} })
      .catch(function () { /* ローカル側の破棄は必ず行う */ })
      .then(function () { setToken(null); });
  }

  /* ---------- 予約 ---------- */
  function myBookings() {
    return api("/bookings/me").then(function (d) { return d.bookings || []; });
  }

  /* 仮予約レコードを作成する（ウィザードのステップ3用）。
     送るのは選択内容（日付・開始時刻・利用時間）だけで、金額は
     サーバー側で再計算される。同一内容の仮予約が既にあれば
     サーバーがそれを返す（冪等）。戻り値: { bookingNo, priceJPY, status } */
  function createBooking(selection) {
    return api("/api/bookings", {
      method: "POST",
      body: {
        date: selection.date,
        startTime: selection.startTime,
        durationHours: selection.durationHours
      }
    });
  }

  return {
    configured: configured,
    registerWithPasskey: registerWithPasskey,
    signInWithPasskey: signInWithPasskey,
    addPasskey: addPasskey,
    signInWithFacebook: signInWithFacebook,
    me: me,
    signOut: signOut,
    myBookings: myBookings,
    createBooking: createBooking,
    uploadInsurance: function (dataUrl, bookingRef) {
      return api("/api/insurance", { method: "POST", body: { image: dataUrl, bookingRef: bookingRef || null } });
    },
    /* 保険スクショを複数枚まとめてアップロードする（マイページ用） */
    uploadInsuranceBatch: function (dataUrls, bookingRef) {
      return api("/api/insurance", { method: "POST", body: { images: dataUrls, bookingRef: bookingRef || null } });
    },
    /* 自分のアップロードの判定ステータス一覧（マイページ表示用） */
    myInsurance: function () {
      return api("/api/insurance/mine").then(function (d) { return d.uploads || []; });
    },
    /* Stripe 本人確認セッションを作成する（戻り値の url へ遷移して本人確認を行う）。
       Worker に STRIPE_API_KEY 未設定の間は 503（code: stripe_not_configured）。 */
    createIdentitySession: function (bookingRef) {
      return api("/api/identity/session", {
        method: "POST",
        body: { bookingRef: bookingRef || null, returnTo: location.href }
      });
    },
    /* 本人確認の最新状態を取得する（Stripe から再取得され DB に反映される） */
    identityStatus: function (bookingRef) {
      var q = bookingRef ? ("?bookingRef=" + encodeURIComponent(bookingRef)) : "";
      return api("/api/identity/status" + q);
    },
    /* 予約の Checkout セッションを作成する（金額はサーバー側で再計算される。
       戻り値の url へ遷移して支払う） */
    createCheckoutSession: function (bookingNo) {
      return api("/api/bookings/" + encodeURIComponent(bookingNo) + "/checkout", {
        method: "POST",
        body: { returnTo: location.href }
      });
    },
    /* 予約の支払い状態を取得する（Stripe から再取得され DB に反映される） */
    paymentStatus: function (bookingNo) {
      return api("/api/bookings/" + encodeURIComponent(bookingNo) + "/payment-status");
    },
    friendlyError: friendlyError
  };
})();
