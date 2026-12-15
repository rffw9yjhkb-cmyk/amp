/* ============================================================
   AMP. 認証 + 予約データAPI — Cloudflare Worker（自前実装）
   ------------------------------------------------------------
   構成（すべて無料枠）:
   - Cloudflare Workers（実行基盤）+ D1（ユーザー/パスキー/予約）
   - パスキー：WebAuthn を SimpleWebAuthn で実装（外部認証サービスなし）
   - Facebookログイン：OAuth（Graph API）を直接実装
   - セッション：署名付きJWT（HS256）を自前発行・検証

   エンドポイント:
   - GET  /health
   - POST /auth/webauthn/register/options   初回登録（パスキー）の開始
   - POST /auth/webauthn/register/verify    初回登録の検証→セッション発行
   - POST /auth/webauthn/auth/options       ログインの開始（discoverable）
   - POST /auth/webauthn/auth/verify        ログインの検証→セッション発行
   - POST /auth/webauthn/add/options        パスキー追加の開始（要セッション）
   - POST /auth/webauthn/add/verify         パスキー追加の検証
   - GET  /auth/facebook/start              Facebook OAuth 開始（302）
   - GET  /auth/facebook/callback           Facebook OAuth 戻り（セッション発行→302）
   - GET  /auth/me                          ログイン中ユーザー情報
   - POST /auth/logout                      ログアウト（Cookie消去）
   - GET  /bookings/me                      本人の予約一覧
   - POST /api/bookings                     仮予約レコードの作成（セッション任意・provisional。
                                            ゲスト作成時は claim token を発行）
   - POST /api/bookings/{bookingNo}/claim   ゲスト予約をログインユーザーへ紐付け
                                            （セッション必須＋claim token）
   - PUT  /admin/bookings/{bookingNo}       予約の作成/更新（管理トークン）
   - POST /api/insurance                    保険スクショのアップロード（複数枚可）＋自動判定
                                            （セッション or ゲスト予約の claim token）
   - GET  /api/insurance/mine               自分のアップロードの判定ステータス
   - POST /admin/insurance/{id}/judge       抽出フィールドで再判定（管理トークン）
   - POST /api/identity/session             Stripe Identity 本人確認セッション作成
                                            （セッション or 予約番号つき claim）
   - GET  /api/identity/status              本人確認の状態取得（Stripeから再取得。
                                            セッション or 予約番号つき claim）
   - POST /api/bookings/{bookingNo}/checkout 予約の Stripe Checkout 作成（セッション or claim）
   - GET  /api/bookings/{bookingNo}/payment-status 支払い状態の取得・反映（セッション or claim）
     （Stripe 系は STRIPE_API_KEY 未設定時 503。src/payments.js 参照）

   バインディング: D1 "DB"
   変数（wrangler.toml [vars]）: RP_ID / RP_NAME / ALLOWED_ORIGINS /
     EXPECTED_ORIGINS / MYPAGE_URL / FACEBOOK_APP_ID
   Secrets（wrangler secret）: SESSION_SECRET / FACEBOOK_APP_SECRET / ADMIN_TOKEN /
     STRIPE_API_KEY（制限付きキー想定。未設定でも既存機能は動作）
   データ構造は docs/data-model.md、デプロイ手順は server/README.md。
   ============================================================ */
