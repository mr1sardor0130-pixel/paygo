import { NextResponse } from 'next/server'
import { db, ensureDbSchema } from '@/lib/db'
import { payments } from '@/lib/db/schema'
import { eq } from 'drizzle-orm'
import { authenticatePartnerRequest, extractOrderIdFromMessage, getPublicOrigin, resolveShopForPayment } from '@/lib/receipt-service'
import { syncUserbotMessagesForShop } from '@/lib/telegram-userbot'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  await ensureDbSchema()
  const auth = await authenticatePartnerRequest(request, { allowWorkerSecret: false })
  if (!auth.ok) return NextResponse.json({ error: auth.error }, { status: auth.status })

  const { id } = await params
  const rows = await db
    .select({
      id: payments.id,
      shopId: payments.shopId,
      userId: payments.userId,
      orderId: payments.orderId,
      sourceMessage: payments.sourceMessage,
      amount: payments.amount,
      currency: payments.currency,
      cardLast4: payments.cardLast4,
      isTest: payments.isTest,
      status: payments.status,
      expiresAt: payments.expiresAt,
      matchedAt: payments.matchedAt,
    })
    .from(payments)
    .where(eq(payments.id, id))
    .limit(1)

  if (!rows[0]) return NextResponse.json({ error: 'payment_not_found' }, { status: 404 })
  let payment = rows[0]
  const shop = await resolveShopForPayment(payment)
  if (payment.userId !== auth.userId && shop?.userId !== auth.userId) {
    return NextResponse.json({ error: 'forbidden' }, { status: 403 })
  }

  if (payment.status === 'pending' && new Date(payment.expiresAt) >= new Date()) {
    try {
      const syncRes = await syncUserbotMessagesForShop({
        userId: shop?.userId || payment.userId,
        shopId: shop?.id || payment.shopId,
        force: false,
      })
      if (syncRes.matched) {
        const refreshed = await db
          .select({
            id: payments.id,
            shopId: payments.shopId,
            userId: payments.userId,
            orderId: payments.orderId,
            sourceMessage: payments.sourceMessage,
            amount: payments.amount,
            currency: payments.currency,
            cardLast4: payments.cardLast4,
            isTest: payments.isTest,
            status: payments.status,
            expiresAt: payments.expiresAt,
            matchedAt: payments.matchedAt,
          })
          .from(payments)
          .where(eq(payments.id, id))
          .limit(1)
        if (refreshed[0]) payment = refreshed[0]
      }
    } catch {}
  }

  const status = payment.status === 'pending' && new Date(payment.expiresAt) < new Date() ? 'expired' : payment.status
  const resolvedOrderId = payment.orderId || extractOrderIdFromMessage(payment.sourceMessage) || null
  const origin = getPublicOrigin(request)
  const prefix = origin ? `${origin}` : ''

  return NextResponse.json({
    ok: true,
    id: payment.id,
    shopId: payment.shopId,
    orderId: resolvedOrderId,
    amount: payment.amount,
    currency: payment.currency,
    cardLast4: payment.cardLast4 || shop?.cardLast4 || null,
    isTest: Boolean(payment.isTest),
    status,
    expiresAt: payment.expiresAt,
    matchedAt: payment.matchedAt,
    paymentUrl: `${prefix}/pay/${payment.id}`,
    receiptUrl: `${prefix}/pay/${payment.id}/receipt`,
    receiptPdfUrl: `${prefix}/api/v1/payments/${payment.id}/receipt?format=pdf&download=1`,
    receiptSvgUrl: `${prefix}/api/v1/payments/${payment.id}/receipt?format=svg`,
  })
}
