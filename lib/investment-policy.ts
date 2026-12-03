import { prisma } from '@/lib/prisma'

export const GOLD_REUSE_ERROR = "You can't run this cycle again. Migrate to another plan."

export function isGoldPlanName(name: string) {
  return name.trim().toLowerCase() === 'gold plan'
}

export async function hasCompletedGoldCycle(userId: string) {
  const now = new Date()
  const completed = await prisma.investment.findFirst({
    where: {
      userId,
      plan: { name: 'Gold Plan' },
      OR: [
        { status: 'COMPLETED' },
        { status: 'ACTIVE', endDate: { lte: now } },
      ],
    },
    select: { id: true },
  })
  return Boolean(completed)
}
