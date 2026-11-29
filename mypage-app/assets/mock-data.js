/* ============================================================
   AMP. マイページ — モックデータ
   実キー未設定時（および予約API未接続時）の表示確認用。
   構造は docs/data-model.md の Booking モデルと同一。
   ============================================================ */
window.AMP_MOCK = {
  user: {
    name: "山田 太郎",
    email: "sample@example.com"
  },
  bookings: [
    {
      bookingNo: "AMP-2026-0007",
      status: "confirmed",
      date: "2026-11-30",
      startTime: "06:00",
      endTime: "18:00",
      durationHours: 12,
      planName: "12時間プラン",
      priceJPY: 9000,
      rateNote: "平日料金・充電代込み",
      vehicle: "Tesla Model 3",
      plate: "品川 342 り 802",
      pickup: "東京都中央区湊3-13-11",
      insurance: {
        provider: "PayPayほけん「あんしんドライブ」",
        plan: "お手軽プラン",
        periodStart: "2026-11-30T06:00+09:00",
        periodEnd: "2026-11-30T18:00+09:00",
        policyNo: "00Y2P8000007",
        insuredName: "山田 太郎",
        verifiedAt: "2026-11-16T10:00+09:00"
      },
      key: {
        sendAt: "2026-11-30T06:00+09:00",
        shareLink: null,
        invitationId: null
      }
    },
    {
      bookingNo: "AMP-2026-0016",
      status: "awaiting_insurance",
      date: "2026-12-05",
      startTime: "12:00",
      endTime: "18:00",
      durationHours: 6,
      planName: "6時間プラン",
      priceJPY: 6000,
      rateNote: "平日料金・充電代込み",
      vehicle: "Tesla Model 3",
      plate: "品川 342 り 802",
      pickup: "東京都中央区湊3-13-11",
      insurance: null,
      /* スクショ判定ステータスの表示サンプル（実モードではAPIから取得） */
      insuranceCheck: { status: "needs_review", updatedAt: "2026-11-29T10:00+09:00" },
      key: {
        sendAt: "2026-12-05T12:00+09:00",
        shareLink: null,
        invitationId: null
      }
    }
  ]
};
