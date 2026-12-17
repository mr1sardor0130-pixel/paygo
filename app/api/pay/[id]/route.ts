import { NextResponse } from 'next/server'
import { randomUUID } from 'node:crypto'
import { db, ensureDbSchema } from '@/lib/db'
import { payments, shops, deliveryLogs, donations, fundraisers, systemSettings, userProfiles, systemTariffs } from '@/lib/db/schema'
import { eq, or, desc, sql, and } from 'drizzle-orm'
import { deliverWebhook, signPayload } from '@/lib/webhook'
import { syncUserbotMessagesForShop } from '@/lib/telegram-userbot'
import { extractOrderIdFromMessage, getPublicOrigin } from '@/lib/receipt-service'
import { getShopCards, pickNextSwitchCard } from '@/lib/shop-cards'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization, x-api-key, x-worker-secret, x-telegram-user-id',
  'Cache-Control': 'no-store, no-cache, must-revalidate, proxy-revalidate',
}

export async function OPTIONS() {
  return new NextResponse(null, { status: 204, headers: CORS_HEADERS })
}

function formatCard(raw: string): string {
  const digits = (raw || '').replace(/\D/g, '')
  if (digits.length >= 16) {
    return `${digits.slice(0, 4)} ${digits.slice(4, 8)} ${digits.slice(8, 12)} ${digits.slice(12, 16)}`
  }
  return digits || '9860 3501 2345 3587'
}

function resolveReturnUrl(paymentReturnUrl?: string | null, shopReturnUrl?: string | null, webhookUrl?: string | null): string | null {
  if (paymentReturnUrl && paymentReturnUrl.trim().startsWith('http')) {
    return paymentReturnUrl.trim()
  }
  if (shopReturnUrl && shopReturnUrl.trim().startsWith('http')) {
    return shopReturnUrl.trim()
  }
  if (webhookUrl && webhookUrl.trim().startsWith('http')) {
    try {
      const u = new URL(webhookUrl.trim())
      return `${u.protocol}//${u.host}`
    } catch {
      // fallback
    }
  }
  return null
}

