import { createHash, timingSafeEqual } from 'crypto'
import { z } from 'zod'
import { prisma } from '@/lib/prisma'
import { McpToolError, type McpErrorCode } from '@/lib/mcp/portfolio-service'

/**
 * 피클(Pickle) 미니앱용 REST API 공통부 — 인증·대상 포트폴리오 결정·응답 포맷.
 *
 * - 개인 전용: PICKLE_API_TOKEN 이 맞으면 PICKLE_OWNER_EMAIL 계정(나)으로 동작한다.
 * - 대상 포트폴리오는 `?portfolio=<userId>` 로 고른다. 생략하면 나, 남의 것이면 PortfolioAccess grant 를 매 요청 재검증.
 * - 응답은 항상 JSON: 성공 `{ ok: true, data }`, 실패 `{ ok: false, error: { code, message } }`.
 * - 환경변수가 없으면 엔드포인트 자체가 404 — 기능 비활성 상태가 기본값.
 */

const MIN_TOKEN_LENGTH = 32
/** 피클 미니앱 제약: 요청/응답 본문 192KB 이하. */
export const MAX_BODY_BYTES = 192 * 1024

type ErrorCode = McpErrorCode | 'UNAUTHORIZED' | 'NOT_FOUND' | 'PORTFOLIO_FORBIDDEN' | 'INVALID_JSON' | 'PAYLOAD_TOO_LARGE' | 'INTERNAL_ERROR'

const STATUS: Record<ErrorCode, number> = {
    VALIDATION_ERROR: 400,
    INVALID_JSON: 400,
    ACCOUNT_REQUIRED: 400,
    ACCOUNT_AMBIGUOUS: 400,
    UNAUTHORIZED: 401,
    PORTFOLIO_FORBIDDEN: 403,
    NOT_FOUND: 404,
    STOCK_NOT_FOUND: 404,
    HOLDING_NOT_FOUND: 404,
    ACCOUNT_NOT_FOUND: 404,
    NO_ACCOUNT: 409,
    INSUFFICIENT_QUANTITY: 409,
    PAYLOAD_TOO_LARGE: 413,
    INTERNAL_ERROR: 500,
    PORTFOLIO_UNAVAILABLE: 503,
}

export class PickleApiError extends Error {
    constructor(readonly code: ErrorCode, message: string) {
        super(message)
    }
}

export function ok(data: unknown, status = 200) {
    return Response.json({ ok: true, data }, { status, headers: { 'Cache-Control': 'no-store' } })
}

export function fail(code: ErrorCode, message: string) {
    return Response.json(
        { ok: false, error: { code, message } },
        { status: STATUS[code], headers: { 'Cache-Control': 'no-store' } },
    )
}

function sha256(s: string) {
    return createHash('sha256').update(s).digest()
}

/** 길이 노출 없이 상수 시간 비교 (양쪽을 해시해 길이를 맞춘다). */
function tokenMatches(provided: string | null | undefined, expected: string) {
    if (!provided) return false
    return timingSafeEqual(sha256(provided), sha256(expected))
}

export interface PortfolioTarget {
    /** 데이터를 읽고 쓸 대상 userId */
    userId: string
    name: string
    isSelf: boolean
}

export interface PickleContext {
    /** 토큰 주인(나) */
    actorId: string
    portfolio: PortfolioTarget
}

function displayName(u: { name: string | null; email: string }) {
    return u.name ?? u.email
}

/** 내가 다룰 수 있는 포트폴리오 목록 — 나 자신 + 위임받은 owner 들. */
export async function listPortfolios(actorId: string): Promise<PortfolioTarget[]> {
    const [me, grants] = await Promise.all([
        prisma.user.findUnique({ where: { id: actorId }, select: { name: true, email: true } }),
        prisma.portfolioAccess.findMany({
            where: { granteeId: actorId, owner: { deletedAt: null } },
            select: { ownerId: true, owner: { select: { name: true, email: true } } },
            orderBy: { createdAt: 'asc' },
        }),
    ])
    return [
        { userId: actorId, name: me ? displayName(me) : '나', isSelf: true },
        ...grants.map(g => ({ userId: g.ownerId, name: displayName(g.owner), isSelf: false })),
    ]
}

