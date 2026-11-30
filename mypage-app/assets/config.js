/* ============================================================
   AMP. マイページ / ウィザード認証 — 設定ファイル
   ------------------------------------------------------------
   ★ 秘密情報はここに書かないこと。
     ここに入れるのは「公開してよいURL」だけです。
     （Facebook App Secret / セッション署名鍵 / 管理トークンは
       Cloudflare Worker の Secrets にのみ置きます）

   API_BASE が未設定（空文字）の間はモックモードで動作し、
   実際の認証は行われません。
   ============================================================ */
window.AMP_CONFIG = {
  /* 認証+予約API（Cloudflare Worker）のベースURL
     例: "https://amp-auth.your-subdomain.workers.dev"
     デプロイ後に発行される URL をここへ入れる（OWNER-STEPS.md 参照）。 */
  API_BASE: "https://amp-auth.rffw9yjhkb.workers.dev",

  /* Facebookログイン（OAuth）の App ID（公開情報）
     実際のOAuth処理は Worker 側で行い、App Secret は Worker の
     Secrets にのみ置く。ここに入れるのは公開してよい App ID だけ。
     ★ Worker 側の FACEBOOK_APP_ID（wrangler.toml の [vars]）と
       同じ値を入れること（片方だけ設定すると配線が有効にならない）。
     空文字の間は Facebook 配線は無効：ウィザードで Facebook を
     選んでも遷移せず「準備中」の案内を出す。未設定のまま Worker の
     /auth/facebook/start へ遷移すると 503 のエラー画面に取り残される
     ため、フロント側で遷移をガードしている。 */
  FACEBOOK_APP_ID: "1133897466097893",

  /* マイページのURL（ウィザードからの導線・DM通知で使用） */
  MYPAGE_URL: "https://rffw9yjhkb-cmyk.github.io/amp/mypage-app/mypage.html",

  /* オーナーの Instagram DM */
  INSTAGRAM_DM_URL: "https://ig.me/m/tesla_model3.chuo",

  /* 予約ステップ3（Stripe 本人確認・お支払い）の本番有効化フラグ。
     false の間はボタンは「準備中」表示・無効のままで、配線
     （wizard-booking.js）は一切動作しない。
     有効化の条件：Worker に STRIPE_API_KEY（制限付きキー）を登録し、
     migrations/0002_stripe.sql を適用済みであること。
     true に変えるだけでステップ3の2ボタンが有効になる。
     本人確認/支払いの開始前に、wizard-booking.js が POST /api/bookings
     で仮予約（provisional）を作成して予約番号を確保する。 */
  BOOKING_LIVE: true
};

/* 認証APIが設定済みかどうか（モックモード判定に使用） */
window.AMP_AUTH_CONFIGURED = function () {
  var b = window.AMP_CONFIG && window.AMP_CONFIG.API_BASE;
  return !!b && b.indexOf("YOUR") < 0;
};

/* Facebookログインが使える状態かどうか
   （API_BASE と FACEBOOK_APP_ID の両方が設定済みのときだけ有効） */
window.AMP_FACEBOOK_CONFIGURED = function () {
  if (!window.AMP_AUTH_CONFIGURED()) return false;
  var id = window.AMP_CONFIG && window.AMP_CONFIG.FACEBOOK_APP_ID;
  return !!id && String(id).indexOf("YOUR") < 0;
};

/* 予約の本人確認・お支払い（Stripe）が本番有効化されているかどうか
   （認証API設定済み かつ BOOKING_LIVE が true のときだけ有効） */
window.AMP_BOOKING_LIVE = function () {
  if (!window.AMP_AUTH_CONFIGURED()) return false;
  return !!(window.AMP_CONFIG && window.AMP_CONFIG.BOOKING_LIVE === true);
};
