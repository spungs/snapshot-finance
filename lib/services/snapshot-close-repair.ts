import Decimal from 'decimal.js'

/**
 * 자동 스냅샷의 미국 종목 가격을 **확정 종가**로 정정하는 계산 (DB·네트워크 없음).
 *
 * 왜 필요한가: daily-snapshot 은 21:35 UTC 에 KIS 일봉의 당일 행을 읽는데, 그 시각은 미국
 * 시간외 거래 중이라 당일 행의 종가 칸이 아직 실시간 체결가다. 평소엔 몇 센트, 실적 발표일엔
 * 수 % 어긋난다(2026-10-28 MSFT 550.08 저장 vs 공식 종가 531.01). 시간외가 끝난 뒤 확정된
 * 일봉으로 다시 맞춘다. 스냅샷은 사후 정정을 허용하는 설계다(CLAUDE.md 핵심 설계 원칙 1).
 */

export interface DailyClose {
    date: string // YYYY-MM-DD (미국 거래일)
    close: number
}

export interface RepairHoldingInput {
    id: string
    stockCode: string
    quantity: number
    currency: string
    currentPrice: Decimal
    currentValue: Decimal
    totalCost: Decimal
}

export interface RepairSnapshotInput {
    snapshotDate: Date
    exchangeRate: Decimal
    totalValue: Decimal
    totalCost: Decimal
    holdings: RepairHoldingInput[]
}

export interface HoldingChange {
    holdingId: string
    stockCode: string
    oldPrice: number
    newPrice: number
    currentPrice: Decimal
    currentValue: Decimal
    profit: Decimal
    profitRate: Decimal
}

export interface RepairPlan {
    tradingDate: string
    changes: HoldingChange[]
    skipped: Array<{ stockCode: string; reason: string }>
    /** changes 가 없으면 null — 부모 합계를 건드리지 않는다. */
    totals: { totalValue: Decimal; totalProfit: Decimal; profitRate: Decimal } | null
}

/** 이 비율 넘게 차이 나면 기준 불일치(분할 등, 최소 2배)로 보고 고치지 않는다. 실적일 시간외 급변(±20%대)은 고칠 수 있게 40%. */
export const MAX_DEVIATION = 0.4
/** 휴장일에 거슬러 올라가 찾을 최대 일수 (월요일 휴장 → 직전 금요일 = 3일). */
const HOLIDAY_LOOKBACK_DAYS = 4

export const utcDateKey = (d: Date) => d.toISOString().slice(0, 10)

function addDays(date: string, days: number): string {
    const d = new Date(date + 'T00:00:00.000Z')
    d.setUTCDate(d.getUTCDate() + days)
    return utcDateKey(d)
}

const etParts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23',
})

/**
 * 스냅샷 시각 직전에 끝난 미국 거래일(정규장 16:00 ET 마감 기준, 서머타임은 시간대 변환이 처리).
 * 크론(21:30~21:35 UTC)은 그날 장 마감 뒤라 UTC 날짜와 같다. 장 마감 전에 찍힌 스냅샷에 UTC
 * 날짜의 종가를 넣으면 아직 없던 가격이 들어간다 — 2026-06-04 03:02 UTC 재실행 스냅샷이 실제로
 * 6/4 종가로 채워져 있었다(정답은 6/3 종가). 주말·휴장일이면 resolveClose 가 직전 거래일로 간다.
 */
export function marketDateFor(snapshotDate: Date): string {
    const p = Object.fromEntries(etParts.formatToParts(snapshotDate).map((x) => [x.type, x.value]))
    const etDate = `${p.year}-${p.month}-${p.day}`
    return Number(p.hour) >= 16 ? etDate : addDays(etDate, -1)
}

/**
 * 그날 쓸 확정 종가.
 * - 거래일(tradingDays 에 있음): 그날 행만 인정. 없으면 null — 전날 값으로 덮으면 하루 밀린
 *   가격이 박힌다(실제로 2026-06-15~17 스냅샷이 그렇게 저장돼 있었다).
 * - 휴장일: 직전 거래일 종가 (자동 스냅샷이 휴장일에 저장하는 값과 같은 규칙).
 */
export function resolveClose(
    rows: DailyClose[],
    date: string,
    tradingDays: Set<string>,
): number | null {
    const byDate = new Map(rows.map((r) => [r.date, r.close]))
    if (tradingDays.has(date)) return byDate.get(date) ?? null
    for (let i = 1; i <= HOLIDAY_LOOKBACK_DAYS; i++) {
        const prev = addDays(date, -i)
        if (tradingDays.has(prev)) return byDate.get(prev) ?? null
    }
    return null
}

export function planSnapshotRepair(
    snapshot: RepairSnapshotInput,
    closesByCode: Map<string, DailyClose[]>,
    tradingDays: Set<string>,
): RepairPlan {
    const tradingDate = marketDateFor(snapshot.snapshotDate)
    const changes: HoldingChange[] = []
    const skipped: RepairPlan['skipped'] = []
    let valueDeltaKrw = new Decimal(0)

    for (const h of snapshot.holdings) {
        const rows = closesByCode.get(h.stockCode)
        if (!rows) continue // 정정 대상 시장(미국)이 아님
        const close = resolveClose(rows, tradingDate, tradingDays)
        if (close === null || !(close > 0)) {
            skipped.push({ stockCode: h.stockCode, reason: 'no close' })
            continue
        }
        const newPrice = new Decimal(close).toDecimalPlaces(2)
        const oldPrice = h.currentPrice
        if (newPrice.minus(oldPrice).abs().lt(0.01)) continue
        if (oldPrice.gt(0) && newPrice.div(oldPrice).minus(1).abs().gt(MAX_DEVIATION)) {
            skipped.push({ stockCode: h.stockCode, reason: `deviation ${oldPrice}→${newPrice}` })
            continue
        }

        const currentValue = newPrice.times(h.quantity)
        const profit = currentValue.minus(h.totalCost)
        const profitRate = h.totalCost.isZero() ? new Decimal(0) : profit.div(h.totalCost).times(100)
        const fx = h.currency === 'USD' ? snapshot.exchangeRate : new Decimal(1)
        valueDeltaKrw = valueDeltaKrw.plus(currentValue.minus(h.currentValue).times(fx))
        changes.push({
            holdingId: h.id,
            stockCode: h.stockCode,
            oldPrice: oldPrice.toNumber(),
            newPrice: newPrice.toNumber(),
            currentPrice: newPrice,
            currentValue,
            profit,
            profitRate,
        })
    }

    if (changes.length === 0) return { tradingDate, changes, skipped, totals: null }

    // 원가(totalCost)는 매입환율로 동결된 값이라 그대로 두고, 평가금만 바뀐 만큼 조정한다.
    const totalValue = snapshot.totalValue.plus(valueDeltaKrw)
    const totalProfit = totalValue.minus(snapshot.totalCost)
    const profitRate = snapshot.totalCost.isZero()
        ? new Decimal(0)
        : totalProfit.div(snapshot.totalCost).times(100)
    return { tradingDate, changes, skipped, totals: { totalValue, totalProfit, profitRate } }
}
