'use client'

import React, { useEffect, useMemo, useState, useTransition } from 'react'
import { Button } from '@/components/ui/button'
import {
    Dialog,
    DialogContent,
    DialogHeader,
    DialogTitle,
    DialogTrigger,
    DialogFooter,
    DialogClose,
} from '@/components/ui/dialog'
import { FormattedNumberInput } from '@/components/ui/formatted-number-input'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { upsertCapitalGainsTaxRecord } from '@/app/actions'
import { toast } from 'sonner'
import { useRouter } from 'next/navigation'
import { Edit2, Loader2 } from 'lucide-react'
import { useLanguage } from '@/lib/i18n/context'
import { formatCurrency } from '@/lib/utils/formatters'
import {
    estimateCapitalGainsTaxKrw,
    type CapitalGainsTaxSummary,
} from '@/lib/capital-gains-tax'

interface CapitalGainsTaxDialogProps {
    records: CapitalGainsTaxSummary[]
    trigger?: React.ReactNode
    children?: React.ReactNode
    onRefresh?: () => void
}

export function CapitalGainsTaxDialog({ records, trigger, children, onRefresh }: CapitalGainsTaxDialogProps) {
    const { t, language } = useLanguage()
    const [open, setOpen] = useState(false)
    const [year, setYear] = useState(String(new Date().getFullYear()))
    const [amount, setAmount] = useState('')
    const [loading, setLoading] = useState(false)
    const [isPending, startTransition] = useTransition()
    const router = useRouter()

    // 다이얼로그를 열면 올해 기록이 있으면 그 값으로, 없으면 빈 값으로 시작한다.
    useEffect(() => {
        if (!open) return
        const currentYear = new Date().getFullYear()
        setYear(String(currentYear))
        const existing = records.find(r => r.year === currentYear)
        setAmount(existing ? String(existing.realizedGainKrw) : '')
    }, [open, records])

    // 연도를 바꾸면 그 연도 기존 기록을 불러온다.
    const handleYearChange = (value: string) => {
        setYear(value)
        const parsed = Number(value)
        const existing = records.find(r => r.year === parsed)
        setAmount(existing ? String(existing.realizedGainKrw) : '')
    }

    const estimatedTax = useMemo(() => {
        const parsed = parseFloat(amount.replace(/,/g, ''))
        return Number.isFinite(parsed) ? estimateCapitalGainsTaxKrw(parsed) : null
    }, [amount])

    const handleSubmit = async (e: React.FormEvent) => {
        e.preventDefault()
        const parsedYear = Number(year)
        const parsedAmount = parseFloat(amount.replace(/,/g, ''))
        if (!Number.isInteger(parsedYear) || !Number.isFinite(parsedAmount)) {
            toast.error(t('invalidAmount'))
            return
        }
        setLoading(true)
        try {
            const result = await upsertCapitalGainsTaxRecord(parsedYear, parsedAmount)
            if (result.success) {
                toast.success(t('capitalGainsTaxUpdateSuccess'))
                setOpen(false)
                if (onRefresh) {
                    onRefresh()
                } else {
                    startTransition(() => {
                        router.refresh()
                    })
                }
            } else {
                toast.error(result.error || t('capitalGainsTaxUpdateFailed'))
            }
        } catch {
            toast.error(t('capitalGainsTaxUpdateFailed'))
        } finally {
            setLoading(false)
        }
    }

    const isBusy = loading || isPending

    return (
        <Dialog open={open} onOpenChange={setOpen}>
            <DialogTrigger asChild>
                {(trigger ?? children) && React.isValidElement(trigger ?? children) ? (
                    React.cloneElement((trigger ?? children) as React.ReactElement<{ disabled?: boolean }>, {
                        disabled: isBusy,
                    })
                ) : (
                    <Button variant="ghost" size="icon" className="h-4 w-4 text-muted-foreground hover:text-foreground" disabled={isBusy}>
                        {isBusy ? <Loader2 className="h-3 w-3 animate-spin" /> : <Edit2 className="h-3 w-3" />}
                    </Button>
                )}
            </DialogTrigger>
            <DialogContent className="sm:max-w-[425px]">
                <DialogHeader>
                    <DialogTitle>{t('capitalGainsTax')}</DialogTitle>
                </DialogHeader>
                <form onSubmit={handleSubmit} className="grid gap-4 py-4">
                    <div className="grid grid-cols-[110px_1fr] gap-3">
                        <div className="grid gap-2">
                            <Label htmlFor="tax-year">{t('capitalGainsTaxYear')}</Label>
                            <Input
                                id="tax-year"
                                type="number"
                                inputMode="numeric"
                                value={year}
                                onChange={(e) => handleYearChange(e.target.value)}
                            />
                        </div>
                        <div className="grid gap-2">
                            <Label htmlFor="realized-gain">
                                {t('realizedGain')} (KRW)
                            </Label>
                            <FormattedNumberInput
                                id="realized-gain"
                                value={amount}
                                onChange={(value) => setAmount(value)}
                                placeholder="0"
                            />
                        </div>
                    </div>
                    <div className="text-sm">
                        <span className="text-muted-foreground">{t('estimatedTax')}: </span>
                        <span className="font-semibold numeric">
                            {estimatedTax !== null ? formatCurrency(estimatedTax, 'KRW') : '-'}
                        </span>
                        <p className="mt-1 text-xs text-muted-foreground">
                            {t('capitalGainsTaxEstimateNote')}
                        </p>
                    </div>
                    <div className="grid gap-1">
                        <div className="text-xs font-bold text-muted-foreground">
                            {t('capitalGainsTaxHistory')}
                        </div>
                        {records.length === 0 ? (
                            <p className="text-sm text-muted-foreground">{t('capitalGainsTaxEmpty')}</p>
                        ) : (
                            records.map(r => (
                                <button
                                    key={r.year}
                                    type="button"
                                    onClick={() => handleYearChange(String(r.year))}
                                    className="flex items-center justify-between gap-2 text-sm py-1 text-left hover:bg-muted rounded px-1 -mx-1"
                                >
                                    <span className="numeric font-medium">
                                        {r.year}{language === 'ko' ? '년' : ''}
                                    </span>
                                    <span className="numeric text-muted-foreground">
                                        {t('realizedGain')} {formatCurrency(r.realizedGainKrw, 'KRW')}
                                    </span>
                                    <span className="numeric font-semibold">
                                        {formatCurrency(r.estimatedTaxKrw, 'KRW')}
                                    </span>
                                </button>
                            ))
                        )}
                    </div>
                    <DialogFooter>
                        <DialogClose asChild>
                            <Button type="button" variant="secondary">
                                {t('cancel')}
                            </Button>
                        </DialogClose>
                        <Button type="submit" disabled={isBusy}>
                            {isBusy ? t('saving') : t('confirm')}
                        </Button>
                    </DialogFooter>
                </form>
            </DialogContent>
        </Dialog>
    )
}
