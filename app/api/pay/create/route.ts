import { NextResponse } from 'next/server'
import { randomUUID } from 'node:crypto'
import { db, ensureDbSchema } from '@/lib/db'
import { payments, shops, authSessions, storeApiKeys } from '@/lib/db/schema'
import { eq, or, desc, and } from 'drizzle-orm'
import { getSystemConfig } from '@/lib/admin'
import { selectNextCardForPayment } from '@/lib/shop-cards'

export const dynamic = 'force-dynamic'
export const runtime = 'nodejs'

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization, x-api-key, x-shop-id, x-telegram-user-id, x-shop-slug, x-worker-secret',
}

export async function OPTIONS() {
  return new NextResponse(null, { status: 204, headers: CORS_HEADERS })
}

async function resolveUser(request: Request) {
  await ensureDbSchema()
  const token = request.headers.get('authorization')?.replace('Bearer ', '').trim() || ''
  const telegramHeader = (request.headers.get('x-telegram-user-id') || '').trim()

  if (token) {
    const rows = await db.select().from(authSessions).where(eq(authSessions.token, token)).limit(1)
    if (rows.length && rows[0] && rows[0].userId !== 'pending') {
      return { userId: rows[0].userId, telegramId: rows[0].telegramId || rows[0].userId }
    }
  }

  if (telegramHeader) {
    return { userId: telegramHeader, telegramId: telegramHeader }
  }

  return null
}