import * as webauthn from "./src/webauthn.js";
import * as facebook from "./src/facebook.js";
import * as bookings from "./src/bookings.js";
import * as insurance from "./src/insurance.js";
import * as payments from "./src/payments.js";
import * as vehicle from "./src/vehicle.js";
import { json, corsHeaders } from "./src/util.js";

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;
    const method = request.method;

    if (method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders(env, request) });
    }

    try {
      /* 死活確認 */
      if (method === "GET" && path === "/health") {
        return json(env, request, 200, { ok: true });
      }

      /* パスキー（WebAuthn） */
      if (method === "POST" && path === "/auth/webauthn/register/options") return webauthn.registerOptions(env, request);
      if (method === "POST" && path === "/auth/webauthn/register/verify") return webauthn.registerVerify(env, request);
      if (method === "POST" && path === "/auth/webauthn/auth/options") return webauthn.authOptions(env, request);
      if (method === "POST" && path === "/auth/webauthn/auth/verify") return webauthn.authVerify(env, request);
      if (method === "POST" && path === "/auth/webauthn/add/options") return webauthn.addOptions(env, request);
      if (method === "POST" && path === "/auth/webauthn/add/verify") return webauthn.addVerify(env, request);

      /* Facebook OAuth */
      if (method === "GET" && path === "/auth/facebook/start") return facebook.facebookStart(env, request);
      if (method === "GET" && path === "/auth/facebook/callback") return facebook.facebookCallback(env, request);

      /* セッション */
      if (method === "GET" && path === "/auth/me") return bookings.authMe(env, request);
      if (method === "POST" && path === "/auth/logout") return bookings.authLogout(env, request);

      /* 保険スクリーンショット */
      if (method === "POST" && path === "/api/insurance") return insurance.postInsurance(env, request);
      if (method === "GET" && path === "/api/insurance/mine") return insurance.myInsurance(env, request);
      if (method === "GET" && path === "/admin/insurance") return insurance.adminListInsurance(env, request);
      const insJudgeMatch = path.match(/^\/admin\/insurance\/(.+)\/judge$/);
      if (method === "POST" && insJudgeMatch) {
        return insurance.adminJudgeInsurance(env, request, decodeURIComponent(insJudgeMatch[1]));
      }
      const insMatch = path.match(/^\/admin\/insurance\/(.+)$/);
      if (method === "GET" && insMatch) {
        return insurance.adminGetInsurance(env, request, decodeURIComponent(insMatch[1]));
      }

      /* Stripe 本人確認・支払い（STRIPE_API_KEY 未設定時は 503） */
      if (method === "POST" && path === "/api/identity/session") return payments.createIdentitySession(env, request);
      if (method === "GET" && path === "/api/identity/status") return payments.identityStatus(env, request);
      const checkoutMatch = path.match(/^\/api\/bookings\/(.+)\/checkout$/);
      if (method === "POST" && checkoutMatch) {
        return payments.createBookingCheckout(env, request, decodeURIComponent(checkoutMatch[1]));
      }
      const payStatusMatch = path.match(/^\/api\/bookings\/(.+)\/payment-status$/);
      if (method === "GET" && payStatusMatch) {
        return payments.bookingPaymentStatus(env, request, decodeURIComponent(payStatusMatch[1]));
      }

      /* 車両コントロール（利用中のみ・セッション必須。src/vehicle.js） */
      if (method === "GET" && path === "/api/vehicle-commands/has-pending") {
        return vehicle.hasPending(env, request);
      }
      const vcmdMatch = path.match(/^\/api\/bookings\/(.+)\/vehicle-command$/);
      if (method === "POST" && vcmdMatch) {
        return vehicle.createVehicleCommand(env, request, decodeURIComponent(vcmdMatch[1]));
      }
      const vcmdStatusMatch = path.match(/^\/api\/bookings\/(.+)\/vehicle-command\/(.+)$/);
      if (method === "GET" && vcmdStatusMatch) {
        return vehicle.vehicleCommandStatus(
          env, request,
          decodeURIComponent(vcmdStatusMatch[1]),
          decodeURIComponent(vcmdStatusMatch[2])
        );
      }
      if (method === "GET" && path === "/admin/vehicle-commands/pending") {
        return vehicle.adminClaimPending(env, request);
      }
      const vcmdResultMatch = path.match(/^\/admin\/vehicle-commands\/(.+)\/result$/);
      if (method === "POST" && vcmdResultMatch) {
        return vehicle.adminCommandResult(env, request, decodeURIComponent(vcmdResultMatch[1]));
      }

      /* 予約データ */
      if (method === "GET" && path === "/bookings/me") return bookings.bookingsMe(env, request);
      if (method === "POST" && path === "/api/bookings") return bookings.createBooking(env, request);
      const claimMatch = path.match(/^\/api\/bookings\/(.+)\/claim$/);
      if (method === "POST" && claimMatch) {
        return bookings.claimBooking(env, request, decodeURIComponent(claimMatch[1]));
      }
      const adminMatch = path.match(/^\/admin\/bookings\/(.+)$/);
      if (method === "PUT" && adminMatch) {
        return bookings.adminPutBooking(env, request, decodeURIComponent(adminMatch[1]));
      }

      return json(env, request, 404, { error: "not found" });
    } catch (e) {
      return json(env, request, 500, { error: "internal_error" });
    }
  }
};
