import { z } from 'zod'
import { recordBuy, recordSell } from '@/lib/mcp/portfolio-service'
import { ok, pickleRoute, readJson, PickleApiError } from '@/lib/pickle/api'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

const TradeSchema = z.strictObject({
    type: z.enum(['BUY', 'SELL'], { error: "type 은 'BUY' 또는 'SELL' 이어야 합니다." }),
    stockCode: z.string({ error: 'stockCode 가 필요합니다.' }).trim().min(1, { error: 'stockCode 가 필요합니다.' }).max(20),
    quantity: z.number({ error: '수량은 숫자여야 합니다.' }).int({ error: '수량은 1 이상의 정수여야 합니다 (소수점 수량은 지원하지 않습니다).' }).positive({ error: '수량은 1 이상의 정수여야 합니다.' }),
    /** 1주당 체결가. BUY 필수, SELL 은 실현손익 계산용(선택) */
    price: z.number({ error: '가격은 숫자여야 합니다.' }).positive({ error: '가격은 0보다 커야 합니다.' }).optional(),
    accountName: z.string().trim().min(1, { error: '계좌 이름이 비어 있습니다.' }).max(50).optional(),
    /** USD 종목 BUY 시 적용 환율. 생략 시 현재 환율 */
    exchangeRate: z.number({ error: '환율은 숫자여야 합니다.' }).positive({ error: '환율은 0보다 커야 합니다.' }).optional(),
})

/**
 * 매수·매도 기록. 거래 원장은 없고 보유(holding) 행을 바로 갱신한다.
 * - BUY: 같은 계좌에 없으면 새 보유 행, 있으면 수량 증가 + 평단가(USD 면 매입환율도) 가중평균
 * - SELL: 평단가 유지·수량 차감, 0주면 보유 행 삭제. 보유보다 많으면 409 INSUFFICIENT_QUANTITY
 * 예수금은 바뀌지 않는다 (PUT /cash 로 별도 갱신).
 */
export const POST = pickleRoute(async ({ portfolio }, request) => {
    const body = await readJson(request, TradeSchema)

    if (body.type === 'BUY') {
        if (body.price === undefined) throw new PickleApiError('VALIDATION_ERROR', 'price: 매수에는 1주당 체결가가 필요합니다.')
        const r = await recordBuy(portfolio.userId, {
            stockCode: body.stockCode,
            quantity: body.quantity,
            price: body.price,
            accountName: body.accountName,
            exchangeRate: body.exchangeRate,
        })
        return ok({
            type: 'BUY',
            portfolioId: portfolio.userId,
            holdingId: r.after.holdingId,
            account: r.account,
            stock: r.stock,
            currency: r.currency,
            quantity: body.quantity,
            price: body.price,
            exchangeRate: r.bought.exchangeRate ?? null,
            created: r.before === null,
            before: r.before,
            holding: {
                holdingId: r.after.holdingId,
                quantity: r.after.quantity,
                averagePrice: r.after.averagePrice,
                purchaseRate: r.after.purchaseRate ?? null,
            },
        })
    }

    if (body.exchangeRate !== undefined) {
        throw new PickleApiError('VALIDATION_ERROR', 'exchangeRate: 매도에는 환율을 지정하지 않습니다.')
    }
    const r = await recordSell(portfolio.userId, {
        stockCode: body.stockCode,
        quantity: body.quantity,
        price: body.price,
        accountName: body.accountName,
    })
    const closed = typeof r.after === 'string'
    return ok({
        type: 'SELL',
        portfolioId: portfolio.userId,
        holdingId: r.holdingId,
        account: r.account,
        stock: r.stock,
        currency: r.currency,
        quantity: body.quantity,
        price: body.price ?? null,
        closed,
        before: r.before,
        holding: typeof r.after === 'string'
            ? null
            : { holdingId: r.holdingId, quantity: r.after.quantity, averagePrice: r.after.averagePrice },
        realizedProfit: r.realizedProfit ?? null,
    })
})
