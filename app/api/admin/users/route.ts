import { NextRequest, NextResponse } from 'next/server'
import { prisma } from '@/lib/prisma'
import { requireActiveAdmin } from '@/lib/server-auth'
import { createNotification } from '@/lib/notifications'
import { addDays } from 'date-fns'
import { balanceAdjustmentEmail, investmentActivatedEmail, passwordResetEmail, sendEmail } from '@/lib/email'
import { createHash, randomBytes } from 'crypto'
import { z } from 'zod'
import bcrypt from 'bcryptjs'
import { GOLD_REUSE_ERROR, hasCompletedGoldCycle, isGoldPlanName } from '@/lib/investment-policy'
import { usdToApx } from '@/lib/apx'

async function audit(adminId: string, targetUserId: string, action: string, details?: string) {
  await prisma.adminAuditLog.create({ data: { adminId, targetUserId, action, details } }).catch(error => console.error('[Admin audit]', error))
}

const profileSchema = z.object({
  fullName: z.string().trim().min(2).max(120),
  email: z.string().trim().email().max(160).transform(value => value.toLowerCase()),
  phone: z.string().trim().max(40).optional().nullable(),
  country: z.string().trim().max(80).optional().nullable(),
})

const createUserSchema = profileSchema.extend({ role: z.enum(['USER', 'ADMIN']).default('USER') })

// ── POST — create a managed account ───────────────────────────────────
export async function POST(req: NextRequest) {
  const auth = await requireActiveAdmin()
  const session = auth?.session
  if (!session) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  try {
    const input = createUserSchema.parse(await req.json())
    const existing = await prisma.user.findUnique({ where: { email: input.email }, select: { id: true } })
    if (existing) return NextResponse.json({ error: 'That email address is already in use' }, { status: 409 })

    const rawToken = randomBytes(32).toString('hex')
    const tokenHash = createHash('sha256').update(rawToken).digest('hex')
    const temporaryPassword = await bcrypt.hash(randomBytes(24).toString('hex'), 12)
    const user = await prisma.user.create({
      data: { ...input, password: temporaryPassword, emailVerified: new Date(), isActive: true },
      select: { id: true, fullName: true, email: true, role: true },
    })
    await prisma.passwordResetToken.create({ data: { userId: user.id, tokenHash, expiresAt: new Date(Date.now() + 60 * 60 * 1000) } })
    await sendEmail(user.email, passwordResetEmail(user.fullName, rawToken))
    await audit(session.user.id, user.id, 'CREATE_USER', `${user.email} · ${user.role}`)
    return NextResponse.json({ message: `User created. A secure password setup link was sent to ${user.email}.`, user }, { status: 201 })
  } catch (error) {
    if (error instanceof z.ZodError) return NextResponse.json({ error: error.errors[0].message }, { status: 400 })
    console.error('[Admin create user]', error)
    return NextResponse.json({ error: 'Could not create user' }, { status: 500 })
  }
}

// ── GET — list users with search + pagination ─────────────────────────
export async function GET(req: NextRequest) {
  const auth = await requireActiveAdmin()
  const session = auth?.session
  if (!session) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  const { searchParams } = new URL(req.url)
  const requestedPage = Number.parseInt(searchParams.get('page') || '1', 10)
  const requestedLimit = Number.parseInt(searchParams.get('limit') || '20', 10)
  const page = Number.isFinite(requestedPage) ? Math.max(1, requestedPage) : 1
  const limit = Number.isFinite(requestedLimit) ? Math.min(50, Math.max(1, requestedLimit)) : 20
  const search = searchParams.get('search') || ''

  const where = search
    ? {
        OR: [
          { email: { contains: search, mode: 'insensitive' as const } },
          { fullName: { contains: search, mode: 'insensitive' as const } },
        ],
      }
    : {}

  const [users, total] = await Promise.all([
    prisma.user.findMany({
      where,
      select: {
        id: true,
        email: true,
        fullName: true,
        role: true,
        balance: true,
        totalDeposited: true,
        totalProfit: true,
        totalWithdrawn: true,
        kycStatus: true,
        isActive: true,
        createdAt: true,
        _count: { select: { investments: true, transactions: true } },
      },
      orderBy: { createdAt: 'desc' },
      skip: (page - 1) * limit,
      take: limit,
    }),
    prisma.user.count({ where }),
  ])

  return NextResponse.json({ users, total, page, limit })
}

