import { NextResponse } from 'next/server'
import { timingSafeEqual } from 'node:crypto'
import { desc, eq } from 'drizzle-orm'
import { db, ensureDbSchema } from '@/lib/db'
import { payments, shops, userbotConnections } from '@/lib/db/schema'
import { syncUserbotMessagesForShop } from '@/lib/telegram-userbot'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

function safeCompare(a: string | null, b: string): boolean {
  if (!a || !b) return false
  const bufA = Buffer.from(a)
  const bufB = Buffer.from(b)
  if (bufA.length !== bufB.length) return false
  return timingSafeEqual(bufA, bufB)
}

export async function GET(request: Request) {
  const cronSecret = process.env.CRON_SECRET
  if (cronSecret) {
    const authHeader = request.headers.get('authorization')?.replace('Bearer ', '') || null
    const workerHeader = request.headers.get('x-worker-secret')
    const workerSecret = process.env.PAYBOT_WORKER_SECRET || 'paybot-secret-dev'
    if (!safeCompare(authHeader, cronSecret) && !safeCompare(workerHeader, workerSecret)) {
      return NextResponse.json({ ok: false, error: 'unauthorized' }, { status: 401 })
    }
  }

  try {
    await ensureDbSchema()
    const now = new Date()

    // 1. Sync all non-expired pending payments even if customers closed checkout pages
    const pendingRows: any[] = await db
      .select({
        id: payments.id,
        shopId: payments.shopId,
        userId: payments.userId,
        expiresAt: payments.expiresAt,
      })
      .from(payments)
      .where(eq(payments.status, 'pending'))
      .orderBy(desc(payments.createdAt))
      .limit(100)

    const activePending = pendingRows.filter((p) => {
      const exp = new Date(p.expiresAt)
      return !Number.isNaN(exp.getTime()) && exp >= now
    })

    const targetMap = new Map<string, { userId?: string; shopId?: string }>()
    for (const p of activePending) {
      const shopId = p.shopId && p.shopId !== 'system_tariff' ? String(p.shopId) : undefined
      let targetUserId = p.shopId === 'system_tariff' ? process.env.ADMIN_TELEGRAM_ID || '8021115446' : undefined

      if (!targetUserId && shopId) {
        try {
          const shopRows: any[] = await db
            .select({ userId: shops.userId })
            .from(shops)
            .where(eq(shops.id, shopId))
            .limit(1)
          if (shopRows[0]?.userId) targetUserId = shopRows[0].userId
        } catch {}
      }

      const key = `${targetUserId || ''}:${shopId || ''}`
      if (!targetMap.has(key)) {
        targetMap.set(key, { userId: targetUserId || p.userId, shopId })
      }
    }

    // 2. Also probe active userbot connections (health heartbeat) so disconnects are detected proactively
    const activeConns: any[] = await db
      .select({
        userId: userbotConnections.userId,
        shopId: userbotConnections.shopId,
      })
      .from(userbotConnections)
      .where(eq(userbotConnections.status, 'active'))
      .limit(20)

    for (const c of activeConns) {
      const key = `${c.userId || ''}:${c.shopId || ''}`
      if (!targetMap.has(key)) {
        targetMap.set(key, { userId: c.userId, shopId: c.shopId })
      }
    }

    const targets = Array.from(targetMap.values()).slice(0, 25)
    const results = await Promise.all(
      targets.map(async (t) => {
        const res = await syncUserbotMessagesForShop({
          userId: t.userId,
          shopId: t.shopId,
          force: false,
        })
        return { ...t, ...res }
      })
    )

    return NextResponse.json({
      ok: true,
      timestamp: now.toISOString(),
      checkedTargets: targets.length,
      matchedCount: results.filter((r) => r.matched).length,
      disconnectedCount: results.filter((r) => r.disconnected).length,
      results,
    })
  } catch (err: any) {
    return NextResponse.json({ ok: false, error: err?.message || 'sync_error' }, { status: 500 })
  }
}

export async function POST(request: Request) {
  return GET(request)
}
