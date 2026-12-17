import { NextResponse } from 'next/server'
import { db, ensureDbSchema } from '@/lib/db'
import { payments } from '@/lib/db/schema'
import { eq } from 'drizzle-orm'
import { extractOrderIdFromMessage, getPublicOrigin, resolveShopForPayment } from '@/lib/receipt-service'
import { syncUserbotMessagesForShop } from '@/lib/telegram-userbot'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization, x-api-key, x-telegram-user-id',
  'Cache-Control': 'no-store, no-cache, must-revalidate, proxy-revalidate',
}

export async function OPTIONS() {
  return new NextResponse(null, { status: 204, headers: CORS_HEADERS })
}

export async function GET(request: Request) {
  try {
    await ensureDbSchema()
    const url = new URL(request.url)
    const id = (
      url.searchParams.get('id') ||
      url.searchParams.get('paymentId') ||
      url.searchParams.get('payment_id') ||
      ''
    ).trim()
    const orderIdParam = (
      url.searchParams.get('orderId') ||
      url.searchParams.get('order_id') ||
      ''
    ).trim()

    if (!id && !orderIdParam) {
      return NextResponse.json(
        { ok: false, error: 'missing_payment_id', message: 'id yoki orderId parametri talab qilinadi' },
        { status: 400, headers: CORS_HEADERS }
      )
    }

    const forceSync =
      url.searchParams.get('check') === '1' ||
      url.searchParams.get('sync') === '1'

    let rows = id
      ? await db.select().from(payments).where(eq(payments.id, id)).limit(1)
      : await db.select().from(payments).where(eq(payments.orderId, orderIdParam)).limit(1)

    let payment = rows[0]
    if (!payment) {
      return NextResponse.json(
        { ok: false, error: 'payment_not_found', message: 'Ushbu to‘lov topilmadi' },
        { status: 404, headers: CORS_HEADERS }
      )
    }

    const shop = await resolveShopForPayment(payment)

    if (payment.status === 'pending' && new Date(payment.expiresAt) >= new Date()) {
      const syncTargetUserId =
        payment.shopId === 'system_tariff'
          ? process.env.ADMIN_TELEGRAM_ID || '8021115446'
          : shop?.userId || payment.userId

      try {
        const syncRes = await syncUserbotMessagesForShop({
          userId: syncTargetUserId,
          shopId: shop?.id || payment.shopId,
          force: forceSync,
        })
        if (syncRes.matched) {
          const refreshed = await db
            .select()
            .from(payments)
            .where(eq(payments.id, payment.id))
            .limit(1)
          if (refreshed[0]) {
            payment = refreshed[0]
          }
        }
      } catch (syncErr) {
        console.warn('Payment status GET userbot sync warning:', syncErr)
      }
    }

    const isExpired =
      payment.status === 'pending' && new Date(payment.expiresAt) < new Date()
    const status = isExpired ? 'expired' : payment.status
    const cardNumber = payment.cardNumber || shop?.cardNumber || '9860350123453587'
    const cardLast4 = payment.cardLast4 || shop?.cardLast4 || cardNumber.slice(-4)
    const resolvedOrderId =
      payment.orderId || extractOrderIdFromMessage(payment.sourceMessage) || null

    const publicOrigin = getPublicOrigin(request)
    const receiptUrl = publicOrigin ? `${publicOrigin}/pay/${payment.id}/receipt` : `/pay/${payment.id}/receipt`
    const receiptPdfUrl = publicOrigin ? `${publicOrigin}/api/pay/${payment.id}/receipt?download=1` : `/api/pay/${payment.id}/receipt?download=1`

    return NextResponse.json(
      {
        ok: true,
        id: payment.id,
        orderId: resolvedOrderId,
        amount: payment.amount,
        currency: payment.currency || 'UZS',
        status,
        cardLast4,
        isTest: Boolean(payment.isTest),
        expiresAt: payment.expiresAt,
        matchedAt: payment.matchedAt,
        receiptUrl,
        receiptPdfUrl,
        payment: {
          id: payment.id,
          shopId: shop?.id ?? payment.shopId ?? null,
          userId: payment.userId,
          orderId: resolvedOrderId,
          amount: payment.amount,
          currency: payment.currency || 'UZS',
          status,
          cardLast4,
          isTest: Boolean(payment.isTest),
          expiresAt: payment.expiresAt,
          matchedAt: payment.matchedAt,
          receiptUrl,
          receiptPdfUrl,
        },
        shop: shop
          ? {
              id: shop.id,
              name: shop.name,
              cardLast4,
            }
          : null,
      },
      { headers: CORS_HEADERS }
    )
  } catch (error: any) {
    return NextResponse.json(
      { ok: false, error: error?.message ?? 'Server xatosi' },
      { status: 500, headers: CORS_HEADERS }
    )
  }
}
