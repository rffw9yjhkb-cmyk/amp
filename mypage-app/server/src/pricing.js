/* ============================================================
   レンタカー料金の再計算（サーバー側の正本）
   ------------------------------------------------------------
   index.html のウィザード内 RATES / HOLIDAYS / priceFor と
   必ず一致させること。フロント表示はあくまで目安で、決済金額は
   このモジュールで予約内容（利用日・利用時間）から再計算した
   値を正とする（クライアント申告額は信用しない）。

   料金（車両分のみ。保険料は PayPay 等で別途支払いのため含まない）:
   - 6時間 : 平日 ¥6,000 / 土日祝 ¥8,000
   - 12時間: 平日 ¥9,000 / 土日祝 ¥11,000
   - 24時間: 平日 ¥12,000 / 土日祝 ¥14,000

   複数日（最大7日=168時間）の料金ルール（オーナー決定）:
   - 24時間ブロック × 日数 ＋ 端数ブロックで構成する。
   - 端数は寄せて計算する: ≦6時間→6時間料金、≦12時間→12時間
     料金、>12時間→24時間ブロックをもう1つ。
   - 各セグメントの日区分（平日／土日祝）は、そのセグメントの
     実際の時間帯 [開始, 終了) のうち、平日の暦日に属する時間と
     土日祝の暦日に属する時間を比べ、多い方で決める（割合・
     多数決方式。同点の場合は土日祝扱い）。
     例：金曜21時開始の24時間は金曜分3時間・土曜分21時間で
     土日祝料金になる。
   - 複数日割引：合計が24時間以上の場合、最初の24時間ブロック
     より後のセグメント（2つ目以降の24時間ブロック＋端数
     ブロック）は20%OFF（×0.8）。割引後の金額は10円単位で
     四捨五入して統一する（現行レートでは端数は発生しない）。
     割引は車両料金のみが対象（保険料は含まない）。
   - 最小6時間・最大168時間。それ以外は不正（null）。
   - startTime は "H:MM" / "HH:MM"。省略時は UI の既定値
     "10:00" として計算する。不正な文字列は null。
   ============================================================ */

export const RATES = {
  6: { wd: 6000, we: 8000 },
  12: { wd: 9000, we: 11000 },
  24: { wd: 12000, we: 14000 }
};

export const MIN_DURATION_HOURS = 6;
export const MAX_DURATION_HOURS = 168; /* 7日 */

/* index.html の HOLIDAYS と一致させること（YYYY-MM-DD） */
export const HOLIDAYS = [
  "2026-11-23", "2027-01-01", "2027-01-11",
  "2027-02-11", "2027-02-23", "2027-03-20"
];

/** "YYYY-MM-DD" を {y, m, d} に分解する。不正な形式は null。 */
function parseDate(dateStr) {
  if (typeof dateStr !== "string") return null;
  const m = dateStr.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return null;
  const y = Number(m[1]), mo = Number(m[2]), d = Number(m[3]);
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return null;
  return { y, m: mo, d };
}

function formatDate({ y, m, d }) {
  const p2 = (n) => String(n).padStart(2, "0");
  return `${y}-${p2(m)}-${p2(d)}`;
}

/** "YYYY-MM-DD" に n 日を加えた "YYYY-MM-DD"（暦日ベース） */
export function addDays(dateStr, n) {
  const p = parseDate(dateStr);
  if (!p) return null;
  const t = new Date(Date.UTC(p.y, p.m - 1, p.d + n));
  return formatDate({
    y: t.getUTCFullYear(), m: t.getUTCMonth() + 1, d: t.getUTCDate()
  });
}

/** 土日または祝日リストに含まれる日か（曜日は暦日から決定的に求める） */
export function isWeekendOrHoliday(dateStr) {
  const p = parseDate(dateStr);
  if (!p) return false;
  if (HOLIDAYS.includes(dateStr)) return true;
  const dow = new Date(Date.UTC(p.y, p.m - 1, p.d)).getUTCDay();
  return dow === 0 || dow === 6;
}

/** 利用時間が予約可能な範囲（6〜168時間の整数）か */
export function isValidDurationHours(durationHours) {
  return Number.isInteger(durationHours) &&
    durationHours >= MIN_DURATION_HOURS &&
    durationHours <= MAX_DURATION_HOURS;
}

