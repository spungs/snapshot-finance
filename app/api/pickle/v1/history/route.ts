import Decimal from 'decimal.js'
import { snapshotService } from '@/lib/services/snapshot-service'
import { ok, pickleRoute, PickleApiError } from '@/lib/pickle/api'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

/** 기간 → 일수 (ALL 은 전체). */
const PERIOD_DAYS: Record<string, number | null> = { '1M': 31, '3M': 92, '6M': 183, '1Y': 366, ALL: null }
/** 응답 크기(192KB)와 그리기 비용을 위해 점 개수 상한. 넘으면 고르게 솎아낸다(처음·마지막은 유지). */
const MAX_POINTS = 240

const won = (v: number) => new Decimal(v).toDecimalPlaces(0).toNumber()
const kstDate = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Seoul', year: 'numeric', month: '2-digit', day: '2-digit' })

function sample<T>(items: T[], max: number): T[] {
    if (items.length <= max) return items
    const step = (items.length - 1) / (max - 1)
    const out: T[] = []
    let last = -1
    for (let i = 0; i < max; i++) {
        const idx = Math.round(i * step)
        if (idx !== last) out.push(items[idx])
        last = idx
    }
    return out
}

/**
 * 포트폴리오 추이 — 매일 자동 저장되는 스냅샷 합계만 읽는다(시세 조회 없음, 웹앱 차트와 같은 Redis 캐시).
 * date 는 스냅샷 시각의 한국 날짜. totalAsset = 주식 평가액 + 예수금, invested 는 매입 환율로 동결한 원화 원금.
 */
export const GET = pickleRoute(async ({ portfolio }, request) => {
    const period = (new URL(request.url).searchParams.get('period') ?? '3M').toUpperCase()
    if (!(period in PERIOD_DAYS)) {
        throw new PickleApiError('VALIDATION_ERROR', "period 는 1M, 3M, 6M, 1Y, ALL 중 하나여야 합니다.")
    }
    const days = PERIOD_DAYS[period]
    const all = await snapshotService.getChartData(portfolio.userId)
    const since = days === null ? null : Date.now() - days * 86_400_000
    const inRange = since === null ? all : all.filter(p => new Date(p.date).getTime() >= since)

    return ok({
        portfolio: { id: portfolio.userId, name: portfolio.name, isSelf: portfolio.isSelf },
        period,
        points: sample(inRange, MAX_POINTS).map(p => ({
            date: kstDate.format(new Date(p.date)),
            totalAsset: won(p.totalAsset),
            stockValue: won(p.totalValue),
            invested: won(p.totalCost),
            cash: won(p.cashBalance),
            profitRatePct: new Decimal(p.profitRate).toDecimalPlaces(2).toNumber(),
        })),
    })
})
