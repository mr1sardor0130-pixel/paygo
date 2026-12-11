import { NextResponse } from 'next/server'
import { db, ensureDbSchema } from '@/lib/db'
import { payments, storeApiKeys } from '@/lib/db/schema'
import { eq } from 'drizzle-orm'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  await ensureDbSchema()
  const apiKey = request.headers.get('x-api-key')?.trim()
  if (!apiKey) return NextResponse.json({ error: 'missing_api_key' }, { status: 401 })

  const keyRecord = await db.select().from(storeApiKeys).where(eq(storeApiKeys.key, apiKey)).limit(1)
  if (!keyRecord.length || !keyRecord[0].active) {
    return NextResponse.json({ error: 'invalid_api_key' }, { status: 403 })
  }

  const { id } = await params
  const rows = await db
    .select({
      id: payments.id,
      shopId: payments.shopId,
      userId: payments.userId,
      amount: payments.amount,
      currency: payments.currency,
      status: payments.status,
      expiresAt: payments.expiresAt,
      matchedAt: payments.matchedAt,
    })
    .from(payments)
    .where(eq(payments.id, id))
    .limit(1)

  if (!rows[0]) return NextResponse.json({ error: 'payment_not_found' }, { status: 404 })
  const payment = rows[0]
  if (payment.userId !== keyRecord[0].userId) {
    return NextResponse.json({ error: 'forbidden' }, { status: 403 })
  }

  const status = payment.status === 'pending' && new Date(payment.expiresAt) < new Date() ? 'expired' : payment.status
  return NextResponse.json({
    id: payment.id,
    shopId: payment.shopId,
    amount: payment.amount,
    currency: payment.currency,
    status,
    expiresAt: payment.expiresAt,
    matchedAt: payment.matchedAt,
    paymentUrl: `/pay/${payment.id}`,
  })
}