// ── GET single user detail ────────────────────────────────────────────
// Called as /api/admin/users?userId=xxx&detail=true
export async function HEAD() {
  return NextResponse.json({})
}

// ── PATCH — all admin actions on a user ──────────────────────────────
export async function PATCH(req: NextRequest) {
  const auth = await requireActiveAdmin()
  const session = auth?.session
  if (!session) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  const body = await req.json()
  const { userId, action } = body

  if (!userId) return NextResponse.json({ error: 'userId required' }, { status: 400 })

  const user = await prisma.user.findUnique({ where: { id: userId } })
  if (!user) return NextResponse.json({ error: 'User not found' }, { status: 404 })

  // ── Toggle active/suspended ─────────────────────────────────────────
  if (action === 'toggleActive') {
    if (userId === session.user.id) return NextResponse.json({ error: 'You cannot suspend your own admin account' }, { status: 400 })
    const updated = await prisma.user.update({
      where: { id: userId },
      data: { isActive: !user.isActive },
    })

    await audit(session.user.id, userId, updated.isActive ? 'ACTIVATE_USER' : 'SUSPEND_USER')

    await createNotification(
      userId,
      updated.isActive ? '✅ Account Reactivated' : '⚠️ Account Suspended',
      updated.isActive
        ? 'Your account has been reactivated. You can now access all platform features.'
        : 'Your account has been suspended. Please contact support for assistance.',
      updated.isActive ? 'success' : 'warning',
      '/dashboard'
    )

    return NextResponse.json({ message: `User ${updated.isActive ? 'activated' : 'suspended'}`, user: updated })
  }

  // ── Update profile fields ───────────────────────────────────────────
  if (action === 'updateProfile') {
    let profile: z.infer<typeof profileSchema>
    try {
      profile = profileSchema.parse(body)
    } catch (error) {
      if (error instanceof z.ZodError) return NextResponse.json({ error: error.errors[0].message }, { status: 400 })
      throw error
    }
    const emailOwner = await prisma.user.findFirst({ where: { email: profile.email, NOT: { id: userId } }, select: { id: true } })
    if (emailOwner) return NextResponse.json({ error: 'That email address is already in use' }, { status: 409 })
    const updated = await prisma.user.update({ where: { id: userId }, data: profile })
    await audit(session.user.id, userId, 'UPDATE_PROFILE', `Updated profile for ${updated.email}`)
    return NextResponse.json({ message: 'User profile updated', user: updated })
  }

  // ── Grant or remove administrator role ──────────────────────────────
  if (action === 'setRole') {
    if (userId === session.user.id) return NextResponse.json({ error: 'You cannot change your own admin role' }, { status: 400 })
    if (body.role !== 'ADMIN' && body.role !== 'USER') return NextResponse.json({ error: 'Role must be ADMIN or USER' }, { status: 400 })
    const updated = await prisma.user.update({ where: { id: userId }, data: { role: body.role } })
    await audit(session.user.id, userId, body.role === 'ADMIN' ? 'GRANT_ADMIN_ROLE' : 'REMOVE_ADMIN_ROLE')
    return NextResponse.json({ message: `${updated.fullName} is now ${body.role === 'ADMIN' ? 'an administrator' : 'a standard user'}`, user: updated })
  }

  // ── Send a single-use password-reset link ────────────────────────────
  if (action === 'sendPasswordReset') {
    const rawToken = randomBytes(32).toString('hex')
    const tokenHash = createHash('sha256').update(rawToken).digest('hex')
    await prisma.$transaction([
      prisma.passwordResetToken.deleteMany({ where: { userId } }),
      prisma.passwordResetToken.create({ data: { userId, tokenHash, expiresAt: new Date(Date.now() + 60 * 60 * 1000) } }),
    ])
    await sendEmail(user.email, passwordResetEmail(user.fullName, rawToken))
    await audit(session.user.id, userId, 'SEND_PASSWORD_RESET')
    return NextResponse.json({ message: 'Password reset link sent to the user email address' })
  }

  // ── Credit balance ──────────────────────────────────────────────────
  if (action === 'creditBalance') {
    const { amount, note } = body
    if (!amount || amount <= 0) return NextResponse.json({ error: 'Invalid amount' }, { status: 400 })

    const [updated] = await prisma.$transaction([
      prisma.user.update({
        where: { id: userId },
        data: {
          balance: { increment: amount },
        },
      }),
      prisma.transaction.create({
        data: {
          userId,
          type: 'PROFIT',
          status: 'COMPLETED',
          amount,
          note: note || 'Admin credit',
          reviewedBy: session.user.id,
          reviewedAt: new Date(),
        },
      }),
    ])

    await createNotification(
      userId,
      '💰 Balance Credited',
      `$${amount.toFixed(2)} has been credited to your account${note ? ` — ${note}` : ''}.`,
      'success',
      '/dashboard'
    )

    await audit(session.user.id, userId, 'CREDIT_BALANCE', `$${amount.toFixed(2)}${note ? ` — ${note}` : ''}`)
    await sendEmail(user.email, balanceAdjustmentEmail(user.fullName, amount, 'credited', note)).catch(error => console.error('[Balance email]', error))
    return NextResponse.json({ message: `$${amount} credited to ${user.fullName}`, balance: updated.balance })
  }

  // ── Debit balance ───────────────────────────────────────────────────
  if (action === 'debitBalance') {
    const { amount, note } = body
    if (!amount || amount <= 0) return NextResponse.json({ error: 'Invalid amount' }, { status: 400 })
    if (user.balance < amount) {
      return NextResponse.json({ error: `User only has $${user.balance.toFixed(2)} — cannot debit $${amount}` }, { status: 400 })
    }

    const [updated] = await prisma.$transaction([
      prisma.user.update({
        where: { id: userId },
        data: {
          balance: { decrement: amount },
        },
      }),
      prisma.transaction.create({
        data: {
          userId,
          type: 'WITHDRAWAL',
          status: 'COMPLETED',
          amount,
          note: note || 'Admin debit',
          reviewedBy: session.user.id,
          reviewedAt: new Date(),
        },
      }),
    ])

    await createNotification(
      userId,
      '⚠️ Balance Adjusted',
      `$${amount.toFixed(2)} has been debited from your account${note ? ` — ${note}` : ''}. Contact support if you have questions.`,
      'warning',
      '/dashboard'
    )

    await audit(session.user.id, userId, 'DEBIT_BALANCE', `$${amount.toFixed(2)}${note ? ` — ${note}` : ''}`)
    await sendEmail(user.email, balanceAdjustmentEmail(user.fullName, amount, 'debited', note)).catch(error => console.error('[Balance email]', error))
    return NextResponse.json({ message: `$${amount} debited from ${user.fullName}`, balance: updated.balance })
  }

  // ── Adjust paid profit separately from the cash balance ──────────────
  if (action === 'adjustProfit') {
    const amount = Number(body.amount)
    const direction = body.direction === 'debit' ? 'debit' : body.direction === 'credit' ? 'credit' : null
    const note = typeof body.note === 'string' ? body.note.trim() : ''
    if (!direction || !Number.isFinite(amount) || amount <= 0) {
      return NextResponse.json({ error: 'A valid profit amount and direction are required' }, { status: 400 })
    }
    if (direction === 'debit' && user.totalProfit < amount) {
      return NextResponse.json({ error: `User only has ${user.totalProfit.toFixed(2)} in recorded profit` }, { status: 400 })
    }
    if (direction === 'debit' && user.balance < amount) {
      return NextResponse.json({ error: `User balance is ${user.balance.toFixed(2)} — cannot reverse more than the available balance` }, { status: 400 })
    }

    const [updated] = await prisma.$transaction([
      prisma.user.update({
        where: { id: userId },
        data: direction === 'credit'
          ? { totalProfit: { increment: amount }, balance: { increment: amount } }
          : { totalProfit: { decrement: amount }, balance: { decrement: amount } },
      }),
      prisma.transaction.create({
        data: {
          userId,
          type: 'PROFIT',
          status: 'COMPLETED',
          amount,
          note: note || `Admin profit ${direction}`,
          reviewedBy: session.user.id,
          reviewedAt: new Date(),
        },
      }),
    ])

    await audit(session.user.id, userId, direction === 'credit' ? 'CREDIT_PROFIT' : 'DEBIT_PROFIT', `$${amount.toFixed(2)}${note ? ` — ${note}` : ''}`)
    await createNotification(userId, direction === 'credit' ? 'Profit credited' : 'Profit adjusted', `$${amount.toFixed(2)} was ${direction === 'credit' ? 'credited to' : 'removed from'} your recorded profit.`, direction === 'credit' ? 'success' : 'warning', '/dashboard/transactions')
    await sendEmail(user.email, balanceAdjustmentEmail(user.fullName, amount, direction === 'credit' ? 'credited' : 'debited', note || 'Admin profit adjustment')).catch(error => console.error('[Profit adjustment email]', error))
    return NextResponse.json({ message: `$${amount.toFixed(2)} profit ${direction}ed for ${user.fullName}`, balance: updated.balance, totalProfit: updated.totalProfit })
  }

  // ── Assign investment plan to user (admin-side purchase) ────────────
  if (action === 'assignInvestment') {
    const { planId, amount, bypassBalance } = body

    if (typeof planId !== 'string' || !Number.isFinite(Number(amount)) || Number(amount) <= 0) {
      return NextResponse.json({ error: 'planId and amount are required' }, { status: 400 })
    }
    const investmentAmount = Number(amount)

    const plan = await prisma.plan.findUnique({ where: { id: planId } })
    if (!plan || !plan.isActive) {
      return NextResponse.json({ error: 'Plan not found or inactive' }, { status: 404 })
    }
    if (isGoldPlanName(plan.name) && await hasCompletedGoldCycle(userId)) {
      return NextResponse.json({ error: GOLD_REUSE_ERROR }, { status: 400 })
    }

    if (investmentAmount < plan.minAmount || (plan.maxAmount !== null && investmentAmount > plan.maxAmount)) {
      return NextResponse.json(
        { error: `Amount must be at least $${plan.minAmount}${plan.maxAmount === null ? '' : ` and no more than $${plan.maxAmount}`} for this plan` },
        { status: 400 }
      )
    }

    // bypassBalance = admin can assign without user having enough balance
    // (admin is manually assigning, funds may have been deposited externally)
    if (!bypassBalance && user.balance < investmentAmount) {
      return NextResponse.json(
        { error: `User balance ($${user.balance.toFixed(2)}) is insufficient. Enable "bypass balance check" to proceed anyway.` },
        { status: 400 }
      )
    }

    const expectedProfit = Number(((investmentAmount * plan.roiPercent) / 100).toFixed(2))
    const estimatedApxReward = usdToApx(expectedProfit)
    const endDate = addDays(new Date(), plan.durationDays)

    const ops: any[] = [
      prisma.investment.create({
        data: {
          userId,
          planId: plan.id,
          amount: investmentAmount,
          expectedProfit,
          endDate,
        },
      }),
      prisma.transaction.create({
        data: {
          userId,
          type: 'DEPOSIT',
          status: 'COMPLETED',
          amount: investmentAmount,
          note: `Admin-assigned investment — ${plan.name}`,
          reviewedBy: session.user.id,
          reviewedAt: new Date(),
        },
      }),
    ]

    ops.push(prisma.user.update({
      where: { id: userId },
      data: {
        ...(bypassBalance ? {} : { balance: { decrement: investmentAmount } }),
        totalDeposited: { increment: investmentAmount },
      },
    }))

    const results = await prisma.$transaction(ops)
    const investment = results[0] as any
    await audit(session.user.id, userId, 'ASSIGN_INVESTMENT', `${plan.name} · $${investmentAmount.toFixed(2)}${bypassBalance ? ' · balance bypassed' : ''}`)

    await createNotification(
      userId,
      '🚀 Investment Activated',
      `An investment of $${investmentAmount.toFixed(2)} USD principal in ${plan.name} has been activated. At maturity, the principal returns to your USD balance and the $${expectedProfit.toFixed(2)} USD ROI basis converts to an estimated ${estimatedApxReward.toFixed(8)} APX at the published $0.00072/APX rate. APX is credited to the internal APX wallet ledger; no on-chain transfer is made.`,
      'success',
      '/dashboard'
    )

    await sendEmail(user.email, investmentActivatedEmail(user.fullName, plan.name, investmentAmount, expectedProfit, plan.durationDays)).catch(error => console.error('[Investment email]', error))
    return NextResponse.json({
      message: `${plan.name} investment of $${investmentAmount} assigned to ${user.fullName}`,
      investment,
      expectedProfit,
      estimatedApxReward,
      endDate,
    })
  }

  return NextResponse.json({ error: 'Invalid action' }, { status: 400 })
}
