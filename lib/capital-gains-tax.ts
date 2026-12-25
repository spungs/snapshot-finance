import Decimal from 'decimal.js'

// 해외주식 양도소득세 추정 — 연 250만원 기본공제 후 22%(소득세 20% + 지방소득세 2%).
// 국내주식·기타 소득 합산, 손실 상계 등은 반영하지 않으므로 실제 세액과 다를 수 있는 추정치다.
export const CAPITAL_GAINS_TAX_DEDUCTION_KRW = 2_500_000
export const CAPITAL_GAINS_TAX_RATE = 0.22

export interface CapitalGainsTaxRecordData {
    year: number
    realizedGainKrw: number
    note?: string | null
}

export interface CapitalGainsTaxSummary extends CapitalGainsTaxRecordData {
    estimatedTaxKrw: number
}

/** 실현차익(원화) → 예상 세액(원화). 공제 이하이면 0. */
export function estimateCapitalGainsTaxKrw(realizedGainKrw: number): number {
    const taxable = new Decimal(realizedGainKrw).minus(CAPITAL_GAINS_TAX_DEDUCTION_KRW)
    if (taxable.lte(0)) return 0
    return taxable.times(CAPITAL_GAINS_TAX_RATE).toDecimalPlaces(0).toNumber()
}

export function toCapitalGainsTaxSummary(record: CapitalGainsTaxRecordData): CapitalGainsTaxSummary {
    return {
        year: record.year,
        realizedGainKrw: record.realizedGainKrw,
        note: record.note ?? null,
        estimatedTaxKrw: estimateCapitalGainsTaxKrw(record.realizedGainKrw),
    }
}
