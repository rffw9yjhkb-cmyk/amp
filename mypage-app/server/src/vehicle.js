/* ============================================================
   車両コントロール（BOXIV風・2026-12-15 本人決定）
   ------------------------------------------------------------
   エアコンON/OFF・温度設定、施錠・解錠、目的地転送。

   方式：コマンドキュー方式。
   - Worker は Tesla の秘密鍵・トークンを一切持たない。
     認可を通ったコマンドを D1 の vehicle_commands に積むだけ。
   - 実行はオーナー側の実行器（~/workspace/tesla-fleet/
     vehicle-command-executor.py）が管理トークンでキューを
     引き取り、VCP署名コマンド（tesla-control）／Fleet API
     （目的地転送）で実車へ送り、結果を書き戻す。
   - 理由：Tesla OAuth の refresh token / client secret は
     Muse コネクタの資格情報保管庫の中にあり Worker へ
     渡せないため。即時実行に移行する場合は、オーナーが
     Worker Secret へ資格情報を登録した上で VCP 署名を
     Worker 内実装に置き換える（キューAPIはそのまま流用可）。

   認可（厳守）:
   - ログインセッション必須（claim token では不可）。
   - 予約の所有者本人であること。
   - 予約ステータスが in_use（利用中）であること。
   - 現在時刻が予約の利用時間帯 [開始, 終了] の中であること。
   どれか欠けたらコマンドは積まれない。
   ============================================================ */
import { json, readJson, randomToken } from "./util.js";
import { sessionFromRequest } from "./session.js";
import { loadBookingRow } from "./booking-access.js";

export const VEHICLE_COMMANDS = [
  "climate_on", "climate_off", "set_temp", "lock", "unlock", "navigation"
];
const QUEUE_TTL_MS = 5 * 60 * 1000;      // 積んでから5分で失効
const RATE_LIMIT_PER_MIN = 6;            // 1予約あたり1分6件まで

async function ensureTable(db) {
  await db.prepare(
    `CREATE TABLE IF NOT EXISTS vehicle_commands (
       id TEXT PRIMARY KEY,
       booking_no TEXT NOT NULL,
       user_id TEXT NOT NULL,
       command TEXT NOT NULL,
       params TEXT NOT NULL DEFAULT '{}',
       status TEXT NOT NULL DEFAULT 'queued',
       result TEXT,
       created_at INTEGER NOT NULL,
       claimed_at INTEGER,
       finished_at INTEGER
     )`
  ).run();
  await db.prepare(
    "CREATE INDEX IF NOT EXISTS idx_vcmd_status ON vehicle_commands(status, created_at)"
  ).run();
}

/* 予約の利用時間帯（JSTの date+startTime+durationHours → epoch ms） */
export function bookingWindowMs(booking) {
  if (!booking || !booking.date || !booking.startTime) return null;
  const start = new Date(`${booking.date}T${booking.startTime}:00+09:00`).getTime();
  const dur = Number(booking.durationHours);
  if (!Number.isFinite(start) || !Number.isFinite(dur) || dur <= 0) return null;
  return { start, end: start + dur * 3600 * 1000 };
}

export function validateCommand(body) {
  if (!body || !VEHICLE_COMMANDS.includes(body.command)) {
    return { error: "invalid_command" };
  }
  const params = {};
  if (body.command === "set_temp") {
    const t = Number(body.tempC);
    if (!Number.isFinite(t) || t < 16 || t > 28 || (t * 2) % 1 !== 0) {
      return { error: "invalid_temp" };
    }
    params.tempC = t;
  }
  if (body.command === "navigation") {
    const dest = typeof body.destination === "string" ? body.destination.trim() : "";
    if (!dest || dest.length > 200) return { error: "invalid_destination" };
    params.destination = dest;
  }
  return { command: body.command, params };
}

function isAdmin(env, request) {
  return !!env.ADMIN_TOKEN &&
    request.headers.get("X-Admin-Token") === env.ADMIN_TOKEN;
}

