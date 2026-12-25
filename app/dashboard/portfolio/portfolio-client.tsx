'use client'

import { useState, useCallback, useMemo, useEffect, useOptimistic, useTransition } from 'react'
import { useRouter } from 'next/navigation'
import { createPortal } from 'react-dom'
import { toast } from 'sonner'
import Decimal from 'decimal.js'
import { ConfirmDialog } from '@/components/ui/confirm-dialog'
import { TransferHoldingDialog } from '@/components/dashboard/transfer-holding-dialog'
import { useStockTicks } from '@/lib/hooks/use-stock-ticks'
import { normalizeMarket, isMarketOpenKR, isMarketOpenUS, type Market } from '@/lib/utils/market-hours'
import { PriceUpdatedFootnote } from '@/components/dashboard/price-updated-footnote'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { holdingsApi } from '@/lib/api/client'
import { formatCurrency, formatNumber, formatProfitRate } from '@/lib/utils/formatters'
import { cn } from '@/lib/utils'
import { useLanguage } from '@/lib/i18n/context'
import { useCurrency } from '@/lib/currency/context'
import { FALLBACK_USD_RATE } from '@/lib/api/exchange-rate'
import { StockSearchCombobox } from '@/components/dashboard/stock-search-combobox'
import { FormattedNumberInput } from '@/components/ui/formatted-number-input'
import { DonutChart } from '@/components/dashboard/donut-chart'
import { CashBalanceDialog } from '@/components/dashboard/cash-balance-dialog'
import { CapitalGainsTaxDialog } from '@/components/dashboard/capital-gains-tax-dialog'
import type { CapitalGainsTaxSummary } from '@/lib/capital-gains-tax'
import type { CashAccount } from '@/types/cash'
import { PortfolioShareButton } from '@/components/dashboard/portfolio-share'
import { BulkImportDialog } from '@/components/dashboard/bulk-import-dialog'
import { ExchangeRateFootnote } from '@/components/dashboard/exchange-rate-footnote'
import { AccountSelector, type BrokerageAccountOption } from '@/components/dashboard/account-selector'
import { Plus, Edit2, Trash2, Loader2, ArrowUp, ArrowDown, MoreVertical, Wallet, Upload, ArrowLeftRight, Receipt } from 'lucide-react'
import {
    DropdownMenu,
    DropdownMenuContent,
    DropdownMenuItem,
    DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
// 계좌 필터는 값이 accountId 라 포트폴리오 종속 — 전환 시 폐기 목록과 키를 공유한다.
import { ACCOUNT_FILTER_STORAGE_KEY } from '@/lib/portfolio-scoped-cache'

// 보기 모드는 사람의 취향이라 포트폴리오가 바뀌어도 유지한다 (전환 시 폐기 대상 아님).
const VIEW_MODE_STORAGE_KEY = 'holdings-view-mode'

const SEGMENT_COLORS = [
    '#3b82f6', '#a855f7', '#10b981', '#ef4444', '#f59e0b',
    '#ec4899', '#06b6d4', '#8b5cf6', '#14b8a6', '#f97316',
    '#6366f1', '#84cc16',
]

interface Holding {
    id: string
    stockCode: string
    stockName: string
    engName?: string | null
    market: string
    quantity: number
    averagePrice: number
    currentPrice: number
    currency: string
    purchaseRate: number
    totalCost: number
    currentValue: number
    profit: number
    profitRate: number
    /** Phase B 다중 계좌 — Agent 4 가 응답에 추가. 단일 계좌/Phase A 미적용 환경에선 null. */
    accountId?: string | null
    accountName?: string | null
    /** 현재가가 마지막으로 갱신된 시점 (ISO). 사용자에게 캐시 시점 안내용. */
    priceUpdatedAt?: string | null
}

type ViewMode = 'byAccount' | 'unified'

interface Summary {
    totalCost: number
    totalValue: number
    totalProfit: number
    totalProfitRate: number
    holdingsCount: number
    exchangeRate: number
    exchangeRateUpdatedAt?: string | null
    cashBalance: number
    cashAccounts?: CashAccount[] | null
    capitalGainsTax?: CapitalGainsTaxSummary | null
    capitalGainsTaxHistory?: CapitalGainsTaxSummary[]
}

type SortKey = 'currentValue' | 'totalCost' | 'profit'
type SortDir = 'desc' | 'asc'

interface Props {
    initialHoldings: Holding[]
    summary: Summary
    userName?: string | null
    accounts?: BrokerageAccountOption[]
    isPro?: boolean
}

function UpDown({ value, big = false }: { value: number; big?: boolean }) {
    const isUp = value >= 0
    return (
        <span
            className={cn(
                'numeric font-bold tracking-tight inline-flex items-center gap-0.5',
                isUp ? 'text-profit' : 'text-loss',
                big ? 'text-[0.9375rem]' : 'text-[0.78125rem]',
            )}
        >
            <span aria-hidden>{isUp ? '▲' : '▼'}</span>
            <span>{Math.abs(value).toFixed(2)}%</span>
        </span>
    )
}

export function PortfolioClient({ initialHoldings, summary, userName, accounts = [], isPro = false }: Props) {
    const { t, language } = useLanguage()
    const { baseCurrency } = useCurrency()
    // holdingsBase = 서버/실시간 tick 이 쓰는 진짜 상태.
    // holdings     = 화면이 읽는 낙관적 뷰. 삭제 중인 행이 미리 빠져 있다.
    const [holdingsBase, setHoldings] = useState<Holding[]>(initialHoldings)
    const [currentSummary, setCurrentSummary] = useState<Summary>(summary)

    // 삭제 낙관적 반영 — 서버 응답을 기다리지 않고 행을 즉시 제거한다.
    // transition 이 끝날 때(= router.refresh() 로 새 데이터가 도착할 때) 자동 해제되므로
    // 성공 시엔 사라진 채로 확정되고, 실패 시엔 행이 되돌아온다.
    const [holdings, removeHoldingOptimistic] = useOptimistic(
        holdingsBase,
        (state: Holding[], removedId: string) => state.filter((h) => h.id !== removedId),
    )

    // 서버가 새 데이터를 내려보내면(router.refresh() 이후) 로컬 state 를 거기에 맞춘다.
    // useState 초기값은 마운트 때 한 번만 쓰이므로 이 동기화가 없으면 화면이 고정된다.
    //
    // useEffect 가 아니라 렌더 단계에서 조정하는 이유(React 공식 "prop 이 바뀔 때 state 조정"):
    // effect 로 하면 "옛 값으로 커밋 → effect → 새 값으로 다시 커밋" 이라 변이할 때마다
    // 숫자가 한 번 더 튀는 게 보인다. 렌더 중 setState 는 DOM 커밋 없이 즉시 재렌더되므로
    // 중간 상태가 화면에 노출되지 않는다.
    const [syncedHoldings, setSyncedHoldings] = useState(initialHoldings)
    if (syncedHoldings !== initialHoldings) {
        setSyncedHoldings(initialHoldings)
        setHoldings(initialHoldings)
    }
    const [syncedSummary, setSyncedSummary] = useState(summary)
    if (syncedSummary !== summary) {
        setSyncedSummary(summary)
        setCurrentSummary(summary)
    }
    const isMultiAccount = accounts.length > 1

    // 실시간 시세 구독 (KIS WebSocket worker → Supabase Realtime broadcast)
    // env 미설정 / 워커 미가동 / 장 마감 시엔 ticks 빈 Map → 기존 currentPrice 그대로 유지
    const tickSubscriptions = useMemo(
        () => holdings.map(h => {
            const m = h.market?.toUpperCase()
            const market: 'KR' | 'US' | null =
                m === 'KOSPI' || m === 'KOSDAQ' || m === 'KS' || m === 'KQ' ? 'KR'
                    : m === 'US' || m === 'NASD' || m === 'NAS' || m === 'NYSE' || m === 'NYS' || m === 'AMEX' || m === 'AMS' ? 'US'
                        : null
            return market ? { code: h.stockCode, market } : null
        }).filter((x): x is { code: string; market: 'KR' | 'US' } => x !== null),
        [holdings],
    )
    const ticks = useStockTicks(tickSubscriptions)

    // tick 도착 시 holdings 의 가격/평가금/수익 자동 갱신.
    // totalCost 는 매입가 × 수량이라 불변. summary 도 derive 해서 상단 총자산/도넛도 함께 갱신.
    //
    // 함수형 updater 안에서 외부 변수에 할당해 그 결과를 같은 effect 본문에서 읽으면 안 된다.
    // React 18 의 함수형 updater 는 다음 렌더 시점에 호출되어 외부 변수가 늦게 채워진다.
    // → effect 본문에서 미리 next 를 계산한 뒤, setHoldings/setCurrentSummary 를 나란히 호출한다.
    useEffect(() => {
        if (ticks.size === 0) return
        let mutated = false
        // 낙관적 뷰(holdings)가 아니라 base 를 읽는다 — 삭제 실패로 되돌려야 할 행이
        // tick 을 통해 base 에 "삭제된 채로" 굳어버리는 것을 막는다.
        const next = holdingsBase.map((h) => {
            const t = ticks.get(h.stockCode)
            if (!t) return h
            if (t.price === h.currentPrice) return h
            mutated = true
            const newValue = h.quantity * t.price
            return {
                ...h,
                currentPrice: t.price,
                currentValue: newValue,
                profit: newValue - h.totalCost,
                profitRate: h.totalCost > 0 ? ((newValue - h.totalCost) / h.totalCost) * 100 : 0,
                priceUpdatedAt: new Date(t.ts).toISOString(),
            }
        })
        if (!mutated) return
        setHoldings(next)
        setCurrentSummary((prevSummary) => {
            const rate = prevSummary.exchangeRate || FALLBACK_USD_RATE
            let totalCost = 0
            let totalStockValue = 0
            for (const h of next) {
                const buyRate = h.currency === 'USD'
                    ? (h.purchaseRate && h.purchaseRate !== 1 ? h.purchaseRate : rate)
                    : 1
                totalCost += h.currency === 'USD' ? h.totalCost * buyRate : h.totalCost
                totalStockValue += h.currency === 'USD' ? h.currentValue * rate : h.currentValue
            }
            // 손익은 주식 부분만 (예수금은 평가차이 없음). totalValue 는 총자산 = 주식 + 예수금
            // — 서버 holding-service.ts 의 totalValueKRW 계산과 일관성 유지.
            const totalProfit = totalStockValue - totalCost
            const totalProfitRate = totalCost > 0 ? (totalProfit / totalCost) * 100 : 0
            const totalValue = totalStockValue + prevSummary.cashBalance
            return { ...prevSummary, totalCost, totalValue, totalProfit, totalProfitRate }
        })
    }, [ticks, holdingsBase])

    // 보기 모드: byAccount(계좌별 섹션) ↔ unified(통합 합산)
    // 단일 계좌일 때 토글 자체를 숨기고 모드는 무관 (UI 영향 없음).
    const [viewMode, setViewMode] = useState<ViewMode>('byAccount')
    useEffect(() => {
        if (typeof window === 'undefined') return
        try {
            const stored = window.localStorage.getItem(VIEW_MODE_STORAGE_KEY)
            if (stored === 'byAccount' || stored === 'unified') {
                setViewMode(stored)
            }
        } catch { /* ignore */ }
    }, [])
    const handleViewModeChange = (next: ViewMode) => {
        setViewMode(next)
        if (typeof window !== 'undefined') {
            try {
                window.localStorage.setItem(VIEW_MODE_STORAGE_KEY, next)
            } catch { /* ignore */ }
        }
    }

    // 계좌 탭 필터 — 계좌별 모드에서 특정 계좌만 보기. 'all' = 전체 계좌 표시.
    // accountId 가 삭제된 계좌면 'all' 로 자동 폴백.
    const [accountFilter, setAccountFilter] = useState<string | 'all'>('all')
    useEffect(() => {
        if (typeof window === 'undefined') return
        try {
            const stored = window.localStorage.getItem(ACCOUNT_FILTER_STORAGE_KEY)
            if (stored) setAccountFilter(stored)
        } catch { /* ignore */ }
    }, [])
    // 저장된 accountId 가 현재 accounts 목록에 없으면 'all' 로 폴백
    useEffect(() => {
        if (accountFilter === 'all') return
        const exists = accounts.some(a => a.id === accountFilter)
        if (!exists) setAccountFilter('all')
    }, [accountFilter, accounts])
    const handleAccountFilterChange = (next: string | 'all') => {
        setAccountFilter(next)
        if (typeof window !== 'undefined') {
            try {
                window.localStorage.setItem(ACCOUNT_FILTER_STORAGE_KEY, next)
            } catch { /* ignore */ }
        }
    }

    const [sortKey, setSortKey] = useState<SortKey>('profit')
    const [sortDir, setSortDir] = useState<SortDir>('desc')
    const [selectedSegIdx, setSelectedSegIdx] = useState<number | null>(null)

    // Add form (FAB + bottom drawer)
    const [newStock, setNewStock] = useState<any>(null)
    const [newQty, setNewQty] = useState('')
    const [newPrice, setNewPrice] = useState('')
    const [newPurchaseRate, setNewPurchaseRate] = useState('')
    const [newAccountId, setNewAccountId] = useState<string | null>(null)
    const [addMode, setAddMode] = useState<'merge' | 'overwrite'>('merge')
    const [adding, setAdding] = useState(false)
    const [showAdd, setShowAdd] = useState(false)
    const [mounted, setMounted] = useState(false)

    useEffect(() => {
        setMounted(true)
    }, [])

    const handleDrawerChange = (next: boolean) => {
        if (!next) {
            setNewStock(null)
            setNewQty('')
            setNewPrice('')
            setNewPurchaseRate('')
            setAddMode('merge')
        } else if (accounts.length > 0) {
            // 드로어 오픈 시 현재 보고 있는 계좌를 기본값으로 — byAccount 모드에서
            // 특정 계좌 탭을 보고 있으면 그 계좌, 'all' 이거나 unified 모드면 첫 번째 계좌.
            const viewing =
                viewMode === 'byAccount' &&
                accountFilter !== 'all' &&
                accounts.some(a => a.id === accountFilter)
                    ? accountFilter
                    : accounts[0].id
            setNewAccountId(viewing)
        }
        setShowAdd(next)
    }

    const handleStockSelect = (s: any) => {
        setNewStock(s)
        setAddMode('merge')
        // USD 종목이면 매입환율을 현재 환율로 자동 채움 — 사용자가 실제 매입 시점 환율로 수정 가능
        const isUsd = s?.market && s.market !== 'KOSPI' && s.market !== 'KOSDAQ'
        setNewPurchaseRate(isUsd && exRate ? exRate.toFixed(2) : '')
    }

    // 같은 계좌 + 같은 종목으로 이미 보유 중인 row 가 있는지 — 물타기/덮어쓰기 분기 기준.
    // 다중 계좌에서는 다른 계좌에 같은 종목이 있어도 별개로 취급.
    const existingHolding = useMemo(() => {
        if (!newStock) return null
        if (isMultiAccount) {
            if (!newAccountId) return null
            return holdings.find(h => h.stockCode === newStock.stockCode && h.accountId === newAccountId) ?? null
        }
        // 단일 계좌 — stockCode 만으로 매칭
        return holdings.find(h => h.stockCode === newStock.stockCode) ?? null
    }, [newStock, holdings, isMultiAccount, newAccountId])

    // Edit (다이얼로그) / delete
    const [editTargetId, setEditTargetId] = useState<string | null>(null)
    const editTargetHolding = useMemo(
        () => (editTargetId ? holdings.find(h => h.id === editTargetId) ?? null : null),
        [editTargetId, holdings]
    )

    const exRate = currentSummary.exchangeRate || FALLBACK_USD_RATE
    // USD 종목 한 개라도 보유 시에만 환율 footnote 의미 있음
    const hasUsdHolding = useMemo(() => holdings.some(h => h.currency === 'USD'), [holdings])

    // baseCurrency 기준 수익률 계산 — KRW면 환차손익 포함, USD면 달러 단순 등락
    const calcDisplayProfitRate = (h: Holding, currency = baseCurrency) => {
        const effRate = h.currency === 'USD'
            ? (h.purchaseRate && h.purchaseRate !== 1 ? h.purchaseRate : exRate)
            : 1
        const cost = currency === 'KRW'
            ? (h.currency === 'USD' ? h.totalCost * effRate : h.totalCost)
            : (h.currency === 'USD' ? h.totalCost : h.totalCost / exRate)
        const value = currency === 'KRW'
            ? (h.currency === 'USD' ? h.currentValue * exRate : h.currentValue)
            : (h.currency === 'USD' ? h.currentValue : h.currentValue / exRate)
        return cost > 0 ? ((value - cost) / cost) * 100 : 0
    }

    const router = useRouter()
    const [isRefreshing, startRefreshTransition] = useTransition()

    // 변이 후 갱신 경로는 router.refresh() 하나로 통일한다.
    //
    // 과거에는 여기서 holdingsApi.getList() 로 직접 받아 setState 까지 했는데,
    // 그러면 같은 데이터를 REST 와 RSC 로 두 번 로드하고 커밋도 두 번 일어나
    // 숫자가 눈에 띄게 두 번 튀었다. REST mutation 경로도 라우트 핸들러의
    // safeRevalidate() 가 revalidatePath 를 호출하므로 router.refresh() 만으로 fresh 가 온다.
    //
    // transition 으로 감싸는 이유: isRefreshing 이 새 RSC payload 가 도착할 때까지
    // true 로 유지돼 낙관적 상태의 수명과 정확히 일치한다.
    const refresh = useCallback(() => {
        setSelectedSegIdx(null)
        startRefreshTransition(() => {
            router.refresh()
        })
    }, [router])

    // 통합 모드 — 같은 stockCode 의 여러 계좌 row 를 합쳐 가중평균 평단으로 표시.
    // Decimal.js 사용 — 누적 부동소수점 오차 방지 (평단가는 한 번 어긋나면 영구 오류).
    const unifiedHoldings = useMemo<Holding[]>(() => {
        const groups = new Map<string, Holding[]>()
        for (const h of holdings) {
            const list = groups.get(h.stockCode) ?? []
            list.push(h)
            groups.set(h.stockCode, list)
        }
        const merged: Holding[] = []
        for (const [, list] of groups) {
            if (list.length === 1) {
                merged.push(list[0])
                continue
            }
            // 같은 stockCode 의 여러 row 합산. currency/market 은 첫 항목 기준 (동일 종목이므로 동일).
            const first = list[0]
            let totalQty = new Decimal(0)
            let totalCostByCurrency = new Decimal(0)
            // 가중평균 매입환율 = sum(달러 매입금 * purchaseRate) / sum(달러 매입금) — USD 종목에 한해 의미.
            // 수량이 아닌 매입금으로 가중해야 원화 매입금이 계좌별 합과 일치한다.
            let weightedRateNumer = new Decimal(0)
            let totalCurrentValue = new Decimal(0)
            for (const h of list) {
                const qty = new Decimal(h.quantity)
                const avg = new Decimal(h.averagePrice)
                totalQty = totalQty.plus(qty)
                totalCostByCurrency = totalCostByCurrency.plus(avg.times(qty))
                totalCurrentValue = totalCurrentValue.plus(new Decimal(h.currentValue))
                const rate = h.purchaseRate && h.purchaseRate !== 1 ? h.purchaseRate : exRate
                weightedRateNumer = weightedRateNumer.plus(avg.times(qty).times(rate))
            }
            const avgPrice = totalQty.gt(0) ? totalCostByCurrency.div(totalQty) : new Decimal(0)
            const purchaseRate = first.currency === 'USD' && totalCostByCurrency.gt(0)
                ? weightedRateNumer.div(totalCostByCurrency).toNumber()
                : first.purchaseRate
            const totalCost = totalCostByCurrency.toNumber()
            const currentValue = totalCurrentValue.toNumber()
            const profit = currentValue - totalCost
            const profitRate = totalCost > 0 ? (profit / totalCost) * 100 : 0
            merged.push({
                // unified-{stockCode} 를 가상 ID 로 — 실제 row id 가 아님 (편집/삭제 불가하다는 신호)
                id: `unified-${first.stockCode}`,
                stockCode: first.stockCode,
                stockName: first.stockName,
                engName: first.engName,
                market: first.market,
                quantity: totalQty.toNumber(),
                averagePrice: avgPrice.toNumber(),
                currentPrice: first.currentPrice,
                currency: first.currency,
                purchaseRate,
                totalCost,
                currentValue,
                profit,
                profitRate,
                accountId: null,
                accountName: null,
            })
        }
        return merged
    }, [holdings, exRate])

    // 화면에 그릴 holdings — 모드에 따라 통합 vs 원본
    const baseHoldings = useMemo(() => {
        if (!isMultiAccount) return holdings
        return viewMode === 'unified' ? unifiedHoldings : holdings
    }, [holdings, unifiedHoldings, viewMode, isMultiAccount])

    // 계좌별 보유 종목 수 — 필터 칩/그룹 헤더 표시용. 필터와 무관하게 원본 row(계좌×종목) 기준.
    const accountCounts = useMemo(() => {
        const counts = new Map<string | null, number>()
        for (const h of holdings) {
            const key = h.accountId ?? null
            counts.set(key, (counts.get(key) ?? 0) + 1)
        }
        return counts
    }, [holdings])

    const sortedHoldings = useMemo(() => {
        const arr = [...baseHoldings]
        arr.sort((a, b) => {
            const norm = (h: Holding, key: SortKey) =>
                h.currency === 'USD' ? h[key] * exRate : h[key]
            const diff = norm(a, sortKey) - norm(b, sortKey)
            return sortDir === 'desc' ? -diff : diff
        })
        return arr
    }, [baseHoldings, sortKey, sortDir, exRate])

    const totalValueNormalized = currentSummary.totalValue || 1

    const holdingsWithWeight = useMemo(() =>
        sortedHoldings.map((h, idx) => {
            const valNorm = h.currency === 'USD' ? h.currentValue * exRate : h.currentValue
            const weight = (valNorm / totalValueNormalized) * 100
            return { ...h, weight, color: SEGMENT_COLORS[idx % SEGMENT_COLORS.length] }
        }),
        [sortedHoldings, totalValueNormalized, exRate]
    )

    // Build donut from current view's holdings (preserves color stability across sort changes).
    // 통합 모드면 종목별 합산 row 기준, 계좌별 모드면 계좌×종목 단위 row 기준.
    const donutSegments = useMemo(() => {
        const sortedByValue = [...baseHoldings].sort((a, b) => {
            const norm = (h: Holding) => h.currency === 'USD' ? h.currentValue * exRate : h.currentValue
            return norm(b) - norm(a)
        })
        return sortedByValue.map((h, i) => ({
            value: h.currency === 'USD' ? h.currentValue * exRate : h.currentValue,
            color: SEGMENT_COLORS[i % SEGMENT_COLORS.length],
            holding: h,
        }))
    }, [baseHoldings, exRate])

    const handleSort = (key: SortKey) => {
        if (sortKey === key) {
            setSortDir(prev => prev === 'desc' ? 'asc' : 'desc')
        } else {
            setSortKey(key)
            setSortDir('desc')
        }
    }

    const handleAdd = async () => {
        if (!newStock || !newQty || !newPrice) return
        // 다중 계좌면 accountId 필수
        if (isMultiAccount && !newAccountId) {
            toast.error(language === 'ko' ? '계좌를 선택해주세요.' : 'Please select an account.')
            return
        }
        setAdding(true)
        const purchaseRateVal = newPurchaseRate ? parseFloat(newPurchaseRate.replace(/,/g, '')) : 0
        try {
            const res = await holdingsApi.create({
                stockCode: newStock.stockCode,
                quantity: parseInt(newQty.replace(/,/g, '')),
                averagePrice: parseFloat(newPrice.replace(/,/g, '')),
                mode: existingHolding ? addMode : 'overwrite',
                ...(newAccountId ? { accountId: newAccountId } : {}),
                ...(purchaseRateVal > 0 ? { purchaseRate: purchaseRateVal } : {}),
            })
            if (res.success) {
                setNewStock(null)
                setNewQty('')
                setNewPrice('')
                setNewPurchaseRate('')
                setShowAdd(false)
                refresh()
            } else {
                toast.error(res.error?.message || t('addStockFailed'))
            }
        } catch {
            toast.error(t('networkError'))
        } finally {
            setAdding(false)
        }
    }

    // 종목 수정 — ⋮ 메뉴에서 다이얼로그(EditHoldingDialog)를 연다.
    // 통합 모드의 가상 합산 row 는 실제 DB row 가 아니므로 편집 불가.
    const startEdit = (h: Holding) => {
        if (h.id.startsWith('unified-')) return
        setEditTargetId(h.id)
    }

    // 종목 삭제 — native confirm() 대신 ConfirmDialog 사용.
    // 1) 삭제 아이콘 클릭 → setDeleteTargetId 로 다이얼로그 열기만
    // 2) ConfirmDialog 의 onConfirm 에서 실제 삭제 수행
    const [deleteTargetId, setDeleteTargetId] = useState<string | null>(null)
    const deleteTargetHolding = useMemo(
        () => (deleteTargetId ? holdings.find(h => h.id === deleteTargetId) ?? null : null),
        [deleteTargetId, holdings]
    )

    // 이체 다이얼로그 — 종목 카드 ⋮ → "다른 계좌로 이체"
    const [transferTargetId, setTransferTargetId] = useState<string | null>(null)
    const transferTargetHolding = useMemo(
        () => (transferTargetId ? holdings.find(h => h.id === transferTargetId) ?? null : null),
        [transferTargetId, holdings]
    )

    const handleDelete = (id: string) => {
        setDeleteTargetId(id)
    }

    // 삭제는 낙관적으로 처리한다 — 확인 즉시 행이 사라지고, 서버 왕복은 뒤에서 끝난다.
    // 실패하면 transition 이 끝나며 useOptimistic 이 행을 자동으로 되돌리고 토스트를 띄운다.
    //
    // 성공 시 base 에서도 직접 제거하는 이유(중요):
    // router.refresh() 는 void 를 반환해 await 할 수 없다. transition 이 새 RSC payload
    // 도착보다 먼저 끝나면 낙관적 상태가 해제되는데, 그때 holdingsBase 에 아직 삭제된 행이
    // 남아 있으면 행이 잠깐 되살아났다 다시 사라진다. base 를 먼저 확정해두면 transition
    // 종료 시점이 언제든 화면이 흔들리지 않는다. 뒤이어 도착하는 서버 데이터가
    // 렌더 단계 동기화로 최종 진실을 덮어쓴다.
    // (DELETE 라우트가 응답 전에 holdingService.invalidate + revalidatePath 를 끝내므로
    //  이어지는 refresh 는 항상 삭제가 반영된 데이터를 가져온다.)
    const performDelete = useCallback(() => {
        const id = deleteTargetId
        if (!id) return
        setDeleteTargetId(null)
        startRefreshTransition(async () => {
            removeHoldingOptimistic(id)
            try {
                const res = await holdingsApi.delete(id)
                if (!res.success) {
                    toast.error(res.error?.message || t('deleteFailed'))
                    return
                }
                setHoldings((prev) => prev.filter((h) => h.id !== id))
                setSelectedSegIdx(null)
                router.refresh()
            } catch {
                toast.error(t('networkError'))
            }
        })
    }, [deleteTargetId, removeHoldingOptimistic, router, t])

    const convert = (v: number) => baseCurrency === 'KRW' ? v : v / exRate
    const displayTotal = convert(currentSummary.totalValue)

    // 카드 렌더 함수 — byAccount 모드에서 그룹별로 호출, unified/단일계좌에서 평탄 리스트로 호출.
    // 헤더에 단순 값/평단 등 표시 정보는 holdingsWithWeight 가 미리 계산해 둠 (weight/color 포함).
    type HoldingCardItem = (typeof holdingsWithWeight)[number]
    const renderHoldingCard = (h: HoldingCardItem) => {
        const isVirtual = h.id.startsWith('unified-')
        // 평가금: 현재 환율로 변환
        const toBase = (v: number) => baseCurrency === 'KRW'
            ? (h.currency === 'USD' ? v * exRate : v)
            : (h.currency === 'USD' ? v : v / exRate)
        const valueDisplay = toBase(h.currentValue)
        // 매입금: purchaseRate(매입 시점 환율)로 고정 — 현재 환율 변동 영향 없음
        const effectivePurchaseRate = h.currency === 'USD'
            ? (h.purchaseRate && h.purchaseRate !== 1 ? h.purchaseRate : exRate)
            : 1
        const costDisplay = baseCurrency === 'KRW'
            ? (h.currency === 'USD' ? h.totalCost * effectivePurchaseRate : h.totalCost)
            : (h.currency === 'USD' ? h.totalCost : h.totalCost / exRate)
        // 수익금: 평가금 - 매입금 (통화 기준 일치)
        const profitDisplay = valueDisplay - costDisplay
        const displayProfitRate = costDisplay > 0 ? (profitDisplay / costDisplay) * 100 : 0
        // USD 종목은 반대 통화 기준 수익률도 함께 표시 (원화 = 환차손익 포함, 달러 = 주가 등락만)
        const altCurrency = baseCurrency === 'KRW' ? 'USD' : 'KRW'
        const altProfitRate = h.currency === 'USD' ? calcDisplayProfitRate(h, altCurrency) : null
        const profitText = profitDisplay >= 0
            ? `+${formatCurrency(profitDisplay, baseCurrency)}`
            : formatCurrency(profitDisplay, baseCurrency)
        // currentPrice 는 장중엔 실시간 시세, 장 마감 후엔 마지막 종가다.
        // 장 판정 불가 시장(LSE 등)은 stooq 전일 종가라 항상 '종가'.
        const priceMarket = normalizeMarket(h.market)
        const isPriceLive = priceMarket === 'KR' ? isMarketOpenKR()
            : priceMarket === 'US' ? isMarketOpenUS()
                : false
        const priceLabel = language === 'ko'
            ? (isPriceLive ? '현재가' : '종가')
            : (isPriceLive ? 'price' : 'close')

        return (
            <div
                key={h.id}
                className={cn('bg-card rounded-2xl p-4')}
            >
                {/* Row 1: 종목명 (full) + overflow menu */}
                <div className="flex items-start justify-between gap-2">
                    <div className="flex-1 min-w-0">
                        <div className="font-serif text-[0.9375rem] font-semibold text-foreground leading-snug break-keep">
                            {h.stockName}
                        </div>
                        {h.engName && h.engName !== h.stockName && (
                            <div className="text-[0.6875rem] text-muted-foreground mt-0.5 truncate">
                                {h.engName}
                            </div>
                        )}
                    </div>
                    {!isVirtual && (
                        <DropdownMenu>
                            <DropdownMenuTrigger asChild>
                                <button
                                    type="button"
                                    className="-mt-1 -mr-2 p-2 text-muted-foreground hover:text-foreground disabled:opacity-50 shrink-0"
                                    aria-label={language === 'ko' ? '더보기' : 'More'}
                                >
                                    <MoreVertical className="w-4 h-4" />
                                </button>
                            </DropdownMenuTrigger>
                            <DropdownMenuContent align="end" className="min-w-[140px]">
                                <DropdownMenuItem
                                    onClick={() => startEdit(h)}
                                    className="cursor-pointer"
                                >
                                    <Edit2 className="w-4 h-4 mr-2" /> {t('edit')}
                                </DropdownMenuItem>
                                {accounts.length >= 2 && (
                                    <DropdownMenuItem
                                        onClick={() => setTransferTargetId(h.id)}
                                        className="cursor-pointer"
                                    >
                                        <ArrowLeftRight className="w-4 h-4 mr-2" />
                                        {language === 'ko' ? '다른 계좌로 이체' : 'Transfer to account'}
                                    </DropdownMenuItem>
                                )}
                                <DropdownMenuItem
                                    onClick={() => handleDelete(h.id)}
                                    className="cursor-pointer text-destructive focus:text-destructive"
                                >
                                    <Trash2 className="w-4 h-4 mr-2" /> {t('delete')}
                                </DropdownMenuItem>
                            </DropdownMenuContent>
                        </DropdownMenu>
                    )}
                </div>

                {/* Row 2: 메타 (좌) + 평가금액·등락률 (우) */}
                <div className="mt-1.5 flex items-end justify-between gap-3">
                    <div className="text-[0.75rem] text-muted-foreground flex-1 min-w-0 space-y-0.5">
                        <div>
                            {h.stockCode} · <span className="numeric font-medium text-foreground">{formatNumber(h.quantity)}</span>{language === 'ko' ? '주' : 'shr'}
                            {' · '}
                            {language === 'ko' ? '비중 ' : 'wt '}
                            <span className="numeric font-medium text-foreground">{h.weight.toFixed(1)}%</span>
                        </div>
                        <div>
                            {language === 'ko' ? '평단 ' : 'avg '}
                            <span className="numeric font-medium text-foreground">{formatCurrency(h.averagePrice, h.currency)}</span>
                        </div>
                        {h.currentPrice > 0 && (
                            <div>
                                {priceLabel}{' '}
                                <span className="numeric font-medium text-foreground">{formatCurrency(h.currentPrice, h.currency)}</span>
                            </div>
                        )}
                    </div>
                    <div className="text-right shrink-0">
                        <div className="text-[0.75rem] text-muted-foreground numeric">
                            {language === 'ko' ? '매입' : 'Cost'} {formatCurrency(costDisplay, baseCurrency)}
                        </div>
                        <div className="text-[0.875rem] font-bold text-foreground numeric mt-0.5">
                            {formatCurrency(valueDisplay, baseCurrency)}
                        </div>
                        <div className="mt-0.5 flex items-center justify-end gap-1.5">
                            <UpDown value={displayProfitRate} />
                            <span className={cn(
                                'text-[0.6875rem] font-semibold numeric',
                                profitDisplay >= 0 ? 'text-profit' : 'text-loss',
                            )}>
                                {profitText}
                            </span>
                        </div>
                        {altProfitRate !== null && (
                            <div className="mt-0.5 text-[0.6875rem] text-muted-foreground numeric">
                                {language === 'ko' ? (altCurrency === 'USD' ? '달러' : '원화') : altCurrency}{' '}
                                <span className={altProfitRate >= 0 ? 'text-profit' : 'text-loss'}>
                                    {altProfitRate >= 0 ? '▲' : '▼'}{Math.abs(altProfitRate).toFixed(2)}%
                                </span>
                            </div>
                        )}
                    </div>
                </div>
            </div>
        )
    }

    return (
        <div className="max-w-[480px] md:max-w-2xl mx-auto w-full">
            {/* Hero — page title + page-level actions (일괄 등록 + 공유) */}
            <section className="px-4 sm:px-6 pt-3 pb-4 flex items-end justify-between gap-2">
                <h1 className="hero-serif text-[1.25rem] sm:text-[2rem] text-foreground leading-tight whitespace-nowrap shrink-0">
                    {language === 'ko' ? '현재 보유 자산' : 'Current Holdings'}
                </h1>
                <div className="flex items-center gap-1">
                    <BulkImportDialog onSuccess={refresh} isPro={isPro}>
                        <button
                            type="button"
                            className="text-[0.6875rem] font-bold tracking-wide text-muted-foreground hover:text-foreground px-2.5 py-2 inline-flex items-center gap-1 min-h-[36px]"
                            aria-label={language === 'ko' ? '일괄 등록' : 'Bulk import'}
                        >
                            <Upload className="w-3.5 h-3.5" />
                            <span className="hidden sm:inline">
                                {language === 'ko' ? '일괄 등록' : 'Bulk'}
                            </span>
                        </button>
                    </BulkImportDialog>
                    <PortfolioShareButton
                        holdings={holdings}
                        summary={{
                            totalCost: currentSummary.totalCost,
                            totalValue: currentSummary.totalValue,
                            cashBalance: currentSummary.cashBalance,
                            exchangeRate: exRate,
                            capitalGainsTax: currentSummary.capitalGainsTax ?? null,
                        }}
                        userName={userName}
                    />
                </div>
            </section>

            {/* Donut + legend */}
            {holdings.length > 0 && (() => {
                const selectedSeg = selectedSegIdx !== null ? donutSegments[selectedSegIdx] : null
                const selectedHolding = selectedSeg?.holding ?? null
                const selectedWeight = selectedSeg
                    ? (selectedSeg.value / (currentSummary.totalValue || 1)) * 100
                    : 0
                const selectedValueDisplay = selectedHolding
                    ? (baseCurrency === 'KRW'
                        ? (selectedHolding.currency === 'USD' ? selectedHolding.currentValue * exRate : selectedHolding.currentValue)
                        : (selectedHolding.currency === 'USD' ? selectedHolding.currentValue : selectedHolding.currentValue / exRate))
                    : 0

                return (
                    <section
                        className="mx-4 mb-4 p-5 bg-card rounded-2xl"
                        onClick={(e) => {
                            // 카드 빈 영역 탭 시 선택 해제 (레전드/도넛 path 클릭은 stopPropagation 처리)
                            if (e.target === e.currentTarget) setSelectedSegIdx(null)
                        }}
                    >
                        <div className="flex items-center gap-4">
                            <div className="shrink-0">
                                <DonutChart
                                    data={donutSegments}
                                    size={130}
                                    thickness={18}
                                    selectedIndex={selectedSegIdx}
                                    onSegmentSelect={setSelectedSegIdx}
                                />
                            </div>
                            <div className="flex-1 min-w-0">
                                {selectedHolding ? (
                                    <>
                                        <div className="flex items-center gap-1.5 mb-1">
                                            <span
                                                className="w-2 h-2 rounded-sm shrink-0"
                                                style={{ background: selectedSeg!.color }}
                                            />
                                            <span className="text-[0.8125rem] font-medium text-muted-foreground truncate">
                                                {selectedHolding.stockCode}
                                            </span>
                                        </div>
                                        <div className="font-serif text-[1.125rem] font-semibold text-foreground numeric leading-tight">
                                            {formatCurrency(selectedValueDisplay, baseCurrency)}
                                        </div>
                                        <div className="mt-1 flex items-center gap-2 text-[0.6875rem] text-muted-foreground">
                                            <span className="numeric font-semibold text-foreground">
                                                {selectedWeight.toFixed(1)}%
                                            </span>
                                            <span>·</span>
                                            <UpDown value={calcDisplayProfitRate(selectedHolding)} />
                                        </div>
                                        <div className="mt-1 text-[0.6875rem] text-muted-foreground truncate">
                                            {selectedHolding.stockName}
                                        </div>
                                    </>
                                ) : (
                                    <>
                                        <div className="text-[0.8125rem] font-medium text-muted-foreground">
                                            {t('totalValue')}
                                        </div>
                                        <div className="font-serif text-[1.25rem] font-semibold text-foreground numeric leading-tight mt-0.5">
                                            {formatCurrency(displayTotal, baseCurrency)}
                                        </div>
                                        <div className="mt-1 text-[0.6875rem] text-muted-foreground">
                                            {language === 'ko' ? `${holdings.length}개 종목` : `${holdings.length} holdings`}
                                        </div>
                                    </>
                                )}
                            </div>
                        </div>

                        <div className="mt-4 pt-4 border-t border-border grid grid-cols-2 gap-2">
                            {donutSegments.slice(0, 6).map((seg, i) => {
                                const w = (seg.value / (currentSummary.totalValue || 1)) * 100
                                const isSelected = selectedSegIdx === i
                                const isDimmed = selectedSegIdx !== null && !isSelected
                                return (
                                    <button
                                        key={seg.holding.id}
                                        type="button"
                                        onClick={(e) => {
                                            e.stopPropagation()
                                            setSelectedSegIdx(isSelected ? null : i)
                                        }}
                                        className={cn(
                                            'flex items-center gap-2 min-w-0 transition-opacity text-left py-0.5',
                                            isDimmed && 'opacity-30',
                                        )}
                                    >
                                        <span
                                            className="w-2 h-2 rounded-sm shrink-0"
                                            style={{ background: seg.color }}
                                        />
                                        <span className="text-[0.6875rem] text-muted-foreground truncate flex-1">
                                            {seg.holding.stockCode}
                                        </span>
                                        <span className="text-[0.6875rem] font-bold text-foreground numeric">
                                            {w.toFixed(1)}%
                                        </span>
                                    </button>
                                )
                            })}
                            {donutSegments.length > 6 && (() => {
                                const restValue = donutSegments.slice(6).reduce((sum, s) => sum + s.value, 0)
                                const restWeight = (restValue / (currentSummary.totalValue || 1)) * 100
                                const restCount = donutSegments.length - 6
                                const restSelected = selectedSegIdx !== null && selectedSegIdx >= 6
                                const restDimmed = selectedSegIdx !== null && !restSelected
                                return (
                                    <div
                                        className={cn(
                                            'flex items-center gap-2 min-w-0 transition-opacity py-0.5',
                                            restDimmed && 'opacity-30',
                                        )}
                                    >
                                        <span className="w-2 h-2 rounded-sm shrink-0 bg-muted-foreground/40" />
                                        <span className="text-[0.6875rem] text-muted-foreground truncate flex-1">
                                            {language === 'ko' ? `기타 ${restCount}개` : `Others (${restCount})`}
                                        </span>
                                        <span className="text-[0.6875rem] font-bold text-foreground numeric">
                                            {restWeight.toFixed(1)}%
                                        </span>
                                    </div>
                                )
                            })()}
                            {currentSummary.cashBalance > 0 && (() => {
                                // totalValue 는 이미 총자산(주식 평가금 + 예수금)이라 예수금을 또 더하면 이중 계산된다.
                                const totalAssets = currentSummary.totalValue
                                const cashWeight = totalAssets > 0
                                    ? (currentSummary.cashBalance / totalAssets) * 100
                                    : 0
                                const cashDimmed = selectedSegIdx !== null
                                return (
                                    <div
                                        className={cn(
                                            'flex items-center gap-2 min-w-0 transition-opacity py-0.5',
                                            cashDimmed && 'opacity-30',
                                        )}
                                    >
                                        <span className="w-2 h-2 rounded-sm shrink-0 bg-muted-foreground/40" />
                                        <span className="text-[0.6875rem] text-muted-foreground truncate flex-1">
                                            {language === 'ko' ? '예수금' : 'Cash'}
                                        </span>
                                        <span className="text-[0.6875rem] font-bold text-foreground numeric">
                                            {cashWeight.toFixed(1)}%
                                        </span>
                                    </div>
                                )
                            })()}
                        </div>

                        {hasUsdHolding && (
                            <ExchangeRateFootnote
                                rate={exRate}
                                updatedAt={currentSummary.exchangeRateUpdatedAt}
                                className="mt-3 pt-3 border-t border-border text-right"
                            />
                        )}
                    </section>
                )
            })()}

            {/* Cash balance — 예수금 (수정 트리거 포함) */}
            <section className="mx-4 mb-4 p-4 bg-card rounded-2xl flex items-center justify-between gap-3">
                <div className="flex items-center gap-3 min-w-0">
                    <div className="w-9 h-9 rounded-full bg-accent-soft flex items-center justify-center shrink-0">
                        <Wallet className="w-4 h-4 text-primary" strokeWidth={2} />
                    </div>
                    <div className="min-w-0">
                        <div className="text-[0.8125rem] font-medium text-muted-foreground">
                            {language === 'ko' ? '예수금' : 'Cash balance'}
                        </div>
                        <div className="font-serif text-lg font-semibold text-foreground mt-0.5 numeric truncate">
                            {formatCurrency(convert(currentSummary.cashBalance), baseCurrency)}
                        </div>
                    </div>
                </div>
                <CashBalanceDialog
                    initialBalance={currentSummary.cashBalance}
                    initialAccounts={currentSummary.cashAccounts ?? null}
                    brokerageAccounts={accounts ?? []}
                    currency={baseCurrency}
                    exchangeRate={exRate}
                    onSuccess={refresh}
                >
                    <button
                        type="button"
                        className="text-[0.6875rem] font-bold tracking-wide text-primary px-3 py-2 inline-flex items-center gap-1 min-h-[40px] hover:bg-accent-soft transition-colors shrink-0"
                    >
                        <Edit2 className="w-3.5 h-3.5" />
                        {language === 'ko' ? '수정' : 'Edit'}
                    </button>
                </CashBalanceDialog>
            </section>

            {/* Capital gains tax — 양도소득세 (연도별 실현차익, 예상 세액은 추정치) */}
            <section className="mx-4 mb-4 p-4 bg-card rounded-2xl flex items-center justify-between gap-3">
                <div className="flex items-center gap-3 min-w-0">
                    <div className="w-9 h-9 rounded-full bg-accent-soft flex items-center justify-center shrink-0">
                        <Receipt className="w-4 h-4 text-primary" strokeWidth={2} />
                    </div>
                    <div className="min-w-0">
                        <div className="text-[0.8125rem] font-medium text-muted-foreground">
                            {t('capitalGainsTax')}
                            {currentSummary.capitalGainsTax
                                ? ` · ${currentSummary.capitalGainsTax.year}${language === 'ko' ? '년' : ''}`
                                : ''}
                        </div>
                        <div className="font-serif text-lg font-semibold text-foreground mt-0.5 numeric truncate">
                            {currentSummary.capitalGainsTax
                                ? formatCurrency(currentSummary.capitalGainsTax.estimatedTaxKrw, 'KRW')
                                : t('capitalGainsTaxEmpty')}
                        </div>
                        {currentSummary.capitalGainsTax && (
                            <div className="text-[0.6875rem] text-muted-foreground numeric truncate">
                                {t('realizedGain')} {formatCurrency(currentSummary.capitalGainsTax.realizedGainKrw, 'KRW')}
                                {' · '}{language === 'ko' ? '추정치' : 'estimate'}
                            </div>
                        )}
                    </div>
                </div>
                <CapitalGainsTaxDialog
                    records={currentSummary.capitalGainsTaxHistory ?? []}
                    onRefresh={refresh}
                >
                    <button
                        type="button"
                        className="text-[0.6875rem] font-bold tracking-wide text-primary px-3 py-2 inline-flex items-center gap-1 min-h-[40px] hover:bg-accent-soft transition-colors shrink-0"
                    >
                        <Edit2 className="w-3.5 h-3.5" />
                        {language === 'ko' ? '수정' : 'Edit'}
                    </button>
                </CapitalGainsTaxDialog>
            </section>

            {/* Holdings header — Row1: 카운트 / Row2: (다중계좌) 좌 토글-우 정렬 또는 (단일계좌) 우 정렬 */}
            <div className="px-6 pb-3 space-y-2">
                <div className="eyebrow">
                    {language === 'ko' ? '보유 종목' : 'Holdings'} · {baseHoldings.length}
                </div>
                {isMultiAccount ? (
                    <div className="flex items-center justify-between gap-3 flex-wrap">
                        <div
                            role="tablist"
                            aria-label={language === 'ko' ? '보기 방식' : 'View mode'}
                            className="inline-flex rounded-lg bg-secondary p-0.5"
                        >
                            <button
                                type="button"
                                role="tab"
                                aria-selected={viewMode === 'byAccount'}
                                onClick={() => handleViewModeChange('byAccount')}
                                className={cn(
                                    'text-[0.6875rem] font-bold px-2.5 py-1 rounded-md transition-colors',
                                    viewMode === 'byAccount'
                                        ? 'bg-foreground text-background'
                                        : 'text-muted-foreground hover:text-foreground',
                                )}
                            >
                                {language === 'ko' ? '계좌별' : 'By account'}
                            </button>
                            <button
                                type="button"
                                role="tab"
                                aria-selected={viewMode === 'unified'}
                                onClick={() => handleViewModeChange('unified')}
                                className={cn(
                                    'text-[0.6875rem] font-bold px-2.5 py-1 rounded-md transition-colors',
                                    viewMode === 'unified'
                                        ? 'bg-foreground text-background'
                                        : 'text-muted-foreground hover:text-foreground',
                                )}
                            >
                                {language === 'ko' ? '통합' : 'Unified'}
                            </button>
                        </div>
                        <div className="flex items-center gap-2 flex-wrap justify-end">
                            <SortToggle
                                active={sortKey === 'currentValue'}
                                dir={sortDir}
                                label={language === 'ko' ? '평가금' : 'Value'}
                                onClick={() => handleSort('currentValue')}
                            />
                            <SortToggle
                                active={sortKey === 'totalCost'}
                                dir={sortDir}
                                label={language === 'ko' ? '매입금' : 'Cost'}
                                onClick={() => handleSort('totalCost')}
                            />
                            <SortToggle
                                active={sortKey === 'profit'}
                                dir={sortDir}
                                label={language === 'ko' ? '수익금' : 'P/L'}
                                onClick={() => handleSort('profit')}
                            />
                        </div>
                    </div>
                ) : (
                    <div className="flex items-center gap-2 flex-wrap justify-end">
                        <SortToggle
                            active={sortKey === 'currentValue'}
                            dir={sortDir}
                            label={language === 'ko' ? '평가금' : 'Value'}
                            onClick={() => handleSort('currentValue')}
                        />
                        <SortToggle
                            active={sortKey === 'totalCost'}
                            dir={sortDir}
                            label={language === 'ko' ? '매입금' : 'Cost'}
                            onClick={() => handleSort('totalCost')}
                        />
                        <SortToggle
                            active={sortKey === 'profit'}
                            dir={sortDir}
                            label={language === 'ko' ? '수익금' : 'P/L'}
                            onClick={() => handleSort('profit')}
                        />
                    </div>
                )}
            </div>

            {/* 계좌 탭 필터 — 계좌별 모드에서만 노출, 다중 계좌 한정 */}
            {isMultiAccount && viewMode === 'byAccount' && (
                <div className="px-6 pb-3">
                    <div
                        role="tablist"
                        aria-label={language === 'ko' ? '계좌 필터' : 'Account filter'}
                        className="flex gap-1 overflow-x-auto pb-1 justify-start"
                        style={{ scrollbarWidth: 'none', msOverflowStyle: 'none' }}
                    >
                        <button
                            type="button"
                            role="tab"
                            aria-selected={accountFilter === 'all'}
                            onClick={() => handleAccountFilterChange('all')}
                            className={cn(
                                'shrink-0 text-[0.75rem] font-semibold px-3 py-1.5 rounded-full transition-colors',
                                accountFilter === 'all'
                                    ? 'bg-foreground text-background'
                                    : 'bg-secondary text-muted-foreground hover:text-foreground',
                            )}
                        >
                            {language === 'ko' ? '전체' : 'All'}
                            <span className="ml-1 numeric opacity-60">{holdings.length}</span>
                        </button>
                        {accounts.map(a => (
                            <button
                                key={a.id}
                                type="button"
                                role="tab"
                                aria-selected={accountFilter === a.id}
                                onClick={() => handleAccountFilterChange(a.id)}
                                className={cn(
                                    'shrink-0 text-[0.75rem] font-semibold px-3 py-1.5 rounded-full transition-colors',
                                    accountFilter === a.id
                                        ? 'bg-foreground text-background'
                                        : 'bg-secondary text-muted-foreground hover:text-foreground',
                                )}
                            >
                                {a.name}
                                <span className="ml-1 numeric opacity-60">{accountCounts.get(a.id) ?? 0}</span>
                            </button>
                        ))}
                    </div>
                </div>
            )}

            {/* Holdings list.
                pb-44 : 두 FAB(종목 추가 + AI 어시스턴트) + gap + safe-area 만큼의 spacer.
                pb-28 이었으나 마지막 카드 우측이 FAB 와 시각적으로 겹쳐 보이던 문제 회피. */}
            <div className="px-4 pb-44 space-y-1.5">
                {holdingsWithWeight.length === 0 ? (
                    <div className="py-12 text-center">
                        <div className="text-sm text-muted-foreground">
                            {t('holdingsEmpty')}
                        </div>
                    </div>
                ) : isMultiAccount && viewMode === 'byAccount' ? (
                    // 계좌별 모드 — 계좌 단위 sticky header + 그 아래 카드들.
                    // accounts 정의 순서를 따름 (BrokerageAccount 의 createdAt 순). 미배정(accountId=null) row 는 끝에.
                    (() => {
                        const groups = new Map<string | null, typeof holdingsWithWeight>()
                        for (const h of holdingsWithWeight) {
                            const key = h.accountId ?? null
                            const list = groups.get(key) ?? []
                            list.push(h)
                            groups.set(key, list)
                        }
                        const ordered: Array<{ accountId: string | null; name: string; rows: typeof holdingsWithWeight }> = []
                        for (const a of accounts) {
                            const rows = groups.get(a.id)
                            if (rows && rows.length > 0) {
                                ordered.push({ accountId: a.id, name: a.name, rows })
                            }
                        }
                        const orphan = groups.get(null)
                        if (orphan && orphan.length > 0) {
                            ordered.push({
                                accountId: null,
                                name: language === 'ko' ? '미지정 계좌' : 'Unassigned',
                                rows: orphan,
                            })
                        }
                        // 계좌 탭 필터 적용 — 'all' 이 아니면 해당 계좌 그룹만
                        const visible = accountFilter === 'all'
                            ? ordered
                            : ordered.filter(g => g.accountId === accountFilter)
                        return visible.map(group => {
                            // 계좌 합계 (KRW 환산 기준):
                            //   - 평가금 = sum(currentValue * 현재환율 if USD else currentValue)
                            //   - 매입금 = sum(totalCost * 매입환율 if USD else totalCost)
                            //   - 수익금 = 평가금 - 매입금
                            let groupValueKrw = 0
                            let groupCostKrw = 0
                            let groupOldestPriceTime: string | null = null
                            const groupMarketSet = new Set<Market>()
                            for (const r of group.rows) {
                                const buyRate = r.currency === 'USD'
                                    ? (r.purchaseRate && r.purchaseRate !== 1 ? r.purchaseRate : exRate)
                                    : 1
                                groupValueKrw += r.currency === 'USD' ? r.currentValue * exRate : r.currentValue
                                groupCostKrw += r.currency === 'USD' ? r.totalCost * buyRate : r.totalCost
                                if (r.priceUpdatedAt && (!groupOldestPriceTime || new Date(r.priceUpdatedAt) < new Date(groupOldestPriceTime))) {
                                    groupOldestPriceTime = r.priceUpdatedAt
                                }
                                const nm = normalizeMarket(r.market)
                                if (nm) groupMarketSet.add(nm)
                            }
                            const groupMarkets = Array.from(groupMarketSet)
                            const groupProfitKrw = groupValueKrw - groupCostKrw
                            const groupValueDisplay = baseCurrency === 'KRW' ? groupValueKrw : groupValueKrw / exRate
                            const groupCostDisplay = baseCurrency === 'KRW' ? groupCostKrw : groupCostKrw / exRate
                            const groupProfitDisplay = baseCurrency === 'KRW' ? groupProfitKrw : groupProfitKrw / exRate
                            const isProfit = groupProfitKrw >= 0
                            return (
                                <div key={group.accountId ?? '__orphan'} className="space-y-1.5">
                                    {/* Sticky 계좌 헤더 — 종목명(좌) + 평가/매입/수익 3행(우) */}
                                    <div className="sticky top-0 z-10 bg-background/95 backdrop-blur-sm flex items-start justify-between gap-2 py-2 px-1 border-b border-border">
                                        <div className="flex flex-col gap-0 truncate pt-0.5 min-w-0">
                                            <span className="eyebrow truncate">{group.name} · {group.rows.length}</span>
                                            <PriceUpdatedFootnote iso={groupOldestPriceTime} language={language} markets={groupMarkets} />
                                        </div>
                                        <div className="flex flex-col items-end gap-0 shrink-0 leading-tight">
                                            <div className="flex items-baseline gap-1">
                                                <span className="text-[0.625rem] text-muted-foreground tracking-wide">
                                                    {language === 'ko' ? '평가' : 'Value'}
                                                </span>
                                                <span className="text-[0.75rem] font-bold numeric text-foreground">
                                                    {formatCurrency(groupValueDisplay, baseCurrency)}
                                                </span>
                                            </div>
                                            <div className="flex items-baseline gap-1">
                                                <span className="text-[0.625rem] text-muted-foreground tracking-wide">
                                                    {language === 'ko' ? '매입' : 'Cost'}
                                                </span>
                                                <span className="text-[0.625rem] numeric text-muted-foreground">
                                                    {formatCurrency(groupCostDisplay, baseCurrency)}
                                                </span>
                                            </div>
                                            <div className={cn(
                                                'flex items-baseline gap-1',
                                                isProfit ? 'text-profit' : 'text-loss',
                                            )}>
                                                <span className="text-[0.625rem] tracking-wide opacity-80">
                                                    {language === 'ko' ? '수익' : 'P/L'}
                                                </span>
                                                <span className="text-[0.625rem] font-bold numeric">
                                                    {isProfit ? '+' : ''}{formatCurrency(groupProfitDisplay, baseCurrency)}
                                                </span>
                                            </div>
                                        </div>
                                    </div>
                                    <div className="space-y-1.5">
                                        {group.rows.map(h => renderHoldingCard(h))}
                                    </div>
                                </div>
                            )
                        })
                    })()
                ) : (
                    // 통합 모드 또는 단일 계좌 — 합계 헤더 + 평탄한 카드 리스트
                    // 계좌별 모드의 그룹 헤더와 동일 디자인 (라벨 "전체"/"Total")
                    (() => {
                        // 합계 헤더 '평가' 는 보유 종목만 합산 (예수금 제외) — 매입/수익과 의미 일치.
                        // 도넛 옆 '총 자산' 은 별개로 예수금 포함된 totalValue 를 그대로 사용.
                        const totalStockValueDisplay = convert(currentSummary.totalValue - currentSummary.cashBalance)
                        const totalCostDisplay = convert(currentSummary.totalCost)
                        const totalProfitDisplay = convert(currentSummary.totalProfit)
                        const isProfit = currentSummary.totalProfit >= 0
                        // 전체 종목 중 가장 오래된 주가 갱신 시점 — 시장 개장 중 + stale 일 때만 안내
                        let oldestPriceTime: string | null = null
                        const allMarketSet = new Set<Market>()
                        for (const h of holdings) {
                            if (h.priceUpdatedAt && (!oldestPriceTime || new Date(h.priceUpdatedAt) < new Date(oldestPriceTime))) {
                                oldestPriceTime = h.priceUpdatedAt
                            }
                            const nm = normalizeMarket(h.market)
                            if (nm) allMarketSet.add(nm)
                        }
                        const allMarkets = Array.from(allMarketSet)
                        return (
                            <>
                                <div className="sticky top-0 z-10 bg-background/95 backdrop-blur-sm flex items-start justify-between gap-2 py-2 px-1 border-b border-border">
                                    <div className="flex flex-col gap-0 truncate pt-0.5 min-w-0">
                                        <span className="eyebrow truncate">
                                            {language === 'ko' ? '전체' : 'Total'}
                                        </span>
                                        <PriceUpdatedFootnote iso={oldestPriceTime} language={language} markets={allMarkets} />
                                    </div>
                                    <div className="flex flex-col items-end gap-0 shrink-0 leading-tight">
                                        <div className="flex items-baseline gap-1">
                                            <span className="text-[0.625rem] text-muted-foreground tracking-wide">
                                                {language === 'ko' ? '평가' : 'Value'}
                                            </span>
                                            <span className="text-[0.75rem] font-bold numeric text-foreground">
                                                {formatCurrency(totalStockValueDisplay, baseCurrency)}
                                            </span>
                                        </div>
                                        <div className="flex items-baseline gap-1">
                                            <span className="text-[0.625rem] text-muted-foreground tracking-wide">
                                                {language === 'ko' ? '매입' : 'Cost'}
                                            </span>
                                            <span className="text-[0.625rem] numeric text-muted-foreground">
                                                {formatCurrency(totalCostDisplay, baseCurrency)}
                                            </span>
                                        </div>
                                        <div className={cn(
                                            'flex items-baseline gap-1',
                                            isProfit ? 'text-profit' : 'text-loss',
                                        )}>
                                            <span className="text-[0.625rem] tracking-wide opacity-80">
                                                {language === 'ko' ? '수익' : 'P/L'}
                                            </span>
                                            <span className="text-[0.625rem] font-bold numeric">
                                                {isProfit ? '+' : ''}{formatCurrency(totalProfitDisplay, baseCurrency)}
                                            </span>
                                        </div>
                                    </div>
                                </div>
                                {holdingsWithWeight.map(h => renderHoldingCard(h))}
                            </>
                        )
                    })()
                )}
            </div>

            {mounted && createPortal(
                <AddHoldingFloating
                    open={showAdd}
                    onOpenChange={handleDrawerChange}
                    newStock={newStock}
                    setNewStock={handleStockSelect}
                    newQty={newQty}
                    setNewQty={setNewQty}
                    newPrice={newPrice}
                    setNewPrice={setNewPrice}
                    newPurchaseRate={newPurchaseRate}
                    setNewPurchaseRate={setNewPurchaseRate}
                    adding={adding || isRefreshing}
                    handleAdd={handleAdd}
                    existingHolding={existingHolding}
                    addMode={addMode}
                    setAddMode={setAddMode}
                    accounts={accounts}
                    accountId={newAccountId}
                    setAccountId={setNewAccountId}
                    t={t}
                    language={language}
                />,
                document.body,
            )}
            {/* 종목 삭제 확인 — native confirm() 대체. 계좌 삭제 다이얼로그와 일관성 */}
            <ConfirmDialog
                open={!!deleteTargetId}
                onOpenChange={(next) => { if (!next) setDeleteTargetId(null) }}
                title={language === 'ko' ? '종목 삭제' : 'Delete holding'}
                description={
                    deleteTargetHolding
                        ? language === 'ko'
                            ? `"${deleteTargetHolding.stockName}"을(를) 삭제하시겠습니까?`
                            : `Delete "${deleteTargetHolding.stockName}"?`
                        : language === 'ko'
                            ? '이 종목을 삭제하시겠습니까?'
                            : 'Delete this holding?'
                }
                confirmLabel={language === 'ko' ? '삭제' : 'Delete'}
                cancelLabel={language === 'ko' ? '취소' : 'Cancel'}
                variant="destructive"
                onConfirm={performDelete}
            />
            <TransferHoldingDialog
                open={!!transferTargetId}
                onOpenChange={(next) => { if (!next) setTransferTargetId(null) }}
                holding={transferTargetHolding}
                accounts={accounts}
                onTransferred={refresh}
                language={language}
            />
            <EditHoldingDialog
                open={!!editTargetId}
                onOpenChange={(next) => { if (!next) setEditTargetId(null) }}
                holding={editTargetHolding}
                holdings={holdings}
                exRate={exRate}
                onSaved={refresh}
                t={t}
                language={language}
            />
        </div>
    )
}

interface AddHoldingFloatingProps {
    open: boolean
    onOpenChange: (next: boolean) => void
    newStock: any
    setNewStock: (s: any) => void
    newQty: string
    setNewQty: (s: string) => void
    newPrice: string
    setNewPrice: (s: string) => void
    newPurchaseRate: string
    setNewPurchaseRate: (s: string) => void
    adding: boolean
    handleAdd: () => void
    existingHolding: Holding | null
    addMode: 'merge' | 'overwrite'
    setAddMode: (m: 'merge' | 'overwrite') => void
    accounts: BrokerageAccountOption[]
    accountId: string | null
    setAccountId: (id: string) => void
    t: (key: any) => string
    language: 'ko' | 'en'
}

function AddHoldingFloating({
    open, onOpenChange,
    newStock, setNewStock,
    newQty, setNewQty,
    newPrice, setNewPrice,
    newPurchaseRate, setNewPurchaseRate,
    adding, handleAdd,
    existingHolding, addMode, setAddMode,
    accounts, accountId, setAccountId,
    t, language,
}: AddHoldingFloatingProps) {
    const isKR = newStock?.market === 'KOSPI' || newStock?.market === 'KOSDAQ'
    const isUSD = !!newStock && !isKR
    const pricePrefix = newStock ? (isKR ? '₩' : '$') : undefined
    const qtySuffix = language === 'ko' ? '주' : 'shr'

    return (
        <>
            {/* FAB — AI chat 위쪽에 위치 (탭바+gap+AiChat 높이+gap) */}
            <button
                type="button"
                onClick={() => onOpenChange(true)}
                aria-label={language === 'ko' ? '종목 추가' : 'Add holding'}
                className="fixed right-4 z-40 w-12 h-12 rounded-full bg-primary text-primary-foreground shadow-lg flex items-center justify-center hover:bg-primary/90 active:scale-95 transition-all duration-150"
                style={{
                    bottom: 'calc(64px + 12px + var(--safe-bottom, 0px))',
                }}
            >
                <Plus className="w-5 h-5" strokeWidth={2.5} />
            </button>

            <Dialog open={open} onOpenChange={onOpenChange}>
                {/* grid-cols-[minmax(0,1fr)]: shadcn DialogContent 의 기본 `grid` 가
                    minmax(auto, 1fr) 트랙이라 자식 콘텐츠(긴 영문 종목명)가
                    트랙을 늘려 Dialog 가 viewport 폭을 넘어 잘리는 사고 방지.
                    overflow-x-hidden 은 만일을 대비한 안전망. */}
                <DialogContent className="sm:max-w-[420px] grid-cols-[minmax(0,1fr)] overflow-x-hidden">
                    <DialogHeader>
                        <DialogTitle>{language === 'ko' ? '종목 추가' : 'Add holding'}</DialogTitle>
                        <DialogDescription className="sr-only">
                            {language === 'ko' ? '검색하여 보유 종목을 추가합니다.' : 'Search and add a holding.'}
                        </DialogDescription>
                    </DialogHeader>
                    <div className="space-y-2.5">
                        <StockSearchCombobox
                            value={newStock?.stockName || ''}
                            onSelect={(s: any) => setNewStock(s)}
                            disabled={adding}
                            // Radix Dialog 안에서 Popover/Drawer Portal 을 만들면
                            // 외부 Dialog 의 react-remove-scroll 이 결과 리스트의
                            // wheel/touch 를 가로채 스크롤이 막힌다 (Radix #1159 / Vaul #366).
                            // 인라인 모드로 강제하여 한 단계 modal 만 사용한다.
                            inline
                        />
                        {/* 계좌 셀렉터 — 단일 계좌 사용자에게는 자동으로 숨김 (AccountSelector 자체 처리).
                            기본값은 드로어 오픈 시 부모가 현재 보고 있는 계좌로 seed. */}
                        <AccountSelector
                            accounts={accounts}
                            value={accountId}
                            onChange={setAccountId}
                            disabled={adding}
                            label={language === 'ko' ? '계좌' : 'Account'}
                        />
                        {existingHolding && (
                            <div className="bg-accent-soft rounded-xl p-3 space-y-2.5">
                                <div className="text-[0.6875rem] text-muted-foreground leading-snug">
                                    {language === 'ko' ? (
                                        <>
                                            이미 보유 중인 종목입니다 — <span className="numeric font-semibold text-foreground">{formatNumber(existingHolding.quantity)}{qtySuffix}</span>
                                            {' · '}
                                            {language === 'ko' ? '평단' : 'Avg'} <span className="numeric font-semibold text-foreground">{(existingHolding.currency === 'KRW' ? '₩' : '$') + formatNumber(existingHolding.averagePrice)}</span>
                                        </>
                                    ) : (
                                        <>
                                            You already hold this stock — <span className="numeric font-semibold text-foreground">{formatNumber(existingHolding.quantity)} shr</span>
                                            {' · '}
                                            Avg <span className="numeric font-semibold text-foreground">{(existingHolding.currency === 'KRW' ? '₩' : '$') + formatNumber(existingHolding.averagePrice)}</span>
                                        </>
                                    )}
                                </div>
                                <div className="grid grid-cols-2 gap-1.5">
                                    <button
                                        type="button"
                                        onClick={() => setAddMode('merge')}
                                        disabled={adding}
                                        className={cn(
                                            'py-2 text-[0.75rem] font-bold rounded-lg transition-colors',
                                            addMode === 'merge'
                                                ? 'bg-accent-soft text-primary'
                                                : 'bg-secondary text-muted-foreground hover:text-foreground',
                                        )}
                                    >
                                        {language === 'ko' ? '물타기 (평단 합산)' : 'Average down (merge)'}
                                    </button>
                                    <button
                                        type="button"
                                        onClick={() => setAddMode('overwrite')}
                                        disabled={adding}
                                        className={cn(
                                            'py-2 text-[0.75rem] font-bold rounded-lg transition-colors',
                                            addMode === 'overwrite'
                                                ? 'bg-accent-soft text-primary'
                                                : 'bg-secondary text-muted-foreground hover:text-foreground',
                                        )}
                                    >
                                        {language === 'ko' ? '덮어쓰기' : 'Overwrite'}
                                    </button>
                                </div>
                                <div className="text-[0.65625rem] text-muted-foreground leading-snug">
                                    {addMode === 'merge'
                                        ? (language === 'ko' ? '입력한 수량을 더하고 평단가는 가중평균으로 계산됩니다.' : 'Quantity is added; average price is recalculated as a weighted mean.')
                                        : (language === 'ko' ? '기존 보유분을 입력값으로 교체합니다.' : 'Existing holding is replaced with the new values.')}
                                </div>
                            </div>
                        )}
                        <div className="grid grid-cols-2 gap-2">
                            <FormattedNumberInput
                                label={t('quantity')}
                                suffix={qtySuffix}
                                value={newQty}
                                onChange={setNewQty}
                                disabled={adding}
                            />
                            <FormattedNumberInput
                                label={t('averagePrice')}
                                prefix={pricePrefix}
                                value={newPrice}
                                onChange={setNewPrice}
                                disabled={adding}
                            />
                        </div>
                        {isUSD && (
                            <FormattedNumberInput
                                label={language === 'ko' ? '매입환율 (₩/$)' : 'Buy rate (KRW/USD)'}
                                value={newPurchaseRate}
                                onChange={setNewPurchaseRate}
                                disabled={adding}
                            />
                        )}
                        <button
                            type="button"
                            onClick={handleAdd}
                            disabled={!newStock || !newQty || !newPrice || adding}
                            className="w-full bg-primary text-primary-foreground py-3 text-sm font-bold disabled:opacity-50 hover:opacity-90 rounded-xl active:scale-[0.98] transition-all"
                        >
                            {adding
                                ? t('addingProgress')
                                : existingHolding
                                    ? (addMode === 'merge'
                                        ? (language === 'ko' ? '물타기' : 'Average down')
                                        : (language === 'ko' ? '덮어쓰기' : 'Overwrite'))
                                    : t('add')}
                        </button>
                    </div>
                </DialogContent>
            </Dialog>
        </>
    )
}


interface EditHoldingDialogProps {
    open: boolean
    onOpenChange: (next: boolean) => void
    holding: Holding | null
    holdings: Holding[]
    exRate: number
    onSaved: () => void | Promise<void>
    t: (key: any) => string
    language: 'ko' | 'en'
}

// 종목 수정 다이얼로그 — 추가 다이얼로그(AddHoldingFloating)와 같은 검색·물타기 UI를 쓰되
// FAB/계좌 셀렉터는 없다. 종목 검색으로 ticker 자체를 바꿀 수 있고, 바꾼 종목이 같은 계좌에
// 이미 있으면 물타기/덮어쓰기로 합친다 (실제 합치기는 PATCH /api/holdings/[id] 가 처리).
function EditHoldingDialog({
    open, onOpenChange, holding, holdings, exRate, onSaved, t, language,
}: EditHoldingDialogProps) {
    const [selectedStock, setSelectedStock] = useState<any>(null)
    const [qty, setQty] = useState('')
    const [price, setPrice] = useState('')
    const [purchaseRate, setPurchaseRate] = useState('')
    const [mode, setMode] = useState<'merge' | 'overwrite'>('merge')
    const [saving, setSaving] = useState(false)

    // 다이얼로그 오픈 시 현재 보유 종목 값으로 폼 seed
    useEffect(() => {
        if (open && holding) {
            setSelectedStock({
                stockCode: holding.stockCode,
                stockName: holding.stockName,
                market: holding.market,
            })
            setQty(holding.quantity.toString())
            setPrice(holding.averagePrice.toString())
            setPurchaseRate(holding.purchaseRate && holding.purchaseRate > 0 ? holding.purchaseRate.toString() : '')
            setMode('merge')
        }
    }, [open, holding])

    const isKR = selectedStock?.market === 'KOSPI' || selectedStock?.market === 'KOSDAQ'
    const isUSD = !!selectedStock && !isKR
    const pricePrefix = selectedStock ? (isKR ? '₩' : '$') : undefined
    const qtySuffix = language === 'ko' ? '주' : 'shr'

    const stockChanged = !!selectedStock && !!holding && selectedStock.stockCode !== holding.stockCode

    // 새로 고른 종목이 같은 계좌의 다른 보유분과 충돌하는지 (자기 자신 제외)
    const conflictHolding = useMemo(() => {
        if (!stockChanged || !selectedStock || !holding) return null
        return holdings.find(h =>
            h.id !== holding.id &&
            h.stockCode === selectedStock.stockCode &&
            (h.accountId ?? null) === (holding.accountId ?? null)
        ) ?? null
    }, [stockChanged, selectedStock, holding, holdings])

    const handleSelect = (s: any) => {
        setSelectedStock(s)
        setMode('merge')
        // USD 종목으로 바뀌면 매입환율이 비어있을 때 현재 환율로 채움
        const isUsd = s?.market && s.market !== 'KOSPI' && s.market !== 'KOSDAQ'
        if (isUsd) {
            setPurchaseRate(prev => (prev && parseFloat(prev.replace(/,/g, '')) > 0) ? prev : (exRate ? exRate.toFixed(2) : ''))
        }
    }

    const handleSave = async () => {
        if (!holding || !selectedStock || saving) return
        const q = parseInt(qty.replace(/,/g, ''))
        const p = parseFloat(price.replace(/,/g, ''))
        if (!q || !p) return
        setSaving(true)
        try {
            const pr = purchaseRate ? parseFloat(purchaseRate.replace(/,/g, '')) : undefined
            const res = await holdingsApi.update(holding.id, {
                quantity: q,
                averagePrice: p,
                ...(stockChanged && { stockCode: selectedStock.stockCode }),
                ...(stockChanged && conflictHolding && { mode }),
                ...(isUSD && pr && pr > 0 && { purchaseRate: pr }),
            })
            if (res.success) {
                onOpenChange(false)
                await onSaved()
            } else {
                toast.error(res.error?.message || t('genericUpdateFailed'))
            }
        } catch {
            toast.error(t('networkError'))
        } finally {
            setSaving(false)
        }
    }

    return (
        <Dialog open={open} onOpenChange={onOpenChange}>
            <DialogContent className="sm:max-w-[420px] grid-cols-[minmax(0,1fr)] overflow-x-hidden">
                <DialogHeader>
                    <DialogTitle>{language === 'ko' ? '종목 수정' : 'Edit holding'}</DialogTitle>
                    <DialogDescription className="sr-only">
                        {language === 'ko' ? '종목을 다시 검색해 바꾸거나 수량·매입가를 수정합니다.' : 'Re-search the stock or edit quantity and average price.'}
                    </DialogDescription>
                </DialogHeader>
                <div className="space-y-2.5">
                    <StockSearchCombobox
                        value={selectedStock?.stockName || ''}
                        onSelect={handleSelect}
                        disabled={saving}
                        inline
                    />
                    {conflictHolding && (
                        <div className="bg-accent-soft rounded-xl p-3 space-y-2.5">
                            <div className="text-[0.6875rem] text-muted-foreground leading-snug">
                                {language === 'ko' ? (
                                    <>
                                        이미 이 계좌에 보유 중인 종목입니다 — <span className="numeric font-semibold text-foreground">{formatNumber(conflictHolding.quantity)}{qtySuffix}</span>
                                        {' · '}평단 <span className="numeric font-semibold text-foreground">{(conflictHolding.currency === 'KRW' ? '₩' : '$') + formatNumber(conflictHolding.averagePrice)}</span>
                                    </>
                                ) : (
                                    <>
                                        You already hold this stock in this account — <span className="numeric font-semibold text-foreground">{formatNumber(conflictHolding.quantity)} shr</span>
                                        {' · '}Avg <span className="numeric font-semibold text-foreground">{(conflictHolding.currency === 'KRW' ? '₩' : '$') + formatNumber(conflictHolding.averagePrice)}</span>
                                    </>
                                )}
                            </div>
                            <div className="grid grid-cols-2 gap-1.5">
                                <button
                                    type="button"
                                    onClick={() => setMode('merge')}
                                    disabled={saving}
                                    className={cn(
                                        'py-2 text-[0.75rem] font-bold rounded-lg transition-colors',
                                        mode === 'merge'
                                            ? 'bg-accent-soft text-primary'
                                            : 'bg-secondary text-muted-foreground hover:text-foreground',
                                    )}
                                >
                                    {language === 'ko' ? '물타기 (평단 합산)' : 'Average down (merge)'}
                                </button>
                                <button
                                    type="button"
                                    onClick={() => setMode('overwrite')}
                                    disabled={saving}
                                    className={cn(
                                        'py-2 text-[0.75rem] font-bold rounded-lg transition-colors',
                                        mode === 'overwrite'
                                            ? 'bg-accent-soft text-primary'
                                            : 'bg-secondary text-muted-foreground hover:text-foreground',
                                    )}
                                >
                                    {language === 'ko' ? '덮어쓰기' : 'Overwrite'}
                                </button>
                            </div>
                            <div className="text-[0.65625rem] text-muted-foreground leading-snug">
                                {mode === 'merge'
                                    ? (language === 'ko' ? '입력한 수량을 기존 보유분에 더하고 평단가는 가중평균으로 계산됩니다. 수정 중인 항목은 합쳐지며 사라집니다.' : 'Quantity is added to the existing holding; average price is recalculated. The edited entry is merged and removed.')
                                    : (language === 'ko' ? '기존 보유분을 입력값으로 교체합니다. 수정 중인 항목은 사라집니다.' : 'The existing holding is replaced with these values. The edited entry is removed.')}
                            </div>
                        </div>
                    )}
                    <div className="grid grid-cols-2 gap-2">
                        <FormattedNumberInput
                            label={t('quantity')}
                            suffix={qtySuffix}
                            value={qty}
                            onChange={setQty}
                            disabled={saving}
                        />
                        <FormattedNumberInput
                            label={t('averagePrice')}
                            prefix={pricePrefix}
                            value={price}
                            onChange={setPrice}
                            disabled={saving}
                        />
                    </div>
                    {isUSD && (
                        <FormattedNumberInput
                            label={language === 'ko' ? '매입환율 (₩/$)' : 'Buy rate (KRW/USD)'}
                            value={purchaseRate}
                            onChange={setPurchaseRate}
                            disabled={saving}
                        />
                    )}
                    <button
                        type="button"
                        onClick={handleSave}
                        disabled={!selectedStock || !qty || !price || saving}
                        className="w-full bg-primary text-primary-foreground py-3 text-sm font-bold disabled:opacity-50 hover:opacity-90 rounded-xl active:scale-[0.98] transition-all inline-flex items-center justify-center gap-2"
                    >
                        {saving && <Loader2 className="w-4 h-4 animate-spin" />}
                        {stockChanged && conflictHolding
                            ? (mode === 'merge'
                                ? (language === 'ko' ? '물타기로 저장' : 'Merge & save')
                                : (language === 'ko' ? '덮어쓰기로 저장' : 'Overwrite & save'))
                            : t('save')}
                    </button>
                </div>
            </DialogContent>
        </Dialog>
    )
}


function SortToggle({
    active, dir, label, onClick,
}: {
    active: boolean
    dir: SortDir
    label: string
    onClick: () => void
}) {
    // 정렬 키 선택 + 방향 표시. 활성 시 dir(asc/desc) 정보를 스크린리더에도 전달.
    const ariaLabel = active
        ? `${label} 기준 ${dir === 'desc' ? '내림차순' : '오름차순'} 정렬됨`
        : `${label} 기준 정렬`
    return (
        <button
            type="button"
            aria-pressed={active}
            aria-label={ariaLabel}
            onClick={onClick}
            className={cn(
                'text-[0.6875rem] font-bold tracking-wide px-2 py-1 inline-flex items-center gap-0.5 transition-colors',
                active ? 'text-foreground' : 'text-muted-foreground hover:text-foreground',
            )}
        >
            {label}
            {active && (dir === 'desc'
                ? <ArrowDown className="w-3 h-3" aria-hidden />
                : <ArrowUp className="w-3 h-3" aria-hidden />
            )}
        </button>
    )
}
