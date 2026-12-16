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

  /* ---------- ステータス表示（2段構成・オーナー決定） ----------
     1段目: 予約申し込み → ご本人様確認 → 保険確認 → 予約確定
     2段目: キー送付 → 利用中 → 返却完了
     完了したマスだけ黒塗り（文字は白）、未完了は枠線のみ。
     「予約確定」は、本人確認の完了と保険の確認OKが揃った時点で完了。
     判定材料は progress 要約・保険の登録/判定結果・予約ステータス。
     サーバー側のステータス遷移そのものは変えない（表示の組み替えのみ）。 */
  var STEPS_ROW1 = [
    { key: "applied",   name: "予約申し込み", en: "Applied" },
    { key: "identity",  name: "ご本人様確認", en: "Identity" },
    { key: "insurance", name: "保険確認",     en: "Insurance" },
    { key: "confirmed", name: "予約確定",     en: "Booked" }
  ];
  var STEPS_ROW2 = [
    { key: "key_sent",  name: "キー送付", en: "Key" },
    { key: "in_use",    name: "利用中",   en: "In Use" },
    { key: "returned",  name: "返却完了", en: "Returned" }
  ];

  /* 各マスの完了判定。confirmed 以降のステータスでは本人確認・保険確認は
     完了済みとして扱う（サーバーの進捗要約が無いモック表示でも崩れない）。 */
  function stepDoneMap(b) {
    var st = b.status;
    var past = { confirmed: 1, key_sent: 1, in_use: 1, returned: 1 };
    var prog = b.progress || {};
    var identity = prog.identity === "verified" || !!past[st];
    var insurance = !!b.insurance ||
      !!(b.insuranceCheck && b.insuranceCheck.status === "pass") || !!past[st];
    return {
      applied: st !== "cancelled",
      identity: identity,
      insurance: insurance,
      confirmed: identity && insurance,
      key_sent: st === "key_sent" || st === "in_use" || st === "returned",
      in_use: st === "returned",
      returned: st === "returned"
    };
  }
  /* 長いステータス説明文は置かない（表示は2段ステッパーに一本化：オーナー決定） */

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
  /* ステッパーのマス。対応する手続きがあるマスはリンクにする：
     - ご本人様確認（未確認のときだけ）: タップで Stripe 本人確認を開始
     - 保険確認（未完了のときだけ）: 保険セクションへのアンカー
     - キー送付（常時）: キー表示セクションへのアンカー
       （キーが開けるのは開始3時間前からの従来仕様はキー側で維持）
     - 予約申し込み／予約確定／利用中／返却完了: 行き先なし（表示のみ）
     完了済みのマスは黒塗りのまま。リンクのマスには tap クラスを付け、
     タップ可能と分かる見た目にする。 */
  function stepsHtml(b) {
    var done = stepDoneMap(b);
    var no = esc(b.bookingNo);
    function inner(s) {
      return '<span class="s-name">' + s.name + '</span><span class="s-en">' + (done[s.key] ? "Done" : "Pending") + "</span>";
    }
    function cell(s) {
      var link = null;
      if (s.key === "identity" && !done.identity && !MOCK) {
        link = '<a class="step-link" href="#" data-identity-cell="' + no + '">' + inner(s) + "</a>";
      } else if (s.key === "insurance" && !done.insurance) {
        link = '<a class="step-link" href="#ins-sec-' + no + '">' + inner(s) + "</a>";
      } else if (s.key === "key_sent") {
        link = '<a class="step-link" href="#key-sec-' + no + '">' + inner(s) + "</a>";
      }
      var cls = (done[s.key] ? "done" : "") + (link ? " tap" : "");
      return '<li class="' + cls.trim() + '">' + (link || inner(s)) + "</li>";
    }
    function row(steps) {
      var out = '<ol class="steps">';
      for (var i = 0; i < steps.length; i++) out += cell(steps[i]);
      return out + "</ol>";
    }
    return row(STEPS_ROW1) + row(STEPS_ROW2);
  }

  function bookingHtml(b) {
    var h = "";

    /* 予約内容 */
    h += '<section class="blk"><p class="slabel">Reservation — 予約内容</p><div class="card">';
    h += '<div style="text-align:center;margin-bottom:22px"><p style="font-size:11px;letter-spacing:.3em;color:var(--sub)">BOOKING NO.</p>' +
         '<p style="font-size:28px;font-weight:400;letter-spacing:.14em;margin:6px 0 12px">' + esc(b.bookingNo) + '</p>' +
         '<button type="button" class="auth-btn" data-copy-no="' + esc(b.bookingNo) + '">予約番号をコピー</button>' +
         '<p class="fineprint" style="margin-top:12px">InstagramのDMでもお知らせを受け取りたい方は、予約番号を<a href="https://ig.me/m/tesla_model3.chuo" target="_blank" rel="noopener" style="text-decoration:underline">InstagramのDM</a>でお送りください。</p></div>';
    h += '<dl class="summary">';
    h += '<div class="row"><dt>Date</dt><dd>' + esc(fmtDateJP(b.date)) + "</dd></div>";
    h += '<div class="row"><dt>Time</dt><dd>' + esc(b.startTime) + " 〜 " + esc(b.endTime) + "</dd></div>";
    h += '<div class="row"><dt>Plan</dt><dd>' + esc(b.planName) + "</dd></div>";
    h += '<div class="row"><dt>Price</dt><dd><span class="yen">' + esc(yen(b.priceJPY)) + "</span>（" + esc(b.rateNote || "") + "）</dd></div>";
    h += '<div class="row"><dt>Vehicle</dt><dd>' + esc(b.vehicle) + "（" + esc(b.plate) + "）</dd></div>";
    h += '<div class="row"><dt>Pick-up</dt><dd>' + esc(b.pickup) + "</dd></div>";
    h += '</dl><p class="fineprint">受け渡しは非対面です。返却も同じ場所へお願いします。</p></div></section>';

    /* 進行状況（説明文は置かず、2段ステッパーに一本化。
       本人確認マスのタップ結果はステッパー直下のメッセージ欄に出す） */
    h += '<section class="blk"><p class="slabel">Status — 進行状況</p><div class="status">' +
         stepsHtml(b) +
         '<p class="ins-upload-msg" data-identity-msg="' + esc(b.bookingNo) + '"></p>' +
         "</div></section>";

    /* お支払い（未払いの予約には Checkout 開始ボタンを出す。
       ウィザードを未完了のまま登録まで進めた借り手の受け皿） */
    if (!MOCK && b.progress && b.progress.payment === "unpaid" &&
        (b.status === "provisional" || b.status === "awaiting_insurance")) {
      h += '<section class="blk"><p class="slabel">Payment — お支払い</p><div class="card">' +
        '<p class="pending-note">お支払いがまだ完了していません。クレジットカードでのお支払い（Stripe）をお願いします。</p>' +
        '<button type="button" class="auth-btn" data-pay-btn="' + esc(b.bookingNo) + '">お支払いをする</button>' +
        '<p class="ins-upload-msg" data-pay-msg="' + esc(b.bookingNo) + '"></p>' +
        "</div></section>";
    }

    /* 本人確認の独立ボタンは置かない（ステッパーの「ご本人様確認」マスに吸収） */

    /* 保険情報（ステッパーの「保険確認」マスのアンカー先） */
    h += '<section class="blk" id="ins-sec-' + esc(b.bookingNo) + '"><p class="slabel">Insurance — 保険情報</p><div class="card">';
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

    /* キーの受け取り（ステッパーの「キー送付」マスのアンカー先） */
    h += '<section class="blk" id="key-sec-' + esc(b.bookingNo) + '"><p class="slabel">Key — キーの受け取り</p><div class="keybox">';
    if (b.key && b.key.shareLink && (b.status === "key_sent" || b.status === "in_use")) {
      h += "<p>スマホキーの招待リンクをお送りしました。</p>";
      h += '<p style="margin-top:16px"><a class="dm-btn" href="' + esc(b.key.shareLink) + '" target="_blank" rel="noopener">Teslaアプリでキーを開く</a></p>';
      h += "<p style=\"margin-top:14px\">リンクを開いてTeslaアプリにドライバー登録すると、お車を解錠・そのまま出発できます。</p>";
    } else {
      h += '<p class="k-wait">waiting for Key 🚗🤖</p>';
      h += "<p>スマホキーの招待リンクは、ご利用開始の3時間前から、このページで開けるようになります。</p>";
      h += '<p class="k-time">' + esc(fmtDateTimeJP(b.key && b.key.sendAt)) + "</p>";
      h += "<p>3時間前になると、この場所にキーを開くボタンが表示されます。リンクを開いてTeslaアプリにドライバー登録すると、お車を解錠・そのまま出発できます。<b>うまく開けない場合は、InstagramのDMにてお急ぎご連絡ください。</b></p>";
    }
    h += "</div></section>";

    /* 車両コントロール（利用中のみ。BOXIV風：エアコン・施錠解錠・目的地転送） */
    if (b.status === "in_use") {
      var no2 = esc(b.bookingNo);
      h += '<section class="blk"><p class="slabel">Vehicle — 車両コントロール</p><div class="card">' +
        '<div class="vc-grid">' +
        '<button type="button" class="auth-btn" data-vc="climate_on" data-vc-booking="' + no2 + '">エアコン ON</button>' +
        '<button type="button" class="auth-btn" data-vc="climate_off" data-vc-booking="' + no2 + '">エアコン OFF</button>' +
        '<button type="button" class="auth-btn" data-vc="lock" data-vc-booking="' + no2 + '">施錠</button>' +
        '<button type="button" class="auth-btn" data-vc="unlock" data-vc-booking="' + no2 + '">解錠</button>' +
        "</div>" +
        '<div class="vc-row"><label>温度 <select data-vc-temp="' + no2 + '">' +
        [18, 19, 20, 21, 22, 23, 24, 25, 26].map(function (t) {
          return '<option value="' + t + '"' + (t === 22 ? " selected" : "") + ">" + t + "℃</option>";
        }).join("") +
        '</select></label>' +
        '<button type="button" class="auth-btn" data-vc="set_temp" data-vc-booking="' + no2 + '">温度を設定</button></div>' +
        '<div class="vc-row"><input type="text" placeholder="目的地（住所・施設名）" maxlength="200" data-vc-dest="' + no2 + '">' +
        '<button type="button" class="auth-btn" data-vc="navigation" data-vc-booking="' + no2 + '">目的地を転送</button></div>' +
        '<p class="ins-upload-msg" data-vc-msg="' + no2 + '"></p>' +
        '<p class="fineprint">操作はご利用時間内のみ有効です。反映まで少し時間がかかる場合があります。</p>' +
        "</div></section>";
    }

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

  /* お支払いボタンの配線（未払いの予約だけ描画される）。
     Checkout セッションは所有者セッションで作成できる
     （POST /api/bookings/{no}/checkout はセッション or claim 認可） */
  function wirePaymentButtons(bookings) {
    (bookings || []).forEach(function (b) {
      var btn = document.querySelector('[data-pay-btn="' + b.bookingNo + '"]');
      if (!btn) return;
      var msg = document.querySelector('[data-pay-msg="' + b.bookingNo + '"]');
      btn.addEventListener("click", function () {
        btn.disabled = true;
        if (msg) msg.textContent = "お支払いの画面へ移動します…";
        C.createCheckoutSession(b.bookingNo).then(function (data) {
          if (data && data.url) { location.href = data.url; return; }
          if (msg) msg.textContent = "お支払いを開始できませんでした。もう一度お試しください。";
          btn.disabled = false;
        }).catch(function (e) {
          if (msg) msg.textContent = C.friendlyError(e);
          btn.disabled = false;
        });
      });
    });
  }

  /* ステッパーの「ご本人様確認」マスの配線（未確認の予約だけリンクで描画される）。
     独立した本人確認ボタンは置かず、このマスが開始動作を担う。
     保険確認・キー送付マスはアンカーリンクなので配線不要。 */
  function wireStepCells(bookings) {
    (bookings || []).forEach(function (b) {
      var cell = document.querySelector('[data-identity-cell="' + b.bookingNo + '"]');
      if (!cell) return;
      var msg = document.querySelector('[data-identity-msg="' + b.bookingNo + '"]');
      cell.addEventListener("click", function (ev) {
        if (ev && ev.preventDefault) ev.preventDefault();
        if (cell.dataset.busy) return;
        cell.dataset.busy = "1";
        if (msg) msg.textContent = "本人確認の画面へ移動します…";
        C.createIdentitySession(b.bookingNo).then(function (data) {
          if (data && data.url) { location.href = data.url; return; }
          if (msg) msg.textContent = "本人確認を開始できませんでした。もう一度お試しください。";
          delete cell.dataset.busy;
        }).catch(function (e) {
          if (msg) msg.textContent = C.friendlyError(e);
          delete cell.dataset.busy;
        });
      });
    });
  }

  /* 車両コントロールの配線（利用中の予約だけ描画される）。
     コマンド送信後は結果をポーリングしてメッセージ欄に出す。 */
  var VC_LABELS = {
    climate_on: "エアコンON", climate_off: "エアコンOFF",
    set_temp: "温度設定", lock: "施錠", unlock: "解錠",
    navigation: "目的地転送"
  };
  function wireVehicleControls(bookings) {
    (bookings || []).forEach(function (b) {
      if (b.status !== "in_use") return;
      var msg = document.querySelector('[data-vc-msg="' + b.bookingNo + '"]');
      var btns = document.querySelectorAll('[data-vc-booking="' + b.bookingNo + '"]');
      Array.prototype.forEach.call(btns, function (btn) {
        btn.addEventListener("click", function () {
          var cmd = btn.getAttribute("data-vc");
          var params = {};
          if (cmd === "set_temp") {
            var sel = document.querySelector('[data-vc-temp="' + b.bookingNo + '"]');
            params.tempC = sel ? Number(sel.value) : 22;
          }
          if (cmd === "navigation") {
            var inp = document.querySelector('[data-vc-dest="' + b.bookingNo + '"]');
            params.destination = inp ? inp.value.trim() : "";
            if (!params.destination) {
              if (msg) msg.textContent = "目的地を入力してください。";
              return;
            }
          }
          Array.prototype.forEach.call(btns, function (x) { x.disabled = true; });
          if (msg) msg.textContent = (VC_LABELS[cmd] || cmd) + "を送信中…";
          C.vehicleCommand(b.bookingNo, cmd, params).then(function (data) {
            var tries = 0;
            (function poll() {
              tries++;
              C.vehicleCommandStatus(b.bookingNo, data.id).then(function (st) {
                if (st.status === "done") {
                  if (msg) msg.textContent = (VC_LABELS[cmd] || cmd) + "が完了しました。";
                  Array.prototype.forEach.call(btns, function (x) { x.disabled = false; });
                } else if (st.status === "failed" || st.status === "expired") {
                  if (msg) msg.textContent = "実行できませんでした。少し待って、もう一度お試しください。";
                  Array.prototype.forEach.call(btns, function (x) { x.disabled = false; });
                } else if (tries < 30) {
                  setTimeout(poll, 3000);
                } else {
                  if (msg) msg.textContent = "反映に時間がかかっています。車両側でご確認ください。";
                  Array.prototype.forEach.call(btns, function (x) { x.disabled = false; });
                }
              }).catch(function () {
                if (tries < 30) setTimeout(poll, 3000);
                else Array.prototype.forEach.call(btns, function (x) { x.disabled = false; });
              });
            })();
          }).catch(function (e) {
            if (msg) msg.textContent = C.friendlyError(e);
            Array.prototype.forEach.call(btns, function (x) { x.disabled = false; });
          });
        });
      });
    });
  }

  /* 予約一覧の描画と各種配線をまとめて行う */
  function renderAll(userName, bookings) {
    renderBookings(userName, bookings);
    wireInsuranceUploads(bookings);
    wirePaymentButtons(bookings);
    wireStepCells(bookings);
    wireVehicleControls(bookings);
    refreshInsuranceStatuses(bookings);
  }

  /* 本人確認から戻った直後はサーバー側の保存状態が古いことがあるため、
     未確認の予約は identity/status で最新化し、
     verified になったら一覧を取り直してマスのリンクを消す（1回だけ）。 */
  var identitySyncDone = false;
  function syncIdentityStatuses(userName, bookings) {
    if (identitySyncDone || !C.identityStatus) return;
    var targets = (bookings || []).filter(function (b) {
      return b.progress && b.progress.identity === "unverified";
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

  /* 決済ページで支払ったまま画面を閉じた場合など、サーバー側の保存状態が
     古いことがあるため、未払いの予約は payment-status（Stripe へ再取得して
     DB に反映される）で最新化し、paid になったら一覧を取り直す（1回だけ）。 */
  var paymentSyncDone = false;
  function syncPaymentStatuses(userName, bookings) {
    if (paymentSyncDone || !C.paymentStatus) return;
    var targets = (bookings || []).filter(function (b) {
      return b.progress && b.progress.payment === "unpaid";
    });
    if (!targets.length) return;
    paymentSyncDone = true;
    Promise.all(targets.map(function (b) {
      return C.paymentStatus(b.bookingNo).catch(function () { return null; });
    })).then(function (results) {
      var anyPaid = results.some(function (r) { return r && r.paid; });
      if (!anyPaid) return;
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
      syncPaymentStatuses(user.name, bookings);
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

  document.addEventListener("click", function (e) {
    var btn = e.target.closest ? e.target.closest("[data-copy-no]") : null;
    if (!btn) return;
    var t = btn.getAttribute("data-copy-no");
    function done(){ btn.textContent = "コピーしました ✓"; setTimeout(function(){ btn.textContent = "予約番号をコピー"; }, 2000); }
    if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(t).then(done).catch(done);
    else { var ta=document.createElement("textarea"); ta.value=t; document.body.appendChild(ta); ta.select(); try{document.execCommand("copy");}catch(err){} ta.remove(); done(); }
  });