/** startTime "H:MM"/"HH:MM" を 0時からの分数にする。
    省略（undefined/null）は UI 既定の "10:00"。不正は null。 */
function parseStartMinutes(startTime) {
  if (startTime === undefined || startTime === null) return 10 * 60;
  if (typeof startTime !== "string") return null;
  const m = startTime.match(/^(\d{1,2}):([0-5]\d)$/);
  if (!m) return null;
  const h = Number(m[1]);
  if (h > 23) return null;
  return h * 60 + Number(m[2]);
}

/**
 * セグメントの実際の時間帯 [開始日時, +actualHours) について、
 * 土日祝の暦日に属する時間の方が多い（または同点）かを返す。
 * 多数決で同点の場合は土日祝扱い。
 */
export function segmentIsWeekendOrHoliday(date, startMinutes, actualHours) {
  let we = 0, wd = 0;
  let remain = Math.round(actualHours * 60);
  let cur = date;
  let minute = startMinutes;
  while (remain > 0) {
    const chunk = Math.min(remain, 1440 - minute);
    if (isWeekendOrHoliday(cur)) we += chunk; else wd += chunk;
    remain -= chunk;
    minute = 0;
    cur = addDays(cur, 1);
    if (cur === null) break;
  }
  return we >= wd;
}

/** 20%OFF後のセグメント料金。10円単位で四捨五入して統一する
    （現行レートは全て100円単位で ×0.8 の端数は発生しない）。 */
export function discountedRateJPY(rate) {
  return Math.round((rate * 4 / 5) / 10) * 10;
}

/**
 * 利用時間を料金ブロックに分解する。
 * [{ startDate, startMinutes, actualHours, blockHours }] の配列
 * （開始順）。startDate / startMinutes はそのセグメントが実際に
 * 始まる暦日と時刻（0時からの分数）。actualHours はセグメントの
 * 実際の長さ（端数ブロックは寄せ前の時間）、blockHours は料金表
 * の区分（端数は ≦6h→6、≦12h→12、>12h→24 に寄せる）。
 * 不正な日付・時刻・時間は null。
 */
export function splitDurationBlocks(date, startTime, durationHours) {
  const startMinutes0 = parseStartMinutes(startTime);
  if (!parseDate(date) || startMinutes0 === null ||
      !isValidDurationHours(durationHours)) return null;
  const blocks = [];
  const fullDays = Math.floor(durationHours / 24);
  const rem = durationHours - fullDays * 24;
  let offsetMin = 0; /* 貸出開始からの経過分数 */
  const push = (actualHours, blockHours) => {
    const abs = startMinutes0 + offsetMin;
    blocks.push({
      startDate: addDays(date, Math.floor(abs / 1440)),
      startMinutes: abs % 1440,
      actualHours,
      blockHours
    });
    offsetMin += actualHours * 60;
  };
  for (let i = 0; i < fullDays; i++) push(24, 24);
  if (rem > 0) {
    push(rem, rem <= 6 ? 6 : rem <= 12 ? 12 : 24);
  }
  return blocks;
}

/**
 * 予約内容から車両料金（円）を再計算する。
 * 対応していない利用時間・不正な日付・時刻は null
 * （呼び出し側でエラーにする）。
 */
export function computePriceJPY({ date, startTime, durationHours } = {}) {
  const blocks = splitDurationBlocks(date, startTime, durationHours);
  if (!blocks) return null;
  const multiDay = durationHours >= 24;
  let total = 0;
  blocks.forEach((b, i) => {
    const rate = RATES[b.blockHours];
    let seg = segmentIsWeekendOrHoliday(b.startDate, b.startMinutes, b.actualHours)
      ? rate.we : rate.wd;
    if (multiDay && i >= 1) seg = discountedRateJPY(seg);
    total += seg;
  });
  return total;
}

/** 利用時間からプラン名。24時間の倍数（2日以上）は「N日間プラン」、
    それ以外は「◯時間プラン」。不正な時間は null。 */
export function planNameFor(durationHours) {
  if (!isValidDurationHours(durationHours)) return null;
  if (durationHours > 24 && durationHours % 24 === 0) {
    return `${durationHours / 24}日間プラン`;
  }
  return `${durationHours}時間プラン`;
}
