/* ============================================================
   AMP. マイページ — 認証連携＋描画ロジック
   ------------------------------------------------------------
   モード:
   - モックモード: config.js の API_BASE 未設定 or URLに ?mock=1
     → mock-data.js の内容で全画面を表示（認証なし・確認用）
   - 実認証モード: 自前API（Cloudflare Worker）でセッションを確認。
     未ログインなら登録/ログインUI（パスキー／Facebook）、
     ログイン済みなら予約APIから本人の予約だけを取得して描画。

   認証の実処理は assets/auth-client.js（AmpAuthClient）に集約。
   ============================================================ */
(function () {
  "use strict";

  var params = new URLSearchParams(location.search);
  var MOCK = params.get("mock") === "1" || !window.AMP_AUTH_CONFIGURED();
  var C = window.AmpAuthClient;

  /* ---------- ステータス定義（docs/data-model.md と一致） ---------- */
  var STEPS = [
    { key: "booked",             name: "予約確定",     en: "Booked" },
    { key: "insurance_verified", name: "保険確認済み", en: "Insurance OK" },
    { key: "key_sent",           name: "キー送付",     en: "Key" },
    { key: "in_use",             name: "利用中",       en: "In Use" },
    { key: "returned",           name: "返却完了",     en: "Returned" }
  ];
  /* status → { done: 完了済みステップ数, now: 現在地のindex(-1=なし), note: 案内文 } */
  var STATUS_VIEW = {
    provisional: { done: 0, now: 0,
      note: "現在のステータス：<b>予約申し込み</b>。ご本人様確認とお支払いが完了すると、次のステップへ進みます。" },
    awaiting_insurance: { done: 0, now: 0,
      note: "現在のステータス：<b>保険の確認待ち</b>。加入詳細画面の確認が取れ次第、予約成立となります。" },
    confirmed: { done: 2, now: 1,
      note: "現在のステータス：<b>保険確認済み</b>。次は、ご利用開始時刻にスマホキーをお送りします。" },
    key_sent: { done: 3, now: 2,
      note: "現在のステータス：<b>キー送付済み</b>。下の招待リンクからTeslaアプリにドライバー登録してください。" },
    in_use: { done: 3, now: 3,
      note: "現在のステータス：<b>ご利用中</b>。返却時刻までに、受け渡し場所へご返却をお願いします。" },
    returned: { done: 5, now: -1,
      note: "現在のステータス：<b>返却完了</b>。ご利用ありがとうございました。" },
    cancelled: { done: 0, now: -1,
      note: "このご予約はキャンセルされています。" }
  };

  /* ---------- 小物ユーティリティ ---------- */
  function el(id) { return document.getElementById(id); }
  function esc(s) {
    return String(s == null ? "" : s)
      .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }
  function fmtDateJP(iso) { /* "2026-11-30" → "2026年11月30日（月）" */
    if (!iso) return "—";
    var p = iso.split("-");
    var d = new Date(parseInt(p[0], 10), parseInt(p[1], 10) - 1, parseInt(p[2], 10));
    var w = ["日", "月", "火", "水", "木", "金", "土"][d.getDay()];
    return p[0] + "年" + parseInt(p[1], 10) + "月" + parseInt(p[2], 10) + "日（" + w + "）";
  }
  function fmtDateTimeJP(iso) { /* ISO → "2026年11月30日（月） 06:00"（常に日本時間で表示） */
    if (!iso) return "—";
    var d = new Date(iso);
    if (isNaN(d.getTime())) return esc(iso);
    var j = new Date(d.getTime() + 9 * 60 * 60 * 1000); /* JST = UTC+9 */
    var w = ["日", "月", "火", "水", "木", "金", "土"][j.getUTCDay()];
    var hh = ("0" + j.getUTCHours()).slice(-2), mm = ("0" + j.getUTCMinutes()).slice(-2);
    return j.getUTCFullYear() + "年" + (j.getUTCMonth() + 1) + "月" + j.getUTCDate() + "日（" + w + "） " + hh + ":" + mm;
  }
  function yen(n) { return "¥" + Number(n || 0).toLocaleString("ja-JP"); }

  function show(id) { var n = el(id); if (n) n.style.display = ""; }
  function hide(id) { var n = el(id); if (n) n.style.display = "none"; }

  /* ---------- 予約1件の描画 ---------- */
  function stepsHtml(status) {
    var v = STATUS_VIEW[status] || STATUS_VIEW.confirmed;
    var out = '<ol class="steps">';
    for (var i = 0; i < STEPS.length; i++) {
      var cls = "";
      if (i < v.done) cls += " done";
      if (i === v.now) cls += " now";
      out += '<li class="' + cls.trim() + '"><span class="s-name">' + STEPS[i].name +
             '</span><span class="s-en">' + STEPS[i].en + "</span></li>";
    }
    return out + "</ol>";
  }

  function bookingHtml(b) {
    var v = STATUS_VIEW[b.status] || STATUS_VIEW.confirmed;
    var h = "";

    /* 予約内容 */
    h += '<section class="blk"><p class="slabel">Reservation — 予約内容</p><div class="card"><dl class="summary">';
    h += '<div class="row"><dt>Date</dt><dd>' + esc(fmtDateJP(b.date)) + "</dd></div>";
    h += '<div class="row"><dt>Time</dt><dd>' + esc(b.startTime) + " 〜 " + esc(b.endTime) + "</dd></div>";
    h += '<div class="row"><dt>Plan</dt><dd>' + esc(b.planName) + "</dd></div>";
    h += '<div class="row"><dt>Price</dt><dd><span class="yen">' + esc(yen(b.priceJPY)) + "</span>（" + esc(b.rateNote || "") + "）</dd></div>";
    h += '<div class="row"><dt>Vehicle</dt><dd>' + esc(b.vehicle) + "（" + esc(b.plate) + "）</dd></div>";
    h += '<div class="row"><dt>Pick-up</dt><dd>' + esc(b.pickup) + "</dd></div>";
    h += '</dl><p class="fineprint">受け渡しは非対面です。返却も同じ場所へお願いします。</p></div></section>';

    /* 進行状況 */
    h += '<section class="blk"><p class="slabel">Status — 進行状況</p><div class="status">' +
         stepsHtml(b.status) +
         '<p class="status-note">' + v.note + "</p></div></section>";

    /* 本人確認（お支払い済み・本人確認未完了のときだけ導線を出す。
       判定はサーバーの progress 要約に基づく） */
    if (!MOCK && b.progress && b.progress.payment === "paid" && b.progress.identity === "unverified") {
      h += '<section class="blk"><p class="slabel">Identity — 本人確認</p><div class="card">' +
        '<p class="pending-note">お支払いが完了しています。ご利用には、運転免許証による本人確認が必要です（スマートフォンで免許証を撮影するだけ、通常1〜3分ほどで終わります）。</p>' +
        '<button type="button" class="auth-btn" data-identity-btn="' + esc(b.bookingNo) + '">本人確認をする</button>' +
        '<p class="ins-upload-msg" data-identity-msg="' + esc(b.bookingNo) + '"></p>' +
        "</div></section>";
    }

    /* 保険情報 */
    h += '<section class="blk"><p class="slabel">Insurance — 保険情報</p><div class="card">';
    if (b.insurance) {
      var ins = b.insurance;
      h += '<dl class="summary">';
      h += '<div class="row"><dt>Provider</dt><dd>' + esc(ins.provider) + "</dd></div>";
      h += '<div class="row"><dt>Plan</dt><dd>' + esc(ins.plan) + "</dd></div>";
      h += '<div class="row"><dt>Period</dt><dd>' + esc(fmtDateTimeJP(ins.periodStart)) + " 〜 " + esc(fmtDateTimeJP(ins.periodEnd)) + "</dd></div>";
      h += '<div class="row"><dt>Policy No.</dt><dd>' + esc(ins.policyNo) + "</dd></div>";
      h += '<div class="row"><dt>Insured</dt><dd>' + esc(ins.insuredName) + " 様</dd></div>";
      h += "</dl>";
      h += '<p class="ins-status">加入内容の確認：<b>確認OK</b></p>';
      h += '<p class="fineprint">加入内容は、ご提出いただいた加入詳細画面で確認済みです。保険期間の変更・解約はできません。</p>';
    } else {
      h += '<p class="pending-note">保険情報はまだ登録されていません。PayPayほけん「あんしんドライブ」などのワンデー保険に加入し、加入詳細画面のスクリーンショットをお送りください。確認が取れ次第、ここに表示されます。</p>';
      /* 判定ステータス表示（モック時は booking.insuranceCheck、実モードはAPIで後から差し込む） */
      h += '<div data-ins-status="' + esc(b.bookingNo) + '">';
      if (b.insuranceCheck) {
        h += insuranceStatusHtml(b.insuranceCheck.status);
      }
      h += "</div>";
      /* 実モードのみ：複数枚アップロード */
      if (!MOCK) {
        h += '<div class="ins-upload">' +
          '<p class="fineprint">加入詳細画面のスクリーンショットは、複数枚まとめて選べます。</p>' +
          '<input type="file" accept="image/*" multiple data-ins-file="' + esc(b.bookingNo) + '">' +
          '<button type="button" class="auth-btn" data-ins-upload="' + esc(b.bookingNo) + '">スクリーンショットを送信</button>' +
          '<p class="ins-upload-msg" data-ins-msg="' + esc(b.bookingNo) + '"></p>' +
          "</div>";
      }
    }
    h += "</div></section>";

    /* キーの受け取り */
    h += '<section class="blk"><p class="slabel">Key — キーの受け取り</p><div class="keybox">';
    if (b.key && b.key.shareLink && (b.status === "key_sent" || b.status === "in_use")) {
      h += "<p>スマホキーの招待リンクをお送りしました。</p>";
      h += '<p style="margin-top:16px"><a class="dm-btn" href="' + esc(b.key.shareLink) + '" target="_blank" rel="noopener">Teslaアプリでキーを開く</a></p>';
      h += "<p style=\"margin-top:14px\">リンクを開いてTeslaアプリにドライバー登録すると、お車を解錠・そのまま出発できます。</p>";
    } else {
      h += "<p>スマホキーの招待リンクは、ご利用開始時刻にお送りします。</p>";
      h += '<p class="k-time">' + esc(fmtDateTimeJP(b.key && b.key.sendAt)) + "</p>";
      h += "<p>招待リンクは <b>InstagramのDM</b> でお送りします。リンクを開いてTeslaアプリにドライバー登録すると、お車を解錠・そのまま出発できます。<b>開始時刻になっても届かない場合は、DMにてお急ぎご連絡ください。</b></p>";
    }
    h += "</div></section>";

    /* 延長のご案内（利用中のみ表示。予約申し込み〜キー送付の段階と返却完了後は出さない） */
    if (b.status === "in_use") {
      h += '<section class="blk"><p class="slabel">Extension — 延長のご案内</p><div class="card">' +
        '<p class="ext-title">延長のご案内（1時間 ¥2,500／最大5時間まで）</p>' +
        '<p class="ext-body">ご利用時間の延長は、1時間あたり¥2,500で、1〜5時間まで事前に選べます。延長をご希望の場合は、マイページから時間を選んでお手続き・お支払いください。<b>終了時刻を5分過ぎると、スマホキーは自動で無効化されます</b>（無断延長はできません）。無効化後にマイページで延長料金をお支払いいただくと、キーを再発行して利用を再開できます。再発行されたキーは、延長後の新しい終了時刻に合わせて、その時刻を5分過ぎた時点で自動で無効化されます。すでにお送りいただいた保険が延長後の時刻までカバーしている場合は、そのまま延長できます。カバーしていない場合のみ、保険の延長手続きをお願いします（その場合はご案内します）。</p>' +
        "</div></section>";
    }

    return h;
  }

  /* ---------- 保険スクショの判定ステータス ---------- */
  /* サーバー側 insurance-judgement.js の借り手向け文言と一致させること */
  var INSURANCE_MESSAGES = {
    pass: "確認OK",
    needs_review: "スクショを修正するか、承認をお待ちください"
  };
  function insuranceStatusHtml(status) {
    var msg = INSURANCE_MESSAGES[status] || INSURANCE_MESSAGES.needs_review;
    if (status === "pass") {
      return '<p class="ins-status">加入内容の確認：<b>確認OK</b></p>';
    }
    return '<p class="ins-status">加入内容の確認：<b>' + esc(msg) + "</b></p>";
  }

  /* 画像ファイル → 圧縮済みJPEG data URL（サーバーは圧縮済み前提） */
  function fileToJpegDataUrl(file) {
    return new Promise(function (resolve, reject) {
      var url = URL.createObjectURL(file);
      var img = new Image();
      img.onload = function () {
        try {
          var max = 1400;
          var scale = Math.min(1, max / Math.max(img.naturalWidth, img.naturalHeight));
          var cv = document.createElement("canvas");
          cv.width = Math.max(1, Math.round(img.naturalWidth * scale));
          cv.height = Math.max(1, Math.round(img.naturalHeight * scale));
          cv.getContext("2d").drawImage(img, 0, 0, cv.width, cv.height);
          URL.revokeObjectURL(url);
          resolve(cv.toDataURL("image/jpeg", 0.82));
        } catch (e) { URL.revokeObjectURL(url); reject(e); }
      };
      img.onerror = function () { URL.revokeObjectURL(url); reject(new Error("image_load_failed")); };
      img.src = url;
    });
  }

  /* 自分のアップロードの最新判定を各予約のステータス欄へ反映する */
  function refreshInsuranceStatuses(bookings) {
    if (!C.myInsurance) return;
    C.myInsurance().then(function (uploads) {
      if (!uploads || !uploads.length) return;
      /* API は新しい順。予約番号ごとに最初の1件＝最新を使う。
         予約番号なしのアップロードは、未確認の最初の予約に表示する。 */
      var byRef = {};
      var unref = null;
      uploads.forEach(function (u) {
        if (u.bookingRef) { if (!byRef[u.bookingRef]) byRef[u.bookingRef] = u; }
        else if (!unref) { unref = u; }
      });
      (bookings || []).forEach(function (b) {
        if (b.insurance) return;
        var u = byRef[b.bookingNo] || unref;
        if (!u) return;
        if (u === unref) unref = null; /* 使い回さない */
        var slot = document.querySelector('[data-ins-status="' + b.bookingNo + '"]');
        if (slot) slot.innerHTML = insuranceStatusHtml(u.status);
      });
    }).catch(function () { /* 取得できなくても画面は壊さない */ });
  }

  /* 複数枚アップロードの配線（実モードのみ描画される） */
  function wireInsuranceUploads(bookings) {
    (bookings || []).forEach(function (b) {
      var btn = document.querySelector('[data-ins-upload="' + b.bookingNo + '"]');
      var input = document.querySelector('[data-ins-file="' + b.bookingNo + '"]');
      var msg = document.querySelector('[data-ins-msg="' + b.bookingNo + '"]');
      if (!btn || !input) return;
      btn.addEventListener("click", function () {
        var files = Array.prototype.slice.call(input.files || []);
        if (!files.length) {
          if (msg) msg.textContent = "まずスクリーンショットの画像を選んでください。";
          return;
        }
        btn.disabled = true;
        if (msg) msg.textContent = "送信中…";
        Promise.all(files.map(fileToJpegDataUrl)).then(function (dataUrls) {
          return C.uploadInsuranceBatch(dataUrls, b.bookingNo);
        }).then(function () {
          if (msg) msg.textContent = "送信しました。確認までしばらくお待ちください。";
          input.value = "";
          refreshInsuranceStatuses(bookings);
        }).catch(function () {
          if (msg) msg.textContent = "送信できませんでした。通信環境をご確認のうえ、もう一度お試しください。";
        }).then(function () { btn.disabled = false; });
      });
    });
  }

  /* 本人確認ボタンの配線（支払い済み・未確認の予約だけ描画される） */
  function wireIdentityButtons(bookings) {
    (bookings || []).forEach(function (b) {
      var btn = document.querySelector('[data-identity-btn="' + b.bookingNo + '"]');
      if (!btn) return;
      var msg = document.querySelector('[data-identity-msg="' + b.bookingNo + '"]');
      btn.addEventListener("click", function () {
        btn.disabled = true;
        if (msg) msg.textContent = "本人確認の画面へ移動します…";
        C.createIdentitySession(b.bookingNo).then(function (data) {
          if (data && data.url) { location.href = data.url; return; }
          if (msg) msg.textContent = "本人確認を開始できませんでした。もう一度お試しください。";
          btn.disabled = false;
        }).catch(function (e) {
          if (msg) msg.textContent = C.friendlyError(e);
          btn.disabled = false;
        });
      });
    });
  }

  /* 予約一覧の描画と各種配線をまとめて行う */
  function renderAll(userName, bookings) {
    renderBookings(userName, bookings);
    wireInsuranceUploads(bookings);
    wireIdentityButtons(bookings);
    refreshInsuranceStatuses(bookings);
  }

  /* 本人確認から戻った直後はサーバー側の保存状態が古いことがあるため、
     支払い済み・未確認の予約は identity/status で最新化し、
     verified になったら一覧を取り直してボタンを消す（1回だけ）。 */
  var identitySyncDone = false;
  function syncIdentityStatuses(userName, bookings) {
    if (identitySyncDone || !C.identityStatus) return;
    var targets = (bookings || []).filter(function (b) {
      return b.progress && b.progress.payment === "paid" && b.progress.identity === "unverified";
    });
    if (!targets.length) return;
    identitySyncDone = true;
    Promise.all(targets.map(function (b) {
      return C.identityStatus(b.bookingNo).catch(function () { return null; });
    })).then(function (results) {
      var anyVerified = results.some(function (r) { return r && r.verified; });
      if (!anyVerified) return;
      return C.myBookings().then(function (fresh) { renderAll(userName, fresh); });
    }).catch(function () { /* 同期できなくても画面は壊さない */ });
  }

  function renderBookings(userName, bookings) {
    el("greet-name").textContent = userName ? userName + " 様" : "ゲスト 様";
    var wrap = el("bookings");
    if (!bookings || !bookings.length) {
      wrap.innerHTML = '<section class="blk"><div class="card"><p class="pending-note">' +
        "現在、表示できるご予約はありません。ご予約が成立すると、こちらに表示されます。" +
        "</p></div></section>";
      return;
    }
    var h = "";
    for (var i = 0; i < bookings.length; i++) {
      var b = bookings[i];
      h += '<div class="booking-block"><p class="bno">Booking No. <b>' + esc(b.bookingNo) + "</b></p>" +
           bookingHtml(b) + "</div>";
    }
    wrap.innerHTML = h;
  }

  /* ---------- モックモード ---------- */
  function startMock() {
    show("preview-badge");
    hide("auth-gate"); hide("loading");
    show("content");
    el("auth-area").innerHTML = '<span class="hlabel">Preview</span>';
    renderBookings(window.AMP_MOCK.user.name, window.AMP_MOCK.bookings);
  }

  /* ---------- 認証ゲート（未ログイン時） ---------- */
  var AUTH_ERRORS = {
    facebook_denied: "Facebookログインがキャンセルされたか、許可されませんでした。",
    facebook_in_use: "このFacebookアカウントは、別のマイページ登録に使われています。",
    state_invalid: "ログインの有効期限が切れました。もう一度お試しください。",
    facebook_token: "Facebookログインを確認できませんでした。もう一度お試しください。",
    facebook_profile: "Facebookのプロフィールを取得できませんでした。",
    facebook_network: "Facebookへ接続できませんでした。通信環境をご確認ください。",
    user_not_found: "アカウントを確認できませんでした。"
  };

  function gateError(msg) {
    var n = el("auth-error");
    if (!n) return;
    if (msg) { n.textContent = msg; n.style.display = ""; }
    else { n.textContent = ""; n.style.display = "none"; }
  }

  function setBusy(busy) {
    ["btn-register-passkey", "btn-login-passkey", "btn-login-facebook"].forEach(function (id) {
      var b = el(id); if (b) b.disabled = busy;
    });
  }

  function wireGate() {
    var fromFb = params.get("auth_error");
    if (fromFb && AUTH_ERRORS[fromFb]) gateError(AUTH_ERRORS[fromFb]);

    el("btn-register-passkey").addEventListener("click", function () {
      var name = (el("su-name").value || "").trim();
      if (!name) { gateError("お名前を入力してください。"); return; }
      gateError(null); setBusy(true);
      C.registerWithPasskey(name).then(function () {
        location.search = ""; /* 成功 → 再読み込みしてログイン状態で表示 */
      }).catch(function (e) {
        setBusy(false);
        gateError(C.friendlyError(e));
      });
    });

    el("btn-login-passkey").addEventListener("click", function () {
      gateError(null); setBusy(true);
      C.signInWithPasskey().then(function () {
        location.search = "";
      }).catch(function (e) {
        setBusy(false);
        gateError(C.friendlyError(e));
      });
    });

    el("btn-login-facebook").addEventListener("click", function () {
      C.signInWithFacebook(location.href.split("?")[0]);
    });
  }

  function showGate() {
    hide("loading"); hide("content");
    show("auth-gate");
    el("auth-area").innerHTML = '<span class="hlabel">My Page</span>';
    wireGate();
  }

  /* ---------- ログイン後 ---------- */
  function showContent(user) {
    hide("loading"); hide("auth-gate");
    show("content");

    var btns = "";
    if (!user.hasPasskey) {
      btns += '<button type="button" class="text-btn" id="btn-add-passkey">パスキーを追加</button>';
    }
    if (!user.facebookLinked) {
      btns += '<button type="button" class="text-btn" id="btn-link-facebook">Facebookと連携</button>';
    }
    btns += '<button type="button" class="text-btn" id="btn-signout">ログアウト</button>';
    el("auth-area").innerHTML = btns;

    var addBtn = el("btn-add-passkey");
    if (addBtn) {
      addBtn.addEventListener("click", function () {
        addBtn.disabled = true;
        C.addPasskey().then(function () { location.reload(); })
          .catch(function () { addBtn.disabled = false; });
      });
    }
    var fbBtn = el("btn-link-facebook");
    if (fbBtn) {
      fbBtn.addEventListener("click", function () {
        /* ログイン中ユーザーのまま Facebook へ遷移すると連携モードになる */
        C.signInWithFacebook(location.href.split("?")[0]);
      });
    }
    el("btn-signout").addEventListener("click", function () {
      C.signOut().then(function () { location.reload(); });
    });

    C.myBookings().then(function (bookings) {
      renderAll(user.name, bookings);
      syncIdentityStatuses(user.name, bookings);
    }).catch(function () {
      renderBookings(user.name, []);
      el("api-note").style.display = "";
    });
  }

  /* ---------- 起動 ---------- */
  document.addEventListener("DOMContentLoaded", function () {
    if (MOCK) { startMock(); return; }
    show("loading");
    C.me().then(function (user) {
      if (user) { showContent(user); }
      else { showGate(); }
    }).catch(function () { showGate(); });
  });
})();
