import { z } from 'zod'
import { deleteHolding, setHolding } from '@/lib/mcp/portfolio-service'
import { ok, pickleRoute, readJson } from '@/lib/pickle/api'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

const PatchSchema = z.strictObject({
    quantity: z.number({ error: '수량은 숫자여야 합니다.' }).int({ error: '수량은 1 이상의 정수여야 합니다 (소수점 수량은 지원하지 않습니다).' }).positive({ error: '수량은 1 이상의 정수여야 합니다.' }).optional(),
    averagePrice: z.number({ error: '가격은 숫자여야 합니다.' }).positive({ error: '가격은 0보다 커야 합니다.' }).optional(),
    /** USD 종목 매입 환율 */
    purchaseRate: z.number({ error: '환율은 숫자여야 합니다.' }).positive({ error: '환율은 0보다 커야 합니다.' }).optional(),
})

type Params = { id: string }

/** 보유 정정: 지정한 값으로 수량·평단가·매입환율을 덮어쓴다 (증권사 값과 맞추기). */
export const PATCH = pickleRoute<Params>(async ({ portfolio }, request, { id }) => {
    const body = await readJson(request, PatchSchema)
    const r = await setHolding(portfolio.userId, { holdingId: id, ...body })
    return ok({ portfolioId: portfolio.userId, holdingId: id, ...r })
})

/** 보유 행 삭제 (잘못 넣은 종목 정리용 — 실제 매도는 POST /trades SELL). */
export const DELETE = pickleRoute<Params>(async ({ portfolio }, _request, { id }) => {
    const r = await deleteHolding(portfolio.userId, id)
    return ok({ portfolioId: portfolio.userId, holdingId: id, ...r })
})
