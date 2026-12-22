import { NextRequest, NextResponse } from 'next/server'
import { prisma } from '@/lib/prisma'
import { isAuthorizedCron } from '@/lib/cron-auth'
import { kisClient } from '@/lib/api/kis-client'
import { snapshotService } from '@/lib/services/snapshot-service'
import { planSnapshotRepair, utcDateKey, type DailyClose } from '@/lib/services/snapshot-close-repair'

// 자동 스냅샷의 미국 종목 가격을 확정 종가로 정정한다 (계산 근거는 snapshot-close-repair.ts).
// Schedule: 12:00 UTC 화~토 — Supabase pg_cron `repair-snapshot-closes` (?execute=1, 최근 7일).
// 미국 시간외는 00:00~01:00 UTC 에 끝나므로 그 뒤라면 전날 일봉이 확정돼 있다.
// 과거 구간 수리: ?from=YYYY-MM-DD&to=YYYY-MM-DD (기본은 시험 실행, execute=1 일 때만 기록)
export const maxDuration = 300

const KIS_DELAY_MS = 250 // 종목 간 간격 (초당 한도 EGW00201 회피)
const MAX_RANGE_DAYS = 200
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

// stocks.market → KIS 해외 일별시세 거래소. LSE 등은 KIS 미지원이라 정정 대상에서 뺀다.
function usRangeMarket(market: string | null): 'NASD' | 'NYSE' | 'AMEX' | null {
    const m = (market ?? '').toUpperCase()
    if (m === 'NASD' || m === 'NAS') return 'NASD'
    if (m === 'NYSE' || m === 'NYS') return 'NYSE'
    if (m === 'AMEX' || m === 'AMS') return 'AMEX'
    return null
}

function shiftDays(date: string, days: number): string {
    const d = new Date(date + 'T00:00:00.000Z')
    d.setUTCDate(d.getUTCDate() + days)
    return utcDateKey(d)
}

