import { z } from 'zod'
import { reorderAccounts } from '@/lib/mcp/portfolio-service'
import { ok, pickleRoute, readJson } from '@/lib/pickle/api'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

const OrderSchema = z.strictObject({
    accountIds: z
        .array(z.string().trim().min(1).max(64), { error: 'accountIds 는 계좌 id 배열이어야 합니다.' })
        .min(1, { error: 'accountIds 가 비어 있습니다.' })
        .max(100, { error: '계좌는 100개까지만 정렬할 수 있습니다.' }),
})

/** 계좌 표시 순서 변경. 계좌 전체 id 를 원하는 순서로 보낸다 (웹앱 계좌 순서와 공유). */
export const PUT = pickleRoute(async ({ portfolio }, request) => {
    const body = await readJson(request, OrderSchema)
    const r = await reorderAccounts(portfolio.userId, body.accountIds)
    return ok({ portfolioId: portfolio.userId, ...r })
})
