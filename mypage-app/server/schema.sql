-- ============================================================
-- AMP. マイページ認証 + 予約データ — D1 スキーマ
-- ------------------------------------------------------------
-- 適用方法（デプロイ時）:
--   wrangler d1 create amp-db
--   wrangler d1 execute amp-db --remote --file=./schema.sql
-- ローカル検証では test/d1-shim.js が同じSQLを node:sqlite に流す。
-- ============================================================

CREATE TABLE IF NOT EXISTS users (
  id          TEXT PRIMARY KEY,              -- "usr_" + UUID
  name        TEXT NOT NULL,                 -- 表示名（例：山田 太郎）
  email       TEXT,                          -- 予約との突合用（任意・重複チェックはアプリ側）
  facebook_id TEXT UNIQUE,                   -- Facebook のユーザーID（連携時のみ）
  created_at  TEXT NOT NULL,                 -- ISO 8601
  updated_at  TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS credentials (
  credential_id TEXT PRIMARY KEY,            -- WebAuthn クレデンシャルID（base64url）
  user_id       TEXT NOT NULL REFERENCES users(id),
  public_key    TEXT NOT NULL,               -- COSE公開鍵（base64url）
  counter       INTEGER NOT NULL DEFAULT 0,  -- 署名カウンタ（リプレイ検知用）
  transports    TEXT,                        -- JSON配列（例：["internal","hybrid"]）
  device_type   TEXT,                        -- "singleDevice" / "multiDevice"
  backed_up     INTEGER NOT NULL DEFAULT 0,  -- 0/1
  created_at    TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_credentials_user ON credentials(user_id);

-- WebAuthn のチャレンジ（ワンタイム・5分で失効）
CREATE TABLE IF NOT EXISTS challenges (
  id         TEXT PRIMARY KEY,               -- フローID（ランダム・推測不可）
  user_id    TEXT,                           -- register/add はユーザー確定、auth は NULL（discoverable）
  purpose    TEXT NOT NULL,                  -- 'register' | 'auth' | 'add-passkey'
  challenge  TEXT NOT NULL,                  -- base64url
  expires_at INTEGER NOT NULL,               -- unix ミリ秒
  created_at INTEGER NOT NULL
);

-- Facebook OAuth の state（CSRF対策・10分で失効）
CREATE TABLE IF NOT EXISTS oauth_states (
  state      TEXT PRIMARY KEY,
  return_to  TEXT NOT NULL,                  -- 許可オリジン内の戻り先URL
  user_id    TEXT,                           -- 連携モード時：ログイン中ユーザーID
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);

-- 予約レコード（本体は data-model.md の Booking JSON をそのまま保持）
CREATE TABLE IF NOT EXISTS bookings (
  booking_no TEXT PRIMARY KEY,               -- 例：AMP-2026-0007
  user_id    TEXT NOT NULL,                  -- 所有者（users.id。ゲスト予約は "guest"）
  status     TEXT NOT NULL,                  -- data-model.md のステータス
  data       TEXT NOT NULL,                  -- Booking JSON 全体
  claim_hash TEXT,                           -- ゲスト用 claim token の SHA-256（claim 済み/通常予約は NULL）
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_bookings_user ON bookings(user_id);

CREATE TABLE IF NOT EXISTS insurance_uploads (
  id               TEXT PRIMARY KEY,         -- 例：ins_xxx
  user_id          TEXT NOT NULL,            -- アップロードしたユーザー（users.id）
  booking_ref      TEXT,                     -- 予約番号（判明している場合）
  mime             TEXT NOT NULL,            -- image/jpeg
  data             TEXT NOT NULL,            -- data URL（圧縮済みJPEG）
  created_at       TEXT NOT NULL,
  judgement_status TEXT,                     -- 'pass' | 'needs_review'（判定前は NULL）
  judgement        TEXT                      -- 判定の詳細JSON（抽出フィールド＋項目別結果）
);
CREATE INDEX IF NOT EXISTS idx_insurance_user ON insurance_uploads(user_id);

-- Stripe Identity（本人確認）セッションの参照情報
-- 免許証画像などの本人確認データ自体は保持しない（Stripe 側で完結）。
CREATE TABLE IF NOT EXISTS stripe_identity_sessions (
  id          TEXT PRIMARY KEY,              -- Stripe の verification session ID（vs_...）
  user_id     TEXT NOT NULL,                 -- 自前ユーザーID（users.id）
  booking_ref TEXT,                          -- 予約番号（判明している場合）
  status      TEXT NOT NULL,                 -- requires_input | processing | verified | canceled
  created_at  TEXT NOT NULL,
  updated_at  TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_stripe_identity_user ON stripe_identity_sessions(user_id);

-- Stripe Checkout（支払い）セッションの参照情報
-- カード情報は保持しない。金額はサーバー側再計算値（src/pricing.js）。
CREATE TABLE IF NOT EXISTS stripe_checkout_sessions (
  id                TEXT PRIMARY KEY,        -- Stripe の Checkout session ID（cs_...）
  user_id           TEXT NOT NULL,           -- 自前ユーザーID（users.id）
  booking_ref       TEXT NOT NULL,           -- 予約番号
  amount_jpy        INTEGER NOT NULL,        -- 請求金額（円・サーバー側再計算）
  currency          TEXT NOT NULL DEFAULT 'jpy',
  status            TEXT,                    -- open | complete | expired
  payment_status    TEXT,                    -- unpaid | paid | no_payment_required
  payment_intent_id TEXT,                    -- pi_...（支払い完了後に判明）
  created_at        TEXT NOT NULL,
  updated_at        TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_stripe_checkout_booking ON stripe_checkout_sessions(booking_ref);
CREATE INDEX IF NOT EXISTS idx_stripe_checkout_user ON stripe_checkout_sessions(user_id);

-- 車両コントロール（2026-12-15）のコマンドキュー（migrations/0004）
CREATE TABLE IF NOT EXISTS vehicle_commands (
  id          TEXT PRIMARY KEY,
  booking_no  TEXT NOT NULL,
  user_id     TEXT NOT NULL,
  command     TEXT NOT NULL,
  params      TEXT NOT NULL DEFAULT '{}',
  status      TEXT NOT NULL DEFAULT 'queued',
  result      TEXT,
  created_at  INTEGER NOT NULL,
  claimed_at  INTEGER,
  finished_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_vcmd_status ON vehicle_commands(status, created_at);
