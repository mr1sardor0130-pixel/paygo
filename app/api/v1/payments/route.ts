import { NextResponse } from 'next/server'
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { db, ensureDbSchema } from '@/lib/db'
import { payments, shops, storeApiKeys } from '@/lib/db/schema'
import { and, eq } from 'drizzle-orm'
import { checkTransactionLimits } from '@/lib/utils/limits'
import { getSystemConfig } from '@/lib/admin'
import { selectNextCardForPayment } from '@/lib/shop-cards'

const createPaymentSchema = z.object({
  shopId: z.string().min(1).optional(),
  amount: z.number().int().min(100).max(1_000_000_000),
  orderId: z.string().min(1).max(120),
  description: z.string().max(300).optional(),
  returnUrl: z.string().url().optional(),
  webhookUrl: z.string().url().optional(),
  callbackUrl: z.string().url().optional(),
  isTest: z.boolean().optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
})

export async function POST(request: Request) {
  try {
    await ensureDbSchema()

    const apiKey = request.headers.get('x-api-key')?.trim()
    if (!apiKey) return NextResponse.json({ error: 'missing_api_key' }, { status: 401 })

    const keyRecord = await db.select().from(storeApiKeys).where(eq(storeApiKeys.key, apiKey)).limit(1)
    if (!keyRecord.length || !keyRecord[0].active) {
      return NextResponse.json({ error: 'invalid_api_key' }, { status: 403 })
    }

    const userId = keyRecord[0].userId
    const rawJson = await request.json()
    const body = createPaymentSchema.parse(rawJson)

    const targetShopId = body.shopId || keyRecord[0].shopId
    const shopRows = await db.select().from(shops).where(eq(shops.id, targetShopId)).limit(1)
    if (!shopRows.length) {
      return NextResponse.json({ error: 'shop_not_found' }, { status: 404 })
    }
    const shop = shopRows[0]
    if (shop.userId !== userId) {
      return NextResponse.json({ error: 'forbidden_shop' }, { status: 403 })
    }

    const isTest = Boolean(body.isTest || (body.metadata as any)?.isTest)

    const limitCheck = await checkTransactionLimits(userId, isTest)
    if (!limitCheck.allowed) {
      return NextResponse.json({ error: 'quota_exceeded', message: limitCheck.reason }, { status: 429 })
    }

    const paymentId = `pay_${randomUUID().replace(/-/g, '').slice(0, 12)}`
    const expiryMinConfig = await getSystemConfig('payment_expiry_minutes', '15')
    const expiryMinutes = Number(expiryMinConfig) || 15
    const expiresAt = new Date(Date.now() + expiryMinutes * 60 * 1000)

    const sourceMessage = `Buyurtma: #${body.orderId}${body.description ? ` - ${body.description}` : ''}`
    const webhookUrl = body.webhookUrl || body.callbackUrl || null

    const activePendingRows: any[] = await db
      .select({
        amount: payments.amount,
        cardNumber: payments.cardNumber,
        cardLast4: payments.cardLast4,
        expiresAt: payments.expiresAt,
      })
      .from(payments)
      .where(and(eq(payments.shopId, shop.id), eq(payments.status, 'pending')))

    const { card: assignedCard, selectedIndex, nextRotationIndex, cardsCount } = selectNextCardForPayment(
      shop,
      activePendingRows,
      body.amount
    )

    await db.insert(payments).values({
      id: paymentId,
      shopId: shop.id,
      userId,
      amount: body.amount,
      cardNumber: assignedCard.cardNumber,
      cardLast4: assignedCard.cardLast4,
      cardBank: assignedCard.cardBank,
      accountOwner: assignedCard.accountOwner,
      isVirtualCard: assignedCard.isVirtual,
      isTest,
      returnUrl: body.returnUrl || null,
      webhookUrl,
      orderId: body.orderId,
      sourceMessage,
      expiresAt,
      createdAt: new Date(),
    })

    if (cardsCount > 1) {
      try {
        await db.update(shops)
          .set({ cardRotationIndex: nextRotationIndex })
          .where(eq(shops.id, shop.id))
      } catch {}
    }

    const reqHost = request.headers.get('x-forwarded-host') || request.headers.get('host') || ''
    const reqProto = request.headers.get('x-forwarded-proto') || 'https'
    const baseUrl =
      (reqHost && !reqHost.includes('localhost') ? `${reqProto}://${reqHost}` : '') ||
      process.env.APP_URL ||
      process.env.NEXT_PUBLIC_APP_URL ||
      ''
    const payUrl = baseUrl ? `${baseUrl.replace(/\/$/, '')}/pay/${paymentId}` : `/pay/${paymentId}`

    return NextResponse.json(
      {
        id: paymentId,
        orderId: body.orderId,
        status: 'pending',
        amount: body.amount,
        currency: 'UZS',
        expiresAt: expiresAt.toISOString(),
        payUrl,
        paymentUrl: `/pay/${paymentId}`,
        shop: {
          id: shop.id,
          name: shop.name,
          cardNumber: assignedCard.cardNumber,
          cardLast4: assignedCard.cardLast4,
          cardOwner: assignedCard.accountOwner,
          cardBank: assignedCard.cardBank,
          isVirtualCard: assignedCard.isVirtual,
          activeCardIndex: selectedIndex + 1,
          cardsCount,
          theme: shop.theme || 'cyber_blue',
        },
        metadata: body.metadata ?? {},
      },
      { status: 201 }
    )
  } catch (error) {
    if (error instanceof z.ZodError) return NextResponse.json({ error: 'invalid_request', details: error.issues }, { status: 400 })
    return NextResponse.json({ error: 'internal_error' }, { status: 500 })
  }
}

export async function GET() {
  return NextResponse.json({ service: 'Pay bot API', version: 'v1', status: 'online' })
}

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'
