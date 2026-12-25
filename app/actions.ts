'use server'

import { prisma } from '@/lib/prisma'
import { revalidatePath } from 'next/cache'
import { auth } from '@/lib/auth'
import { getPortfolioContext } from '@/lib/portfolio-context'
import { holdingService } from '@/lib/services/holding-service'
import { validateCashAmount, validateRealizedGainKrw, validateTaxYear } from '@/lib/validation/portfolio-input'

export async function toggleAutoSnapshot(enabled: boolean) {
    const session = await auth()
    if (!session?.user?.id) {
        return { success: false, error: 'Unauthorized' }
    }

    if (typeof enabled !== 'boolean') {
        return { success: false, error: 'Invalid input' }
    }

    try {
        await prisma.user.update({
            where: { id: session.user.id },
            data: { isAutoSnapshotEnabled: enabled },
        })
        revalidatePath('/dashboard')
        return { success: true }
    } catch (error) {
        console.error('Failed to toggle auto snapshot:', error)
        return { success: false, error: 'Failed to update settings' }
    }
}
// ... existing code ...
import { signOut, signIn } from '@/lib/auth'

import { cookies } from 'next/headers'

export async function logout() {
    const cookieStore = await cookies()
    cookieStore.getAll().forEach((cookie) => {
        if (cookie.name.includes('authjs') || cookie.name.includes('next-auth')) {
            cookieStore.delete(cookie.name)
        }
    })

    await signOut({ redirectTo: '/' })
}

export async function googleLogin() {
    // 동의는 OAuth 완료 후 /auth/consent 게이트에서 1회 수집한다 (User.agreedAt).
    await signIn('google', { redirectTo: '/dashboard' }, { prompt: 'login select_account' })
}

export async function updateTargetAsset(amount: number) {
    // 목표자산은 포트폴리오 데이터 → 관리 대상(portfolioUserId)에 반영
    const ctx = await getPortfolioContext()
    if (!ctx) {
        throw new Error("Unauthorized")
    }

    // 음수, NaN, Infinity, Decimal(15,2) 한도 초과 모두 차단
    const validated = validateCashAmount(amount)
    if (!validated.ok) {
        return { success: false, error: validated.error }
    }

    try {
        await prisma.user.update({
            where: { id: ctx.portfolioUserId },
            data: { targetAsset: validated.value },
        })
        await holdingService.invalidate(ctx.portfolioUserId)
        revalidatePath('/dashboard')
        return { success: true }
    } catch (error) {
        console.error('Failed to update target asset:', error)
        return { success: false, error: 'Failed to update target asset' }
    }
}

export async function upsertCapitalGainsTaxRecord(year: number, realizedGainKrw: number, note?: string) {
    // 양도소득세는 포트폴리오 데이터 → 관리 대상(portfolioUserId)에 반영
    const ctx = await getPortfolioContext()
    if (!ctx) {
        throw new Error("Unauthorized")
    }

    const validatedYear = validateTaxYear(year)
    if (!validatedYear.ok) {
        return { success: false, error: validatedYear.error }
    }
    const validatedGain = validateRealizedGainKrw(realizedGainKrw)
    if (!validatedGain.ok) {
        return { success: false, error: validatedGain.error }
    }
    const trimmedNote = typeof note === 'string' ? note.trim().slice(0, 200) : ''
    const noteValue = trimmedNote.length > 0 ? trimmedNote : null

    try {
        await prisma.capitalGainsTaxRecord.upsert({
            where: { userId_year: { userId: ctx.portfolioUserId, year: validatedYear.value } },
            create: {
                userId: ctx.portfolioUserId,
                year: validatedYear.value,
                realizedGainKrw: validatedGain.value,
                note: noteValue,
            },
            update: {
                realizedGainKrw: validatedGain.value,
                note: noteValue,
            },
        })
        await holdingService.invalidate(ctx.portfolioUserId)
        revalidatePath('/dashboard')
        return { success: true }
    } catch (error) {
        console.error('Failed to upsert capital gains tax record:', error)
        return { success: false, error: 'Failed to update capital gains tax record' }
    }
}
