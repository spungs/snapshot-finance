import { test } from 'node:test'
import assert from 'node:assert/strict'
import Decimal from 'decimal.js'
import { planSnapshotRepair, resolveClose, type DailyClose, type RepairSnapshotInput } from './snapshot-close-repair'

// 실행: npx tsx --test lib/services/snapshot-close-repair.test.ts
const D = (n: number | string) => new Decimal(n)

function snapshot(date: string, holdings: Array<{ code: string; qty: number; price: number; avg: number; currency?: string }>, fx = 1326.81): RepairSnapshotInput {
    const hs = holdings.map((h, i) => ({
        id: `h${i}`,
        stockCode: h.code,
        quantity: h.qty,
        currency: h.currency ?? 'USD',
        currentPrice: D(h.price),
        currentValue: D(h.price).times(h.qty),
        totalCost: D(h.avg).times(h.qty),
    }))
    return {
        snapshotDate: new Date(date + 'T21:35:00.000Z'),
        exchangeRate: D(fx),
        totalValue: hs.reduce((s, h) => s.plus(h.currency === 'USD' ? h.currentValue.times(fx) : h.currentValue), D(0)),
        totalCost: D(3_000_000),
        holdings: hs,
    }
}

const closes = (entries: Record<string, Array<[string, number]>>) =>
    new Map(Object.entries(entries).map(([code, rows]) => [code, rows.map(([date, close]) => ({ date, close })) as DailyClose[]]))

test('10/28 MSFT 시간외 가격(550.08)을 확정 종가(531.01)로 고치고 평가금을 환율로 조정', () => {
    const snap = snapshot('2026-10-28', [{ code: 'MSFT', qty: 1, price: 550.08, avg: 400.65 }])
    const plan = planSnapshotRepair(snap, closes({ MSFT: [['2026-10-27', 531.33], ['2026-10-28', 531.01]] }), new Set(['2026-10-27', '2026-10-28']))
    assert.equal(plan.changes.length, 1)
    assert.equal(plan.changes[0].newPrice, 531.01)
    assert.equal(plan.changes[0].profit.toFixed(2), '130.36')
    // 평가금 = 기존 − (550.08 − 531.01) × 1326.81
    assert.equal(plan.totals!.totalValue.toFixed(2), snap.totalValue.minus(D(19.07).times(1326.81)).toFixed(2))
    assert.equal(plan.totals!.totalProfit.toFixed(2), plan.totals!.totalValue.minus(3_000_000).toFixed(2))
})

test('차이가 1센트 미만이면 고치지 않음(합계도 건드리지 않음)', () => {
    const snap = snapshot('2026-10-28', [{ code: 'MSFT', qty: 1, price: 531.01, avg: 400 }])
    const plan = planSnapshotRepair(snap, closes({ MSFT: [['2026-10-28', 531.014]] }), new Set(['2026-10-28']))
    assert.equal(plan.changes.length, 0)
    assert.equal(plan.totals, null)
})

test('거래일인데 그 종목 행만 없으면 전날 값으로 덮지 않고 skip (하루 밀림 방지)', () => {
    const tradingDays = new Set(['2026-06-12', '2026-06-15'])
    assert.equal(resolveClose([{ date: '2026-06-12', close: 390.74 }], '2026-06-15', tradingDays), null)
    const snap = snapshot('2026-06-15', [{ code: 'MSFT', qty: 1, price: 390.74, avg: 400 }])
    const plan = planSnapshotRepair(snap, closes({ MSFT: [['2026-06-12', 390.74]] }), tradingDays)
    assert.deepEqual(plan.skipped, [{ stockCode: 'MSFT', reason: 'no close' }])
})

test('휴장일(어느 종목도 행이 없는 날)은 직전 거래일 종가', () => {
    const tradingDays = new Set(['2026-11-25', '2026-11-27'])
    assert.equal(resolveClose([{ date: '2026-11-25', close: 489.93 }, { date: '2026-11-27', close: 492.85 }], '2026-11-26', tradingDays), 489.93)
    // 월요일 휴장(Labor Day) → 직전 금요일
    assert.equal(resolveClose([{ date: '2026-09-04', close: 100 }], '2026-09-07', new Set(['2026-09-04'])), 100)
})

test('40% 넘게 차이 나면(분할 등) 고치지 않고, 실적일 시간외 급변(23%)은 고침', () => {
    const snap = snapshot('2026-10-28', [{ code: 'XYZ', qty: 10, price: 100, avg: 90 }])
    const plan = planSnapshotRepair(snap, closes({ XYZ: [['2026-10-28', 10]] }), new Set(['2026-10-28']))
    assert.equal(plan.changes.length, 0)
    assert.match(plan.skipped[0].reason, /^deviation/)

    // 2026-11-04 ZBH: 시간외 89.65 저장 vs 종가 110.15 (+23%) — 정정 대상
    const zbh = snapshot('2026-11-04', [{ code: 'ZBH', qty: 1, price: 89.65, avg: 100 }])
    const fixed = planSnapshotRepair(zbh, closes({ ZBH: [['2026-11-04', 110.15]] }), new Set(['2026-11-04']))
    assert.equal(fixed.changes[0]?.newPrice, 110.15)
})

test('정정 대상이 아닌 종목(국내 등, closes 에 없음)은 그대로', () => {
    const snap = snapshot('2026-10-28', [
        { code: '005930', qty: 10, price: 70000, avg: 60000, currency: 'KRW' },
        { code: 'TSLA', qty: 4, price: 401.15, avg: 335.68 },
    ])
    const plan = planSnapshotRepair(snap, closes({ TSLA: [['2026-10-28', 404.22]] }), new Set(['2026-10-28']))
    assert.deepEqual(plan.changes.map((c) => c.stockCode), ['TSLA'])
    assert.equal(plan.totals!.totalValue.toFixed(2), snap.totalValue.plus(D(3.07).times(4).times(1326.81)).toFixed(2))
})
