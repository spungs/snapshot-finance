import Decimal from 'decimal.js'
import { getPortfolio } from '@/lib/mcp/portfolio-service'
import { marketGroupOf, ok, pickleRoute } from '@/lib/pickle/api'
import type { CashAccount } from '@/types/cash'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

/** 원화 합계는 원 단위로 반올림 (USD 환산 합계에 생기는 소수점 제거). */
const won = (v: number) => new Decimal(v).toDecimalPlaces(0).toNumber()

/** 포트폴리오 요약(원화 기준) + 계좌 + 예수금 + 보유 종목. */
export const GET = pickleRoute(async ({ portfolio }) => {
    const p = await getPortfolio(portfolio.userId)
    return ok({
        portfolio: { id: portfolio.userId, name: portfolio.name, isSelf: portfolio.isSelf },
        baseCurrency: 'KRW',
        summary: {
            totalInvested: won(p.summary.totalCostKRW),
            totalStockValue: won(p.summary.totalStockValueKRW),
            totalProfit: won(p.summary.totalProfitKRW),
            profitRatePct: p.summary.totalProfitRatePct,
            cashBalance: won(p.summary.cashBalanceKRW),
            totalAsset: won(p.summary.totalValueKRW),
            usdKrw: new Decimal(p.summary.usdKrw).toDecimalPlaces(2).toNumber(),
        },
        accounts: p.accounts,
        // 표시 순서대로. 순서 변경(PUT /accounts/order)에 id 를 쓴다
        accountList: p.accountList,
        // JSON 컬럼 — holding-service 가 배열이 아니면 null 로 정규화해 둔다
        cashAccounts: ((p.summary.cashAccounts ?? []) as unknown as CashAccount[]).map(c => ({ label: c.label, amount: Number(c.amount) })),
        holdings: p.holdings.map(h => ({
            holdingId: h.holdingId,
            account: h.account,
            stockCode: h.stockCode,
            name: h.name,
            market: marketGroupOf(h.market),
            exchange: h.market,
            currency: h.currency,
            quantity: h.quantity,
            averagePrice: h.averagePrice,
            currentPrice: h.currentPrice,
            currentValue: h.currentValue,
            profit: h.profit,
            profitRatePct: h.profitRatePct,
            purchaseRate: h.purchaseRate ?? null,
        })),
    })
})
