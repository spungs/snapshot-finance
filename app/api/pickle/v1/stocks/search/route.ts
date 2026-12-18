import { searchStocks } from '@/lib/mcp/portfolio-service'
import { marketGroupOf, ok, pickleRoute } from '@/lib/pickle/api'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

/** 종목 검색: ?q=삼성전자 | NVDA | 005930 → stockCode 후보 (최대 10건). */
export const GET = pickleRoute(async (_ctx, request) => {
    const q = new URL(request.url).searchParams.get('q') ?? ''
    const stocks = await searchStocks(q)
    return ok({
        stocks: stocks.map(s => ({
            stockCode: s.stockCode,
            name: s.nameKo,
            nameEn: s.nameEn,
            market: marketGroupOf(s.market),
            exchange: s.market,
            currency: s.currency,
        })),
    })
})