async function resolveActor(request: Request): Promise<string> {
    const expected = process.env.PICKLE_API_TOKEN
    const ownerEmail = process.env.PICKLE_OWNER_EMAIL?.trim()
    if (!expected || expected.length < MIN_TOKEN_LENGTH || !ownerEmail) {
        throw new PickleApiError('NOT_FOUND', 'Not Found')
    }

    const bearer = request.headers.get('authorization')?.match(/^Bearer\s+(.+)$/i)?.[1]?.trim()
    const apiKey = request.headers.get('x-api-key')?.trim()
    if (!tokenMatches(bearer, expected) && !tokenMatches(apiKey, expected)) {
        throw new PickleApiError('UNAUTHORIZED', 'API 토큰이 없거나 올바르지 않습니다.')
    }

    const user = await prisma.user.findUnique({ where: { email: ownerEmail }, select: { id: true, deletedAt: true } })
    if (!user || user.deletedAt) {
        console.error('[pickle] PICKLE_OWNER_EMAIL 이 가리키는 사용자가 없습니다.')
        throw new PickleApiError('UNAUTHORIZED', 'API 토큰에 연결된 계정을 찾을 수 없습니다.')
    }
    return user.id
}

async function resolvePortfolio(actorId: string, requested: string | null): Promise<PortfolioTarget> {
    const id = requested?.trim()
    if (!id || id === actorId || id === 'me') {
        const me = await prisma.user.findUnique({ where: { id: actorId }, select: { name: true, email: true } })
        return { userId: actorId, name: me ? displayName(me) : '나', isSelf: true }
    }
    const grant = await prisma.portfolioAccess.findUnique({
        where: { ownerId_granteeId: { ownerId: id, granteeId: actorId } },
        select: { owner: { select: { name: true, email: true, deletedAt: true } } },
    })
    if (!grant || grant.owner.deletedAt) {
        throw new PickleApiError('PORTFOLIO_FORBIDDEN', '관리 권한이 없는 포트폴리오입니다. GET /portfolios 로 가능한 목록을 확인하세요.')
    }
    return { userId: id, name: displayName(grant.owner), isSelf: false }
}

/** JSON 본문을 읽어 schema 로 검증. 192KB 초과·깨진 JSON·스키마 불일치는 각각의 코드로 거절. */
export async function readJson<T extends z.ZodType>(request: Request, schema: T): Promise<z.infer<T>> {
    const declared = Number(request.headers.get('content-length') ?? '0')
    if (declared > MAX_BODY_BYTES) throw new PickleApiError('PAYLOAD_TOO_LARGE', '요청 본문은 192KB 이하여야 합니다.')
    const text = await request.text()
    if (Buffer.byteLength(text) > MAX_BODY_BYTES) throw new PickleApiError('PAYLOAD_TOO_LARGE', '요청 본문은 192KB 이하여야 합니다.')

    let raw: unknown
    try {
        raw = text ? JSON.parse(text) : {}
    } catch {
        throw new PickleApiError('INVALID_JSON', '요청 본문이 올바른 JSON 이 아닙니다.')
    }
    const parsed = schema.safeParse(raw)
    if (!parsed.success) {
        const issue = parsed.error.issues[0]
        if (issue?.code === 'unrecognized_keys') {
            throw new PickleApiError('VALIDATION_ERROR', `지원하지 않는 필드입니다: ${issue.keys.join(', ')}`)
        }
        const field = issue?.path.join('.') || '(본문)'
        throw new PickleApiError('VALIDATION_ERROR', `${field}: ${issue?.message ?? '입력값이 올바르지 않습니다.'}`)
    }
    return parsed.data
}

type Handler<P> = (ctx: PickleContext, request: Request, params: P) => Promise<Response>

/**
 * 라우트 핸들러 래퍼: 토큰 인증 → 대상 포트폴리오 결정 → 핸들러 실행 → 오류를 공통 포맷으로 변환.
 */
export function pickleRoute<P = Record<string, never>>(handler: Handler<P>) {
    return async (request: Request, routeCtx: { params: Promise<P> }) => {
        try {
            const actorId = await resolveActor(request)
            const portfolio = await resolvePortfolio(actorId, new URL(request.url).searchParams.get('portfolio'))
            const params = routeCtx?.params ? await routeCtx.params : ({} as P)
            return await handler({ actorId, portfolio }, request, params)
        } catch (error) {
            if (error instanceof PickleApiError) return fail(error.code, error.message)
            if (error instanceof McpToolError) return fail(error.code, error.message)
            console.error('[pickle] request failed:', error)
            return fail('INTERNAL_ERROR', '서버 오류로 처리하지 못했습니다. 잠시 후 다시 시도해주세요.')
        }
    }
}

/** 거래소 코드 → 시장 구분 (KR/US/UK). 원래 거래소 코드는 exchange 로 함께 내려준다. */
export function marketGroupOf(market: string | null | undefined): 'KR' | 'US' | 'UK' | 'OTHER' {
    switch (market) {
        case 'KOSPI':
        case 'KOSDAQ':
            return 'KR'
        case 'NASD':
        case 'NYSE':
        case 'AMEX':
            return 'US'
        case 'LSE':
            return 'UK'
        default:
            return 'OTHER'
    }
}
