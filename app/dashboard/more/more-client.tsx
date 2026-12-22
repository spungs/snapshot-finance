'use client'

import Link from 'next/link'
import { useLanguage } from '@/lib/i18n/context'
import type { TranslationKey } from '@/lib/i18n/translations'
import { ChevronRight, TrendingUp, Sparkle, Settings, Wallet, Users, Share2 } from 'lucide-react'
import { toast } from 'sonner'

interface MoreItem {
    href: string
    titleKey: TranslationKey
    descKey?: TranslationKey
    icon: React.ComponentType<{ className?: string; strokeWidth?: number }>
}

interface MoreGroup {
    labelKey: TranslationKey
    items: MoreItem[]
}

const GROUPS: MoreGroup[] = [
    {
        labelKey: 'moreGroupTools',
        items: [
            { href: '/dashboard/simulation', titleKey: 'moreSimulationTitle', descKey: 'moreSimulationDesc', icon: TrendingUp },
            { href: '/dashboard/what-if', titleKey: 'moreWhatIfTitle', descKey: 'moreWhatIfDesc', icon: Sparkle },
        ],
    },
    {
        labelKey: 'moreGroupAccount',
        items: [
            { href: '/dashboard/accounts', titleKey: 'moreAccountsTitle', descKey: 'moreAccountsDesc', icon: Wallet },
            { href: '/dashboard/settings', titleKey: 'tabSettings', icon: Settings },
        ],
    },
]

// 위임 grant 를 받은 사용자(나)에게만 — 시뮬레이션 그룹 다음에 끼운다.
const COMPARE_GROUP: MoreGroup = {
    labelKey: 'moreGroupShared',
    items: [
        { href: '/dashboard/compare', titleKey: 'moreCompareTitle', descKey: 'moreCompareDesc', icon: Users },
    ],
}

export function MoreClient({ showCompare }: { showCompare: boolean }) {
    const { t } = useLanguage()
    const groups = showCompare ? [GROUPS[0], COMPARE_GROUP, ...GROUPS.slice(1)] : GROUPS

    // 앱 주소(랜딩) 공유 — 모바일은 OS 공유 시트, 미지원 환경은 클립보드 복사.
    const shareApp = async () => {
        const url = `${window.location.origin}/`
        if (typeof navigator.share === 'function') {
            try {
                await navigator.share({ title: 'Snapshot', text: t('moreShareAppText'), url })
                return
            } catch (e) {
                // 사용자가 공유 시트를 닫은 경우는 조용히 종료
                if (e instanceof DOMException && e.name === 'AbortError') return
            }
        }
        try {
            await navigator.clipboard.writeText(url)
            toast.success(t('moreShareAppCopied'))
        } catch {
            toast.error(url)
        }
    }

    return (
        <div className="max-w-[480px] md:max-w-2xl mx-auto w-full">
            <section className="px-6 pt-3 pb-4">
                <h1 className="hero-serif text-[2rem] text-foreground">
                    {t('tabMore')}
                </h1>
            </section>

            {groups.map((group) => (
                <div key={group.labelKey} className="mb-6">
                    <div className="eyebrow px-6 mb-2">{t(group.labelKey)}</div>
                    <div className="mx-4 bg-card rounded-2xl">
                        {group.items.map((item, i) => {
                            const Icon = item.icon
                            return (
                                <Link
                                    key={item.href}
                                    href={item.href}
                                    className={`flex items-center gap-4 px-5 py-4 hover:bg-card-hover transition-colors min-h-[56px] ${i !== 0 ? 'border-t border-border' : ''}`}
                                >
                                    <div className="w-9 h-9 rounded-full bg-accent-soft flex items-center justify-center shrink-0">
                                        <Icon className="w-4 h-4 text-primary" strokeWidth={2} />
                                    </div>
                                    <div className="flex-1 min-w-0">
                                        <div className="font-serif text-[0.9375rem] font-semibold text-foreground">
                                            {t(item.titleKey)}
                                        </div>
                                        {item.descKey && (
                                            <div className="text-[0.6875rem] text-muted-foreground mt-0.5">
                                                {t(item.descKey)}
                                            </div>
                                        )}
                                    </div>
                                    <ChevronRight className="w-4 h-4 text-muted-foreground shrink-0" />
                                </Link>
                            )
                        })}
                    </div>
                </div>
            ))}

            <div className="mb-6">
                <div className="mx-4 bg-card rounded-2xl">
                    <button
                        type="button"
                        onClick={shareApp}
                        className="w-full text-left flex items-center gap-4 px-5 py-4 hover:bg-card-hover transition-colors min-h-[56px] rounded-2xl"
                    >
                        <div className="w-9 h-9 rounded-full bg-accent-soft flex items-center justify-center shrink-0">
                            <Share2 className="w-4 h-4 text-primary" strokeWidth={2} />
                        </div>
                        <div className="flex-1 min-w-0">
                            <div className="font-serif text-[0.9375rem] font-semibold text-foreground">
                                {t('moreShareAppTitle')}
                            </div>
                            <div className="text-[0.6875rem] text-muted-foreground mt-0.5">
                                {t('moreShareAppDesc')}
                            </div>
                        </div>
                        <ChevronRight className="w-4 h-4 text-muted-foreground shrink-0" />
                    </button>
                </div>
            </div>
        </div>
    )
}