async function handleRequest(request: Request, method: 'GET' | 'POST') {
  try {
    await ensureDbSchema()
    const url = new URL(request.url)
    const searchParams = url.searchParams

    let body: any = {}
    if (method === 'POST') {
      body = await request.json().catch(() => ({}))
    }

    // Resolve API Key if provided (x-api-key header, Bearer token, or query/body)
    const authBearer = request.headers.get('authorization')?.replace(/^Bearer\s+/i, '').trim() || ''
    const apiKey = (
      request.headers.get('x-api-key') ||
      searchParams.get('apiKey') ||
      searchParams.get('api_key') ||
      body.apiKey ||
      body.api_key ||
      ''
    ).trim()

    let apiKeyRecord: any = null
    const candidateApiKeys = Array.from(new Set([apiKey, authBearer].filter(Boolean)))
    for (const candidateKey of candidateApiKeys) {
      // If passed via Authorization Bearer, only treat as API key if it doesn't look like an auth_ session token or if authSessions doesn't match
      if (candidateKey === authBearer && candidateKey !== apiKey && candidateKey.startsWith('auth_')) {
        continue
      }
      const keyRows = await db.select().from(storeApiKeys).where(eq(storeApiKeys.key, candidateKey)).limit(1)
      if (keyRows.length) {
        if (!keyRows[0].active) {
          return NextResponse.json(
            { ok: false, error: 'invalid_api_key', message: 'API kalit noto‘g‘ri yoki faol emas' },
            { status: 403, headers: CORS_HEADERS }
          )
        }
        apiKeyRecord = keyRows[0]
        try {
          await db.update(storeApiKeys)
            .set({ lastUsedAt: new Date() })
            .where(eq(storeApiKeys.id, apiKeyRecord.id))
        } catch {}
        break
      } else if (candidateKey === apiKey) {
        return NextResponse.json(
          { ok: false, error: 'invalid_api_key', message: 'API kalit noto‘g‘ri yoki faol emas' },
          { status: 403, headers: CORS_HEADERS }
        )
      }
    }

    const user = await resolveUser(request)

    // Parse amount strictly
    const amountRaw = searchParams.get('amount') ?? body.amount
    const hasAmount = amountRaw !== undefined && amountRaw !== null && String(amountRaw).trim() !== ''
    let parsedAmount = 0
    if (hasAmount) {
      if (typeof amountRaw === 'number') {
        parsedAmount = Math.round(amountRaw)
      } else {
        parsedAmount = Number(String(amountRaw).replace(/\D/g, ''))
      }
    }

    if (method === 'POST' || hasAmount) {
      if (!Number.isFinite(parsedAmount) || parsedAmount < 100 || parsedAmount > 500000000) {
        return NextResponse.json(
          { ok: false, error: 'invalid_amount', message: 'To‘lov summasi 100 UZS dan 500,000,000 UZS gacha bo‘lishi kerak' },
          { status: 400, headers: CORS_HEADERS }
        )
      }
    }
    const amount = hasAmount ? parsedAmount : 15000

    // Check if test payment
    const isTestVal = searchParams.get('isTest') ?? searchParams.get('test') ?? body.isTest ?? body.test
    const isTest = isTestVal === 'true' || isTestVal === true || isTestVal === '1' || amount <= 500

    // Parse shop identifiers
    const shopIdRequested = String(
      request.headers.get('x-shop-id') ||
      searchParams.get('shopId') ||
      searchParams.get('shop_id') ||
      body.shopId ||
      body.shop_id ||
      body.merchantShopId ||
      body.shop ||
      ''
    ).trim()
    const shopSlugRequested = String(
      request.headers.get('x-shop-slug') || searchParams.get('shopSlug') || searchParams.get('shop_slug') || body.shopSlug || body.shop_slug || ''
    ).trim()

    let shop: any = null

    if (shopIdRequested) {
      const found = await db
        .select()
        .from(shops)
        .where(or(eq(shops.id, shopIdRequested), eq(shops.slug, shopIdRequested)))
        .limit(1)
      if (!found.length) {
        return NextResponse.json(
          { ok: false, error: 'shop_not_found', message: 'Ko‘rsatilgan do‘kon (shopId) topilmadi' },
          { status: 404, headers: CORS_HEADERS }
        )
      }
      shop = found[0]
      if (apiKeyRecord && shop.userId !== apiKeyRecord.userId) {
        return NextResponse.json(
          { ok: false, error: 'forbidden_shop', message: 'Ushbu API kalit ko‘rsatilgan do‘konga tegishli emas' },
          { status: 403, headers: CORS_HEADERS }
        )
      }
    } else if (shopSlugRequested) {
      const found = await db.select().from(shops).where(eq(shops.slug, shopSlugRequested)).limit(1)
      if (!found.length) {
        return NextResponse.json(
          { ok: false, error: 'shop_not_found', message: 'Ko‘rsatilgan do‘kon (shopSlug) topilmadi' },
          { status: 404, headers: CORS_HEADERS }
        )
      }
      shop = found[0]
      if (apiKeyRecord && shop.userId !== apiKeyRecord.userId) {
        return NextResponse.json(
          { ok: false, error: 'forbidden_shop', message: 'Ushbu API kalit ko‘rsatilgan do‘konga tegishli emas' },
          { status: 403, headers: CORS_HEADERS }
        )
      }
    } else if (apiKeyRecord?.shopId) {
      const found = await db.select().from(shops).where(eq(shops.id, apiKeyRecord.shopId)).limit(1)
      if (!found.length) {
        return NextResponse.json(
          { ok: false, error: 'shop_not_found', message: 'API kalitga biriktirilgan do‘kon topilmadi' },
          { status: 404, headers: CORS_HEADERS }
        )
      }
      shop = found[0]
    }

    // Resolve owner User ID deterministically
    const requestedUserId = String(
      searchParams.get('userId') || searchParams.get('user_id') || body.userId || body.user_id || ''
    ).trim()
    const userId = apiKeyRecord?.userId || user?.userId || requestedUserId || shop?.userId || ''

    if (!shop && userId) {
      const userShops = await db
        .select()
        .from(shops)
        .where(eq(shops.userId, userId))
        .orderBy(desc(shops.createdAt))
        .limit(1)
      if (userShops.length > 0) {
        shop = userShops[0]
      } else {
        // Create an isolated shop ONLY for this specific user (never attach another user's shop!)
        const newShopId = randomUUID()
        await db.insert(shops).values({
          id: newShopId,
          userId,
          name: 'PayGo Asosiy Do‘kon',
          slug: `shop-${userId.slice(-6)}-${Date.now().toString().slice(-4)}`,
          cardNumber: '9860350123453587',
          cardLast4: '3587',
          cardBank: 'HUMOCARD',
          accountOwner: 'Hisob egasi',
          theme: 'cyber_blue',
          approved: true,
        })
        const created = await db.select().from(shops).where(eq(shops.id, newShopId)).limit(1)
        shop = created[0]
      }
    }

    if (!shop || !userId) {
      return NextResponse.json(
        {
          ok: false,
          error: 'shop_or_user_required',
          message: 'Do‘kon aniqlanmadi: shopId, shopSlug, x-api-key yoki userId yuboring',
        },
        { status: 400, headers: CORS_HEADERS }
      )
    }

    const defaultExpiryConfig = await getSystemConfig('payment_expiry_minutes', '15')
    const systemDefaultMinutes = Number(defaultExpiryConfig) || 15
    const customExpiryMin = Number(searchParams.get('expiresInMinutes') || searchParams.get('expiry') || body.expiresInMinutes || body.expiry)
    const expiryMinutes = Number.isFinite(customExpiryMin) && customExpiryMin > 0 ? customExpiryMin : systemDefaultMinutes
    const paymentId = `pay_${randomUUID().replace(/-/g, '').slice(0, 12)}`
    const expiresAt = new Date(Date.now() + expiryMinutes * 60 * 1000)

    // Parse additional URLs and custom order metadata
    const orderId = searchParams.get('merchantOrderId') || searchParams.get('orderId') || searchParams.get('order_id') || body.orderId || body.order_id || null
    const description = searchParams.get('description') || searchParams.get('comment') || body.description || body.comment || null
    const returnUrl = searchParams.get('returnUrl') || searchParams.get('return_url') || body.returnUrl || body.return_url || null
    const webhookUrl =
      searchParams.get('webhookUrl') ||
      searchParams.get('webhook_url') ||
      searchParams.get('callbackUrl') ||
      searchParams.get('callback_url') ||
      body.webhookUrl ||
      body.webhook_url ||
      body.callbackUrl ||
      body.callback_url ||
      null

    const sourceMessage = orderId ? `Buyurtma: #${orderId}${description ? ` - ${description}` : ''}` : null

    // Smart round-robin card selection across shop's 1..3 cards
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
      amount
    )

    await db.insert(payments).values({
      id: paymentId,
      shopId: shop.id,
      userId: shop.userId || userId,
      amount,
      currency: 'UZS',
      cardNumber: assignedCard.cardNumber,
      cardLast4: assignedCard.cardLast4,
      cardBank: assignedCard.cardBank,
      accountOwner: assignedCard.accountOwner,
      isVirtualCard: assignedCard.isVirtual,
      status: 'pending',
      isTest,
      expiresAt,
      orderId: orderId ? String(orderId) : null,
      sourceMessage,
      returnUrl,
      webhookUrl,
      createdAt: new Date(),
    })

    if (cardsCount > 1) {
      try {
        await db.update(shops)
          .set({ cardRotationIndex: nextRotationIndex })
          .where(eq(shops.id, shop.id))
      } catch {}
    }

    // Resolve accurate host
    const reqHost = request.headers.get('x-forwarded-host') || request.headers.get('host') || ''
    const reqProto = request.headers.get('x-forwarded-proto') || 'https'
    const dynamicHost = reqHost && !reqHost.includes('localhost') ? `${reqProto}://${reqHost}` : undefined

    const baseUrl =
      dynamicHost ||
      process.env.APP_URL ||
      process.env.NEXT_PUBLIC_APP_URL ||
      'https://paygo-pearl.vercel.app'

    const cleanBaseUrl = baseUrl.replace(/\/$/, '')
    const payUrl = `${cleanBaseUrl}/pay/${paymentId}`

    // Check if caller expects JSON or a browser redirection (clicked a link on browser)
    const acceptHeader = request.headers.get('accept') || ''
    const isJsonExpected =
      searchParams.get('json') === 'true' ||
      acceptHeader.includes('application/json') ||
      method === 'POST'

    if (!isJsonExpected) {
      // Browser clicked direct link: auto-redirect to payment visual checkout screen!
      return NextResponse.redirect(payUrl)
    }

    return NextResponse.json(
      {
        ok: true,
        id: paymentId,
        amount,
        currency: 'UZS',
        status: 'pending',
        isTest,
        orderId,
        description,
        expiresAt: expiresAt.toISOString(),
        payUrl,
        paymentUrl: payUrl,
        returnUrl,
        webhookUrl,
        shop: {
          id: shop.id,
          slug: shop.slug,
          name: shop.name,
          cardNumber: assignedCard.cardNumber,
          cardLast4: assignedCard.cardLast4,
          cardOwner: assignedCard.accountOwner || 'HUMO hisob egasi',
          cardBank: assignedCard.cardBank || 'HUMOCARD',
          isVirtualCard: assignedCard.isVirtual,
          activeCardIndex: selectedIndex + 1,
          cardsCount,
          theme: shop.theme || 'cyber_blue',
        },
      },
      { headers: CORS_HEADERS }
    )
  } catch (error: any) {
    console.error('Payment create error:', error)
    return NextResponse.json(
      { ok: false, error: error?.message || 'To‘lov yaratishda server xatosi yuz berdi' },
      { status: 500, headers: CORS_HEADERS }
    )
  }
}

export async function GET(request: Request) {
  return handleRequest(request, 'GET')
}

export async function POST(request: Request) {
  return handleRequest(request, 'POST')
}

