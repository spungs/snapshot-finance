import { z } from 'zod'
import { setCash } from '@/lib/mcp/portfolio-service'
import { ok, pickleRoute, readJson } from '@/lib/pickle/api'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

const CashSchema = z.strictObject({
    label: z.string({ error: 'label 이 필요합니다.' }).trim().min(1, { error: 'label 이 필요합니다.' }).max(50, { error: 'label 은 50자 이하여야 합니다.' }),
    amount: z.number({ error: '금액은 숫자여야 합니다.' }).min(0, { error: '금액은 0 이상이어야 합니다.' }),
})

/**
 * 예수금 라벨 하나의 금액(원)을 설정한다. 없는 라벨이면 추가.
 * 앱 규칙과 동일하게 기본 라벨이 아닌 새 라벨은 같은 이름의 증권 계좌도 함께 만든다.
 */
export const PUT = pickleRoute(async ({ portfolio }, request) => {
    const body = await readJson(request, CashSchema)
    const r = await setCash(portfolio.userId, body.label, body.amount)
    return ok({ portfolioId: portfolio.userId, ...r })
})