export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    await ensureDbSchema()
    const { id } = await params
    const reqUrl = new URL(request.url)
    const forceSync = reqUrl.searchParams.get('check') === '1' || reqUrl.searchParams.get('sync') === '1'

    let paymentRows = await db
      .select()
      .from(payments)
      .where(eq(payments.id, id))
      .limit(1)

    let payment = paymentRows[0]
    if (!payment) {
      return NextResponse.json(
        { error: 'payment_not_found', message: 'Ushbu to‘lov topilmadi' },
        { status: 404, headers: CORS_HEADERS }
      )
    }

    let shop: any = null
    if (payment.shopId === 'system_tariff') {
      const tariffRows = await db.select().from(systemTariffs).where(eq(systemTariffs.active, true)).limit(1)
      const matchedTariff = tariffRows[0]
      shop = {
        id: 'system_tariff',
        name: 'PayGo Tariflar',
        cardNumber: matchedTariff?.cardNumber || '9860350123453587',
        cardLast4: (matchedTariff?.cardNumber || '9860350123453587').slice(-4),
        cardBank: matchedTariff?.cardBank || 'HUMOCARD',
        accountOwner: matchedTariff?.cardOwner || 'PayGo Official',
        logoUrl: null,
        tier: 'premium',
        theme: 'cyber_blue',
        returnUrl: null,
        webhookUrl: null,
        userId: payment.userId,
      }
    } else if (payment.shopId) {
      const shopRows = await db
        .select()
        .from(shops)
        .where(
          or(
            eq(shops.id, payment.shopId),
            eq(shops.slug, payment.shopId)
          )
        )
        .limit(1)
      shop = shopRows[0] || null
    }

    // Only look up by userId if payment had no shopId at all (never switch to another shop if shopId was explicitly recorded)
    if (!shop && !payment.shopId && payment.userId) {
      const shopRows = await db
        .select()
        .from(shops)
        .where(eq(shops.userId, payment.userId))
        .orderBy(desc(shops.createdAt))
        .limit(1)
      shop = shopRows[0] || null
    }

    // If payment is still pending & active, trigger throttled/forced serverless Userbot message sync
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
          const refreshed = await db.select().from(payments).where(eq(payments.id, id)).limit(1)
          if (refreshed[0]) {
            payment = refreshed[0]
          }
        }
      } catch (syncErr) {
        console.warn('Payment GET userbot sync warning:', syncErr)
      }
    }

    const isExpired =
      payment.status === 'pending' && new Date(payment.expiresAt) < new Date()
    const status = isExpired ? 'expired' : payment.status

    const shopCards = payment.shopId === 'system_tariff' ? [] : getShopCards(shop)
    const cardNumber =
      payment.cardNumber ||
      shop?.cardNumber ||
      (payment.cardLast4
        ? `986035012345${payment.cardLast4}`
        : shop?.cardLast4
          ? `986035012345${shop.cardLast4}`
          : '9860350123453587')
    const cardLast4 = payment.cardLast4 || cardNumber.slice(-4)
    const cardBank = payment.cardBank || shop?.cardBank || 'HUMOCARD'
    const accountOwner = payment.accountOwner || shop?.accountOwner || 'Hisob egasi'
    const matchedShopCard = shopCards.find(
      (c) => c.cardNumber === cardNumber.replace(/\D/g, '') || c.cardLast4 === cardLast4
    )
    const activeCardIdx = matchedShopCard ? shopCards.indexOf(matchedShopCard) : 0
    const isVirtualCard =
      payment.isVirtualCard !== null && payment.isVirtualCard !== undefined
        ? Boolean(payment.isVirtualCard)
        : Boolean(matchedShopCard?.isVirtual)

    // Get site logo and brand logos from system_settings
    let siteLogo: string | null = null
    let brandLogos: Record<string, string> = {}
    try {
      const settingsRows = await db.select().from(systemSettings)
      const settingsMap: Record<string, string> = {}
      settingsRows.forEach((r: any) => {
        if (r.value) settingsMap[r.key] = r.value
      })
      if (settingsMap['paygo_official_logo'] || settingsMap['site_logo']) {
        const candidate = settingsMap['paygo_official_logo'] || settingsMap['site_logo']
        if (candidate && candidate.trim()) {
          siteLogo = candidate.trim()
        }
      }
      brandLogos = {
        humo: settingsMap['logo_humo'] || '',
        uzcard: settingsMap['logo_uzcard'] || '',
        payme: settingsMap['logo_payme'] || '',
        click: settingsMap['logo_click'] || '',
        uzum: settingsMap['logo_uzum'] || '',
      }
    } catch (err) {
      console.warn('Failed to fetch site_logo:', err)
    }

    // Attempt to enrich with merchant user profile if available
    let merchantUser: { telegramId?: string; name?: string; tier?: string; image?: string } | null = null
    const ownerUserId = shop?.userId || payment.userId
    if (ownerUserId) {
      try {
        const profileRows = await db.select().from(userProfiles).where(eq(userProfiles.telegramId, ownerUserId)).limit(1)
        if (profileRows.length > 0) {
          const p = profileRows[0]
          merchantUser = {
            telegramId: p.telegramId,
            name: shop?.accountOwner || 'Foydalanuvchi',
            tier: p.tier || 'free',
          }
        }
      } catch (e) {
        console.warn('Error fetching merchant profile:', e)
      }
    }

    const publicOrigin = getPublicOrigin(request)
    const receiptUrl = publicOrigin ? `${publicOrigin}/pay/${payment.id}/receipt` : `/pay/${payment.id}/receipt`
    const receiptPdfUrl = publicOrigin ? `${publicOrigin}/api/pay/${payment.id}/receipt?download=1` : `/api/pay/${payment.id}/receipt?download=1`

    const resolvedOrderId =
      payment.orderId || extractOrderIdFromMessage(payment.sourceMessage) || null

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
        siteLogo,
        brandLogos,
        merchantUser,
        orderInfo: payment.sourceMessage || null,
        returnUrl: resolveReturnUrl(payment.returnUrl, shop?.returnUrl, shop?.webhookUrl),
        receiptUrl,
        receiptPdfUrl,
        payment: {
          id: payment.id,
          shopId: shop?.id ?? payment.shopId ?? 'default-shop',
          userId: payment.userId,
          orderId: resolvedOrderId,
          amount: payment.amount,
          currency: payment.currency || 'UZS',
          status,
          cardLast4,
          isTest: Boolean(payment.isTest),
          expiresAt: payment.expiresAt,
          matchedAt: payment.matchedAt,
        },
        shop: {
          id: shop?.id ?? payment.shopId ?? 'default-shop',
          name: shop?.name ?? 'HUMO To‘lov tizimi',
          description: shop?.description || null,
          cardNumber,
          cardLast4,
          cardBank,
          accountOwner,
          isVirtualCard,
          activeCardIndex: activeCardIdx + 1,
          cardsCount: shopCards.length || 1,
          logoUrl: shop?.logoUrl || null,
          tier: shop?.tier || 'free',
          theme: shop?.theme || 'cyber_blue',
        },
      },
      { headers: CORS_HEADERS }
    )
  } catch (error: any) {
    return NextResponse.json(
      { error: error?.message ?? 'Server xatosi' },
      { status: 500, headers: CORS_HEADERS }
    )
  }
}

