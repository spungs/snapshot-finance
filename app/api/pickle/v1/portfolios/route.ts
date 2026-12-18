import { listPortfolios, ok, pickleRoute } from '@/lib/pickle/api'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

/** 다룰 수 있는 포트폴리오 목록 (나 + 위임받은 포트폴리오). id 를 다른 요청의 ?portfolio= 로 넘긴다. */
export const GET = pickleRoute(async ({ actorId }) => {
    const portfolios = await listPortfolios(actorId)
    return ok({ portfolios: portfolios.map(p => ({ id: p.userId, name: p.name, isSelf: p.isSelf })) })
})