/* POST /api/bookings/{bookingNo}/vehicle-command */
export async function createVehicleCommand(env, request, bookingNo) {
  const session = await sessionFromRequest(env, request);
  if (!session) return json(env, request, 401, { error: "unauthorized" });
  const body = await readJson(request);
  const v = validateCommand(body);
  if (v.error) return json(env, request, 400, { error: v.error });

  const row = await loadBookingRow(env.DB, bookingNo);
  if (!row || row.booking.userId !== session.sub) {
    return json(env, request, 404, { error: "not_found" });
  }
  const booking = row.booking;
  if (booking.status !== "in_use") {
    return json(env, request, 403, { error: "not_in_use" });
  }
  const win = bookingWindowMs(booking);
  const now = Date.now();
  if (!win || now < win.start || now > win.end) {
    return json(env, request, 403, { error: "outside_window" });
  }

  await ensureTable(env.DB);
  const recent = await env.DB.prepare(
    "SELECT COUNT(*) AS n FROM vehicle_commands WHERE booking_no = ? AND created_at > ?"
  ).bind(bookingNo, now - 60 * 1000).first();
  if (recent && Number(recent.n) >= RATE_LIMIT_PER_MIN) {
    return json(env, request, 429, { error: "rate_limited" });
  }

  const id = "vcmd_" + randomToken(18);
  await env.DB.prepare(
    `INSERT INTO vehicle_commands
       (id, booking_no, user_id, command, params, status, created_at)
     VALUES (?, ?, ?, ?, ?, 'queued', ?)`
  ).bind(id, bookingNo, session.sub, v.command, JSON.stringify(v.params), now).run();
  return json(env, request, 202, { id, status: "queued", command: v.command });
}

/* GET /api/bookings/{bookingNo}/vehicle-command/{id} */
export async function vehicleCommandStatus(env, request, bookingNo, id) {
  const session = await sessionFromRequest(env, request);
  if (!session) return json(env, request, 401, { error: "unauthorized" });
  await ensureTable(env.DB);
  const row = await env.DB.prepare(
    "SELECT id, command, status, result, created_at, finished_at FROM vehicle_commands WHERE id = ? AND booking_no = ? AND user_id = ?"
  ).bind(id, bookingNo, session.sub).first();
  if (!row) return json(env, request, 404, { error: "not_found" });
  let status = row.status;
  if (status === "queued" && Date.now() - Number(row.created_at) > QUEUE_TTL_MS) {
    status = "expired";
  }
  return json(env, request, 200, {
    id: row.id, command: row.command, status,
    result: row.result || null
  });
}

/* GET /api/vehicle-commands/has-pending
   実行器の見張りフック用。件数・内容は出さず有無だけ返す。 */
export async function hasPending(env, request) {
  await ensureTable(env.DB);
  const row = await env.DB.prepare(
    "SELECT COUNT(*) AS n FROM vehicle_commands WHERE status = 'queued' AND created_at > ?"
  ).bind(Date.now() - QUEUE_TTL_MS).first();
  return json(env, request, 200, { pending: !!(row && Number(row.n) > 0) });
}

/* GET /admin/vehicle-commands/pending（管理トークン）
   失効分を expired に落としてから、queued を running にして返す。 */
export async function adminClaimPending(env, request) {
  if (!isAdmin(env, request)) return json(env, request, 401, { error: "unauthorized" });
  await ensureTable(env.DB);
  const now = Date.now();
  await env.DB.prepare(
    "UPDATE vehicle_commands SET status = 'expired', finished_at = ? WHERE status = 'queued' AND created_at <= ?"
  ).bind(now, now - QUEUE_TTL_MS).run();
  const { results } = await env.DB.prepare(
    "SELECT id, booking_no, command, params, created_at FROM vehicle_commands WHERE status = 'queued' ORDER BY created_at ASC LIMIT 10"
  ).all();
  const commands = [];
  for (const r of results || []) {
    const upd = await env.DB.prepare(
      "UPDATE vehicle_commands SET status = 'running', claimed_at = ? WHERE id = ? AND status = 'queued'"
    ).bind(now, r.id).run();
    if (upd && upd.meta && Number(upd.meta.changes) === 1) {
      let params = {};
      try { params = JSON.parse(r.params || "{}"); } catch { /* 空でよい */ }
      commands.push({
        id: r.id, bookingNo: r.booking_no, command: r.command,
        params, createdAt: Number(r.created_at)
      });
    }
  }
  return json(env, request, 200, { commands });
}

/* POST /admin/vehicle-commands/{id}/result（管理トークン） */
export async function adminCommandResult(env, request, id) {
  if (!isAdmin(env, request)) return json(env, request, 401, { error: "unauthorized" });
  const body = await readJson(request);
  const ok = !!(body && body.ok);
  const detail = body && typeof body.detail === "string"
    ? body.detail.slice(0, 300) : null;
  await ensureTable(env.DB);
  const upd = await env.DB.prepare(
    "UPDATE vehicle_commands SET status = ?, result = ?, finished_at = ? WHERE id = ? AND status = 'running'"
  ).bind(ok ? "done" : "failed", detail, Date.now(), id).run();
  if (!upd || !upd.meta || Number(upd.meta.changes) !== 1) {
    return json(env, request, 404, { error: "not_found" });
  }
  return json(env, request, 200, { ok: true });
}