// POST: Simulate or confirm payment
export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    await ensureDbSchema()
    const { id } = await params

    let body: any = {}
    try {
      body = await request.json()
    } catch {}

    const paymentRows = await db
      .select()
      .from(payments)
      .where(eq(payments.id, id))
      .limit(1)

    const payment = paymentRows[0]
    if (!payment) {
      return NextResponse.json(
        { error: 'payment_not_found', message: 'Ushbu to‘lov topilmadi' },
        { status: 404, headers: CORS_HEADERS }
      )
    }

    // Support extending payment time
    if (body.action === 'extend') {
      const newExpiresAt = new Date(Date.now() + 60 * 60 * 1000)
      await db
        .update(payments)
        .set({ expiresAt: newExpiresAt, status: 'pending' })
        .where(eq(payments.id, id))

      return NextResponse.json({
        ok: true,
        status: 'pending',
        expiresAt: newExpiresAt.toISOString(),
        message: 'To‘lov muddati muvaffaqiyatli 1 soatga uzaytirildi',
      })
    }

    // Support switching assigned card in-place (only changes card fields, preserves paymentId and amount)
    if (body.action === 'switch_card') {
      if (payment.status !== 'pending') {
        return NextResponse.json(
          { ok: false, error: 'not_pending', message: 'Faqat kutilayotgan to‘lovda kartani almashtirish mumkin' },
          { status: 400, headers: CORS_HEADERS }
        )
      }
      if (new Date(payment.expiresAt) < new Date()) {
        return NextResponse.json(
          { ok: false, error: 'expired', message: 'To‘lov muddati tugagan, avval vaqtni uzaytiring' },
          { status: 400, headers: CORS_HEADERS }
        )
      }
      if (!payment.shopId || payment.shopId === 'system_tariff') {
        return NextResponse.json(
          { ok: false, error: 'no_other_card', message: 'Ushbu to‘lovda boshqa karta mavjud emas' },
          { status: 400, headers: CORS_HEADERS }
        )
      }

      const shopRows: any[] = await db
        .select()
        .from(shops)
        .where(or(eq(shops.id, payment.shopId), eq(shops.slug, payment.shopId)))
        .limit(1)
      const shop = shopRows[0]
      if (!shop) {
        return NextResponse.json(
          { ok: false, error: 'shop_not_found', message: 'Do‘kon topilmadi' },
          { status: 404, headers: CORS_HEADERS }
        )
      }

      const switched = pickNextSwitchCard(
        shop,
        payment.cardNumber || shop.cardNumber,
        payment.cardLast4 || shop.cardLast4,
        typeof body.cardId === 'string' ? body.cardId : null
      )

      if (!switched) {
        return NextResponse.json(
          { ok: false, error: 'no_other_card', message: 'Do‘konda boshqa zaxira karta qo‘shilmagan' },
          { status: 400, headers: CORS_HEADERS }
        )
      }

      const nextCard = switched.card
      await db
        .update(payments)
        .set({
          cardNumber: nextCard.cardNumber,
          cardLast4: nextCard.cardLast4,
          cardBank: nextCard.cardBank,
          accountOwner: nextCard.accountOwner,
          isVirtualCard: nextCard.isVirtual,
        })
        .where(and(eq(payments.id, payment.id), eq(payments.status, 'pending')))

      return NextResponse.json(
        {
          ok: true,
          cardNumber: nextCard.cardNumber,
          cardLast4: nextCard.cardLast4,
          cardBank: nextCard.cardBank,
          accountOwner: nextCard.accountOwner,
          isVirtualCard: nextCard.isVirtual,
          activeCardIndex: switched.selectedIndex + 1,
          cardsCount: switched.cardsCount,
          message: 'Boshqa karta rekvizitlari yuklandi',
        },
        { headers: CORS_HEADERS }
      )
    }

    // If it's NOT a test payment and body doesn't request test simulation, require worker secret for confirmation
    if (!payment.isTest && body.isTest !== true) {
      const workerSecret = process.env.PAYBOT_WORKER_SECRET || 'paybot-secret-dev'
      const authHeader = request.headers.get('x-worker-secret') || request.headers.get('authorization')?.replace('Bearer ', '')
      if (authHeader !== workerSecret) {
        return NextResponse.json(
          {
            error: 'unauthorized',
            message: 'Haqiqiy to‘lov faqat Userbot / HUMO Bank SMS xabarnomasi kelganda avtomatik tasdiqlanadi.',
          },
          { status: 401 }
        )
      }
    }
    if (payment.status === 'paid') {
      return NextResponse.json({ ok: true, status: 'already_paid' })
    }

    const matchedAt = new Date()
    const preservedOrderId =
      payment.orderId || extractOrderIdFromMessage(payment.sourceMessage) || undefined
    await db
      .update(payments)
      .set({
        status: 'paid',
        matchedAt,
        ...(preservedOrderId ? { orderId: preservedOrderId } : {}),
        sourceMessage: `HUMO To‘lov Tasdiqlandi\nSumma: +${payment.amount} UZS\nVaqt: ${matchedAt.toISOString()}`,
      })
      .where(eq(payments.id, payment.id))

    // If this payment belongs to a fundraiser donation, sync the donation & fundraiser
    if (payment.id.startsWith('pay_don_') || payment.userId.startsWith('donor_')) {
      try {
        const donationId = payment.id.replace('pay_', '')
        const donRows = await db.select().from(donations).where(eq(donations.id, donationId)).limit(1)
        if (donRows.length > 0 && donRows[0].status !== 'paid') {
          await db.update(donations).set({ status: 'paid', paymentId: payment.id }).where(eq(donations.id, donationId))
          const fundId = donRows[0].fundraiserId
          await db.execute(
            sql`UPDATE "fundraisers" SET "collectedAmount" = "collectedAmount" + ${payment.amount}, "donorCount" = "donorCount" + 1, "updatedAt" = NOW() WHERE "id" = ${fundId}`
          )
        }
      } catch (fundSyncErr) {
        console.warn('Fund donation sync notice:', fundSyncErr)
      }
    }

    // Get shop info
    const shopRows = await db.select().from(shops).where(eq(shops.id, payment.shopId)).limit(1)
    const shop = shopRows[0] || null

    const token = process.env.TELEGRAM_BOT_TOKEN
    const eventId = `evt_${randomUUID().replace(/-/g, '').slice(0, 16)}`
    const secret = process.env.PAYBOT_WORKER_SECRET || 'paybot-secret-dev'

    const finalCardNumber = payment.cardNumber || shop?.cardNumber || '9860350123453587'
    const finalCardLast4 = payment.cardLast4 || shop?.cardLast4 || finalCardNumber.slice(-4)
    const finalCardOwner = payment.accountOwner || shop?.accountOwner || 'Hisob egasi'

    const webhookOrigin = getPublicOrigin(request) || 'https://paygo-pearl.vercel.app'
    const webhookPayload: any = {
      event: 'payment.paid',
      type: 'payment.paid',
      eventId,
      createdAt: matchedAt.toISOString(),
      shop: {
        id: shop?.id || payment.shopId,
        name: shop?.name || 'Do‘kon',
        cardNumber: finalCardNumber,
        cardLast4: finalCardLast4,
        cardOwner: finalCardOwner,
      },
      payment: {
        id: payment.id,
        shopId: shop?.id || payment.shopId,
        userId: payment.userId,
        ...(preservedOrderId ? { orderId: preservedOrderId } : {}),
        amount: payment.amount,
        currency: payment.currency || 'UZS',
        status: 'paid',
        cardLast4: finalCardLast4,
        isTest: Boolean(payment.isTest),
        matchedAt: matchedAt.toISOString(),
        receiptUrl: `${webhookOrigin}/pay/${payment.id}/receipt`,
        receiptPdfUrl: `${webhookOrigin}/api/pay/${payment.id}/receipt?download=1`,
      },
      signature: signPayload(JSON.stringify({ id: payment.id, amount: payment.amount }), secret),
    }

    // 1. Deliver Webhook if payment has webhookUrl or shop has webhookUrl
    const targetWebhookUrl = payment.webhookUrl || shop?.webhookUrl
    if (targetWebhookUrl) {
      try {
        const whRes = await deliverWebhook(targetWebhookUrl, secret, webhookPayload)
        await db.insert(deliveryLogs).values({
          id: `log_${randomUUID().replace(/-/g, '').slice(0, 12)}`,
          paymentId: payment.id,
          target: 'webhook',
          status: whRes.ok ? 'success' : 'failed',
          response: `HTTP ${whRes.status} - ${whRes.response}`,
          createdAt: new Date(),
        })
      } catch (webhookErr: any) {
        console.warn('Webhook delivery error:', webhookErr)
        await db.insert(deliveryLogs).values({
          id: `log_${randomUUID().replace(/-/g, '').slice(0, 12)}`,
          paymentId: payment.id,
          target: 'webhook',
          status: 'failed',
          response: webhookErr?.message || 'Connection failed',
          createdAt: new Date(),
        })
      }
    }

    // Safe Telegram Message Helper with Timeout
    const safeTelegramSend = async (chatId: string | number, htmlText: string) => {
      if (!token || !chatId) return
      try {
        const controller = new AbortController()
        const timeoutId = setTimeout(() => controller.abort(), 4000)
        await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            chat_id: chatId,
            text: htmlText,
            parse_mode: 'HTML',
          }),
          signal: controller.signal,
        })
        clearTimeout(timeoutId)
      } catch (sendErr) {
        console.warn('Safe telegram notification warning:', sendErr)
      }
    }

    // 2. Deliver to Telegram Channel if shop has telegramChannelId
    if (token && shop?.telegramChannelId) {
      const postText =
        `💸 <b>Yangi To‘lov Tasdiqlandi!</b>\n\n` +
        `🏪 <b>Do‘kon:</b> ${shop.name}\n` +
        `💰 <b>Summa:</b> ${payment.amount.toLocaleString('uz-UZ')} UZS\n` +
        `💳 <b>Karta:</b> <code>${formatCard(finalCardNumber)}</code>\n` +
        `👤 <b>Hisob egasi:</b> ${finalCardOwner}\n` +
        `⚡️ <b>Holat:</b> ✅ To‘landi\n` +
        `🆔 <b>Tranzaksiya ID:</b> <code>${payment.id}</code>\n\n` +
        `📦 <b>Webhook JSON Data:</b>\n` +
        `<pre><code class="language-json">${JSON.stringify(webhookPayload, null, 2)}</code></pre>`

      await safeTelegramSend(shop.telegramChannelId, postText)
    }

    // 3. Deliver to Merchant Telegram DM
    if (token && shop?.userId && /^\d+$/.test(shop.userId)) {
      const dmText =
        `🎉 <b>To‘lov Muvaffaqiyatli Qabul Qilindi!</b>\n\n` +
        `💰 <b>Summa:</b> ${payment.amount.toLocaleString('uz-UZ')} UZS\n` +
        `🏪 <b>Do‘kon:</b> ${shop.name}\n` +
        `🆔 <b>To‘lov ID:</b> <code>${payment.id}</code>\n` +
        `⚡️ <b>Holat:</b> ✅ To‘landi (Sessiya yopildi)\n\n` +
        `📦 <i>Webhook va Kanalingizga to‘liq ma’lumot yetkazildi.</i>`

      await safeTelegramSend(shop.userId, dmText)
    }

    return NextResponse.json({
      ok: true,
      status: 'paid',
      matchedAt: matchedAt.toISOString(),
      webhookSent: Boolean(shop?.webhookUrl),
      channelSent: Boolean(shop?.telegramChannelId),
    })
  } catch (error: any) {
    return NextResponse.json(
      { error: error?.message ?? 'Server xatosi' },
      { status: 500 }
    )
  }
}