export async function GET(request: NextRequest) {
    if (!isAuthorizedCron(request.headers.get('authorization'))) {
        return NextResponse.json({ success: false, error: 'Unauthorized' }, { status: 401 })
    }

    const params = request.nextUrl.searchParams
    const execute = params.get('execute') === '1'
    const yesterday = shiftDays(utcDateKey(new Date()), -1)
    const to = params.get('to') ?? yesterday
    const from = params.get('from') ?? shiftDays(to, -6)
    if (!DATE_RE.test(from) || !DATE_RE.test(to) || from > to) {
        return NextResponse.json({ success: false, error: 'from/to 는 YYYY-MM-DD, from ≤ to' }, { status: 400 })
    }
    const rangeDays = (Date.parse(to) - Date.parse(from)) / 86_400_000
    if (rangeDays > MAX_RANGE_DAYS) {
        return NextResponse.json({ success: false, error: `기간은 최대 ${MAX_RANGE_DAYS}일` }, { status: 400 })
    }

    try {
        // 1. 대상: 자동 스냅샷만 (수동 스냅샷은 사용자가 고른 시각·가격이라 건드리지 않는다)
        const snapshots = await prisma.portfolioSnapshot.findMany({
            where: {
                snapshotDate: { gte: new Date(from + 'T00:00:00.000Z'), lte: new Date(to + 'T23:59:59.999Z') },
                OR: [{ note: { startsWith: '자동' } }, { note: { endsWith: '자동(백필)' } }],
                user: { deletedAt: null },
            },
            include: { holdings: { include: { stock: { select: { market: true } } } } },
            orderBy: { snapshotDate: 'asc' },
        })

        // 2. 미국 종목별 확정 일봉 (종목당 1회 조회, 휴장일 대비 7일 앞부터)
        const usCodes = new Map<string, 'NASD' | 'NYSE' | 'AMEX'>()
        for (const s of snapshots) for (const h of s.holdings) {
            const m = usRangeMarket(h.stock.market)
            if (m) usCodes.set(h.stockCode, m)
        }
        const closesByCode = new Map<string, DailyClose[]>()
        const fetchFailed: string[] = []
        for (const [code, market] of usCodes) {
            try {
                const rows: Array<{ date: string; close: number }> = await kisClient.getDailyPriceRange(code, market, shiftDays(from, -7), to, { adjusted: false })
                const valid = (rows ?? []).filter((r) => Number(r.close) > 0).map((r) => ({ date: r.date, close: Number(r.close) }))
                if (valid.length > 0) closesByCode.set(code, valid)
                else fetchFailed.push(code)
            } catch {
                fetchFailed.push(code)
            }
            await sleep(KIS_DELAY_MS)
        }
        // 거래일 = 어느 종목이든 일봉이 있는 날. 여기 없는 평일은 휴장일로 본다.
        const tradingDays = new Set<string>()
        for (const rows of closesByCode.values()) for (const r of rows) tradingDays.add(r.date)

        // 3. 스냅샷별 정정 (스냅샷 + 종목 행을 한 트랜잭션으로)
        const changes: Array<Record<string, string | number>> = []
        const skipped: Array<Record<string, string>> = []
        const touchedUsers = new Set<string>()
        let snapshotsChanged = 0
        for (const s of snapshots) {
            const plan = planSnapshotRepair(
                {
                    snapshotDate: s.snapshotDate,
                    exchangeRate: s.exchangeRate,
                    totalValue: s.totalValue,
                    totalCost: s.totalCost,
                    holdings: s.holdings.map((h) => ({
                        id: h.id,
                        stockCode: h.stockCode,
                        quantity: h.quantity,
                        currency: h.currency,
                        currentPrice: h.currentPrice,
                        currentValue: h.currentValue,
                        totalCost: h.totalCost,
                    })),
                },
                closesByCode,
                tradingDays,
            )
            for (const k of plan.skipped) skipped.push({ date: plan.tradingDate, userId: s.userId, ...k })
            if (!plan.totals) continue

            snapshotsChanged++
            touchedUsers.add(s.userId)
            for (const c of plan.changes) {
                changes.push({
                    snapshotId: s.id, userId: s.userId, date: plan.tradingDate,
                    stockCode: c.stockCode, oldPrice: c.oldPrice, newPrice: c.newPrice,
                })
            }
            changes.push({
                snapshotId: s.id, userId: s.userId, date: plan.tradingDate, stockCode: '(합계)',
                oldTotalValue: s.totalValue.toNumber(), newTotalValue: plan.totals.totalValue.toDecimalPlaces(2).toNumber(),
                oldProfitRate: s.profitRate.toNumber(), newProfitRate: plan.totals.profitRate.toDecimalPlaces(4).toNumber(),
            })

            if (!execute) continue
            await prisma.$transaction([
                ...plan.changes.map((c) =>
                    prisma.snapshotHolding.update({
                        where: { id: c.holdingId },
                        data: { currentPrice: c.currentPrice, currentValue: c.currentValue, profit: c.profit, profitRate: c.profitRate },
                    }),
                ),
                prisma.portfolioSnapshot.update({
                    where: { id: s.id },
                    data: { totalValue: plan.totals.totalValue, totalProfit: plan.totals.totalProfit, profitRate: plan.totals.profitRate },
                }),
            ])
        }

        if (execute) for (const userId of touchedUsers) await snapshotService.invalidateChart(userId)

        const summary = {
            mode: execute ? 'execute' : 'dry-run',
            from, to,
            snapshots: snapshots.length,
            snapshotsChanged,
            holdingsChanged: changes.filter((c) => c.stockCode !== '(합계)').length,
            usStocks: usCodes.size,
            fetchFailed,
            skipped: skipped.length,
        }
        if (execute) {
            await prisma.cronLog.create({
                data: {
                    jobName: 'RepairSnapshotCloses',
                    status: fetchFailed.length > 0 ? 'PARTIAL' : 'SUCCESS',
                    message: `Repaired ${summary.holdingsChanged} holdings in ${snapshotsChanged}/${snapshots.length} snapshots (${from}~${to})`,
                    details: { ...summary, skippedDetail: skipped.slice(0, 100) },
                },
            })
        }
        return NextResponse.json({ success: true, summary, changes, skipped })
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        if (execute) {
            await prisma.cronLog.create({
                data: { jobName: 'RepairSnapshotCloses', status: 'FAILED', message, details: { from, to } },
            }).catch(() => {})
        }
        return NextResponse.json({ success: false, error: message }, { status: 500 })
    }
}
