import { randomUUID } from 'node:crypto'
import { and, desc, eq, inArray, sql } from 'drizzle-orm'
import { db, ensureDbSchema } from '@/lib/db'
import {
  auditLogs,
  deliveryLogs,
  donations,
  fundraisers,
  payments,
  shops,
  systemTariffs,
  userProfiles,
} from '@/lib/db/schema'
import { parseBankNotification } from '@/lib/telegram-humo-parser'
import { generateReceiptPdfBuffer } from '@/lib/pdf-receipt'
import { sendTelegramDocument, sendTelegramMessage } from '@/lib/telegram-notifier'
import { deliverWebhook, signPayload, type PaymentEvent } from '@/lib/webhook'
import { extractOrderIdFromMessage, getPublicOrigin } from '@/lib/receipt-service'
import { getShopCards } from '@/lib/shop-cards'

export type MatchPaymentInput = {
  amount?: number
  cardLast4?: string
  cardType?: string
  provider?: string
  sourceMessage?: string
  ownerUserId?: string
  shopIdHint?: string
  eventTimestampMs?: number
  enforceTimeWindow?: boolean
  dedupeKey?: string
}

export type MatchPaymentResult = {
  matched: boolean
  reason?: string
  paymentId?: string
  shopId?: string
  amount?: number
  cardLast4?: string
  cardType?: string
  provider?: string
  event?: PaymentEvent
}

export async function matchAndConfirmPayment(input: MatchPaymentInput): Promise<MatchPaymentResult> {
  await ensureDbSchema()

  const sourceMessage = String(input.sourceMessage || '').trim()
  const parsed = sourceMessage ? parseBankNotification(sourceMessage) : null

  let amount = typeof input.amount === 'number' ? input.amount : Number(input.amount)
  if ((!amount || Number.isNaN(amount) || amount <= 0) && parsed) {
    amount = parsed.amount
  }

  if (!amount || Number.isNaN(amount) || amount <= 0) {
    return { matched: false, reason: 'invalid_amount' }
  }

  const roundedAmount = Math.round(amount)
  const rawLast4 = String(input.cardLast4 || parsed?.cardLast4 || '').replace(/\D/g, '')
  const cardLast4 = rawLast4.length >= 4 ? rawLast4.slice(-4) : ''
  const cardType = String(input.cardType || parsed?.cardType || 'UNKNOWN')
  const provider = String(input.provider || parsed?.provider || '@humocardbot')
  const dedupeKey = input.dedupeKey ? String(input.dedupeKey).trim() : ''

  // 1. Replay / duplicate protection
  if (dedupeKey) {
    const existingLog = await db
      .select({ id: auditLogs.id })
      .from(auditLogs)
      .where(and(eq(auditLogs.action, 'bank_event_matched'), eq(auditLogs.resourceId, dedupeKey)))
      .limit(1)
    if (existingLog.length > 0) {
      return { matched: false, reason: 'already_processed', amount: roundedAmount, cardLast4, provider }
    }
  }

  if (sourceMessage) {
    const recentPaid = await db
      .select({ id: payments.id, sourceMessage: payments.sourceMessage, matchedAt: payments.matchedAt })
      .from(payments)
      .where(and(eq(payments.amount, roundedAmount), eq(payments.status, 'paid')))
      .orderBy(desc(payments.matchedAt))
      .limit(25)

    const normalizedMsg = sourceMessage.replace(/\s+/g, ' ').trim()
    const duplicateMsg = recentPaid.find((r: any) => {
      if (!r.sourceMessage) return false
      return String(r.sourceMessage).replace(/\s+/g, ' ').trim() === normalizedMsg
    })
    if (duplicateMsg) {
      return { matched: false, reason: 'already_processed', amount: roundedAmount, cardLast4, provider }
    }
  }

  // 2. Fetch all pending candidates matching this exact amount
  const candidates: any[] = await db
    .select()
    .from(payments)
    .where(and(eq(payments.amount, roundedAmount), eq(payments.status, 'pending')))
    .orderBy(desc(payments.createdAt))
    .limit(50)

  const nowMs = Date.now()
  const nonExpired = candidates.filter((p: any) => {
    const expMs = new Date(p.expiresAt).getTime()
    return Number.isFinite(expMs) && expMs >= nowMs - 30_000
  })

  if (nonExpired.length === 0) {
    return { matched: false, reason: 'payment_not_found', amount: roundedAmount, cardLast4, provider }
  }

  // Filter by time window if requested (crucial for polling recent chat history)
  const timeFiltered =
    input.enforceTimeWindow && input.eventTimestampMs
      ? nonExpired.filter((p: any) => {
          const createdMs = new Date(p.createdAt).getTime()
          return input.eventTimestampMs! >= createdMs - 120_000
        })
      : nonExpired

  if (timeFiltered.length === 0) {
    return { matched: false, reason: 'before_invoice_created', amount: roundedAmount, cardLast4, provider }
  }

  // 3. Resolve shops and card numbers for candidates
  const shopIds: string[] = Array.from(
    new Set<string>(
      timeFiltered
        .map((p: any) => String(p.shopId || ''))
        .filter((id: string) => Boolean(id) && id !== 'system_tariff')
    )
  )
  const shopMap = new Map<string, any>()
  if (shopIds.length > 0) {
    const shopRows: any[] = await db.select().from(shops).where(inArray(shops.id, shopIds))
    for (const s of shopRows) {
      shopMap.set(s.id, s)
    }
    // Also fallback match by slug if any payment stored slug in shopId
    const missingIds = shopIds.filter((id: string) => !shopMap.has(id))
    if (missingIds.length > 0) {
      const slugRows: any[] = await db.select().from(shops).where(inArray(shops.slug, missingIds))
      for (const s of slugRows) {
        shopMap.set(s.slug, s)
        shopMap.set(s.id, s)
      }
    }
  }

  let tariffLast4List: string[] = ['8557', '3587']
  if (timeFiltered.some((p: any) => p.shopId === 'system_tariff')) {
    try {
      const tariffs: any[] = await db.select().from(systemTariffs).where(eq(systemTariffs.active, true))
      const resolved = tariffs
        .map((t: any) => String(t.cardNumber || '').replace(/\D/g, '').slice(-4))
        .filter((x: string) => x.length === 4)
      if (resolved.length > 0) {
        tariffLast4List = Array.from(new Set<string>([...resolved, '8557', '3587']))
      }
    } catch {}
  }

  const getCandidateLast4List = (p: any): string[] => {
    if (p.shopId === 'system_tariff') return tariffLast4List

    // If this payment has its own rotated/switched card assigned, match STRICTLY to that card!
    const assignedLast4 = String(p.cardLast4 || '').replace(/\D/g, '').slice(-4)
    const assignedNumLast4 = String(p.cardNumber || '').replace(/\D/g, '').slice(-4)
    const assigned = Array.from(new Set<string>([assignedLast4, assignedNumLast4].filter((x) => x.length === 4)))
    if (assigned.length > 0) {
      return assigned
    }

    // Legacy fallback: match against all cards configured on the shop
    const s = shopMap.get(p.shopId)
    if (!s) return []
    const cards = getShopCards(s)
    return Array.from(
      new Set<string>(
        cards
          .flatMap((c) => [c.cardLast4, c.cardNumber.slice(-4)])
          .filter((x) => x.length === 4)
      )
    )
  }

  // Strict card filtering when cardLast4 is present in notification
  let cardFiltered = timeFiltered
  if (cardLast4) {
    cardFiltered = timeFiltered.filter((p: any) => getCandidateLast4List(p).includes(cardLast4))
    if (cardFiltered.length === 0) {
      return {
        matched: false,
        reason: 'card_mismatch_or_not_found',
        amount: roundedAmount,
        cardLast4,
        provider,
      }
    }
  }

  // Score and select best matching pending payment
  const scored = [...cardFiltered].sort((a, b) => {
    const shopA = shopMap.get(a.shopId)
    const shopB = shopMap.get(b.shopId)

    // Priority 1: explicit shopIdHint
    if (input.shopIdHint) {
      const hintA = a.shopId === input.shopIdHint ? 1 : 0
      const hintB = b.shopId === input.shopIdHint ? 1 : 0
      if (hintA !== hintB) return hintB - hintA
    }

    // Priority 2: ownerUserId match (when notification came from a specific user's userbot/business bot)
    if (input.ownerUserId) {
      const ownA = shopA?.userId === input.ownerUserId || a.userId === input.ownerUserId ? 1 : 0
      const ownB = shopB?.userId === input.ownerUserId || b.userId === input.ownerUserId ? 1 : 0
      if (ownA !== ownB) return ownB - ownA
    }

    // Priority 3: real payments over test payments
    const realA = a.isTest ? 0 : 1
    const realB = b.isTest ? 0 : 1
    if (realA !== realB) return realB - realA

    // Priority 4: newest createdAt
    return new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
  })

  const payment = scored[0]
  if (!payment) {
    return { matched: false, reason: 'payment_not_found', amount: roundedAmount, cardLast4, provider }
  }

  // 4. Atomically claim payment (pending -> paid)
  const matchedAt = new Date()
  const preservedOrderId =
    payment.orderId || extractOrderIdFromMessage(payment.sourceMessage) || undefined
  const finalSourceMessage = sourceMessage || `Avto-to‘lov (${provider}): ${roundedAmount} UZS`
  const claimed = await db
    .update(payments)
    .set({
      status: 'paid',
      matchedAt,
      ...(preservedOrderId ? { orderId: preservedOrderId } : {}),
      sourceMessage: finalSourceMessage,
    })
    .where(and(eq(payments.id, payment.id), eq(payments.status, 'pending')))
    .returning()

  if (!claimed || claimed.length === 0) {
    return { matched: false, reason: 'already_claimed', amount: roundedAmount, cardLast4, provider }
  }

  // Record dedupe marker cleanly in audit_logs
  if (dedupeKey) {
    try {
      await db.insert(auditLogs).values({
        id: `aud_${randomUUID().replace(/-/g, '').slice(0, 14)}`,
        userId: payment.userId,
        action: 'bank_event_matched',
        resourceType: 'payment',
        resourceId: dedupeKey,
        details: JSON.stringify({ paymentId: payment.id, amount: roundedAmount, cardLast4 }),
        createdAt: matchedAt,
      })
    } catch {}
  }

  // 5. Post-confirmation notifications & webhooks
  if (payment.shopId === 'system_tariff') {
    let period = 'month'
    let name = 'Premium Paket'
    if (payment.amount === 1000 || payment.amount === 5000) {
      period = 'day'
      name = 'Kunlik'
    } else if (payment.amount === 6500 || payment.amount === 25000) {
      period = 'week'
      name = 'Haftalik'
    } else if (payment.amount === 27858 || payment.amount === 79000) {
      period = 'month'
      name = 'Oylik VIP'
    }

    const daysToAdd = period === 'day' ? 1 : period === 'week' ? 7 : 30
    const premiumEndsAt = new Date(Date.now() + daysToAdd * 24 * 60 * 60 * 1000)

    try {
      await db
        .insert(userProfiles)
        .values({
          telegramId: payment.userId,
          termsAccepted: true,
          tier: 'premium',
          premiumEndsAt,
          acceptedAt: new Date(),
        })
        .onConflictDoUpdate({
          target: userProfiles.telegramId,
          set: { tier: 'premium', premiumEndsAt },
        })

      await db.update(shops).set({ tier: 'premium' }).where(eq(shops.userId, payment.userId))
    } catch (err) {
      console.error('System tariff profile update error:', err)
    }

    try {
      const pdfBuffer = await generateReceiptPdfBuffer({
        paymentId: payment.id,
        title: `PayGo Premium - ${name}`,
        amount: payment.amount,
        cardNumber: cardLast4 === '8557' ? '9860166655238557' : '9860350123453587',
        cardOwner: 'PayGo Official',
        date: matchedAt.toLocaleString('uz-UZ'),
        userId: payment.userId,
        status: 'PAID',
      })

      await sendTelegramMessage(
        payment.userId,
        `🎉 <b>Tabriklaymiz! To‘lovingiz Muvaffaqiyatli Tasdiqlandi!</b>\n\n` +
          `💎 <b>Aktivlashtirilgan Tarif:</b> ${name}\n` +
          `⏳ <b>Amal qilish muddati:</b> ${premiumEndsAt.toLocaleDateString('uz-UZ')} gacha\n` +
          `🤖 <b>To‘lov tizimi:</b> ${provider} (${cardType})\n` +
          `🚀 <b>Imkoniyatlar:</b> Cheksiz do‘konlar, cheksiz to‘lovlar va to‘liq monitoring faollashtirildi!\n\n` +
          `📄 <i>Quyida rasmiy to‘lov chekingiz PDF shaklida yuborilmoqda.</i>`
      )

      await sendTelegramDocument(
        payment.userId,
        pdfBuffer,
        `PayGo_Receipt_${payment.id}.pdf`,
        `📄 <b>PayGo Rasmiy To‘lov Cheki</b> (ID: <code>${payment.id}</code>)`
      )
    } catch (pdfErr) {
      console.error('Userbot PDF send error:', pdfErr)
    }
  } else {
    try {
      const shop = shopMap.get(payment.shopId) || (await db.select().from(shops).where(eq(shops.id, payment.shopId)).limit(1))[0]

      if (shop) {
        const displayLast4 = cardLast4 || payment.cardLast4 || shop.cardLast4 || String(shop.cardNumber || '').slice(-4) || '****'
        const effectiveCardNum = payment.cardNumber || shop.cardNumber
        const effectiveCardOwner = payment.accountOwner || shop.accountOwner || 'Hisob egasi'

        if (payment.id.startsWith('pay_don_')) {
          try {
            const donationId = payment.id.replace('pay_', '')
            const donRows = await db.select().from(donations).where(eq(donations.id, donationId)).limit(1)
            if (donRows.length > 0 && donRows[0].status !== 'paid') {
              const don = donRows[0]
              await db.update(donations).set({ status: 'paid' }).where(eq(donations.id, donationId))
              await db
                .update(fundraisers)
                .set({
                  collectedAmount: sql`${fundraisers.collectedAmount} + ${don.amount}`,
                  donorCount: sql`${fundraisers.donorCount} + 1`,
                  updatedAt: new Date(),
                })
                .where(eq(fundraisers.id, don.fundraiserId))

              await sendTelegramMessage(
                shop.userId,
                `🎉 <b>Yangi Donat Qabul Qilindi!</b>\n\n` +
                  `👤 <b>Sahovatpesha:</b> ${don.donorName} (<code>${don.donorTempId}</code>)\n` +
                  `💰 <b>Summa:</b> <code>${don.amount.toLocaleString('uz-UZ')} UZS</code>\n` +
                  `💬 <b>Izoh:</b> ${don.comment || 'Yo‘q'}\n` +
                  `⏰ <b>Vaqt:</b> ${matchedAt.toLocaleString('uz-UZ')}`
              )
            }
          } catch (donErr) {
            console.error('Donation matching error in payment events:', donErr)
          }
        }

        const targetWebhookUrl = payment.webhookUrl || shop.webhookUrl
        const webhookSecret = process.env.PAYBOT_WORKER_SECRET || 'paybot-secret-dev'
        let webhookStatusLine = '⚪️ <i>O‘rnatilmagan</i>'

        const channelTask = shop.telegramChannelId
          ? sendTelegramMessage(
              shop.telegramChannelId,
              `📢 <b>[${shop.name}] Yangi To‘lov Tasdiqlandi!</b>\n\n` +
                `💰 <b>Summa:</b> <code>${payment.amount.toLocaleString('uz-UZ')} UZS</code>\n` +
                `💳 <b>Karta:</b> *${displayLast4} (${cardType})\n` +
                `🤖 <b>Monitoring:</b> ${provider}\n` +
                `👤 <b>Mijoz ID:</b> <code>${payment.userId}</code>\n` +
                `🆔 <b>To‘lov ID:</b> <code>${payment.id}</code>\n` +
                `⏰ <b>Vaqt:</b> ${matchedAt.toLocaleString('uz-UZ')}`
            )
          : Promise.resolve(null)

        const webhookTask = (async () => {
          if (!targetWebhookUrl) return
          const eventId = `evt_${randomUUID().replace(/-/g, '').slice(0, 16)}`
          const publicOrigin = getPublicOrigin() || 'https://paygo-pearl.vercel.app'
          const receiptUrl = `${publicOrigin}/pay/${payment.id}/receipt`
          const receiptPdfUrl = `${publicOrigin}/api/pay/${payment.id}/receipt?download=1`
          const eventPayload: PaymentEvent = {
            eventId,
            event: 'payment.paid',
            type: 'payment.paid',
            createdAt: matchedAt.toISOString(),
            shop: {
              id: shop.id,
              name: shop.name,
              cardNumber: effectiveCardNum,
              cardLast4: displayLast4,
              cardOwner: effectiveCardOwner,
            },
            payment: {
              id: payment.id,
              shopId: shop.id,
              userId: payment.userId,
              ...(preservedOrderId ? { orderId: preservedOrderId } : {}),
              amount: payment.amount,
              currency: payment.currency || 'UZS',
              status: 'paid',
              cardLast4: displayLast4,
              isTest: Boolean(payment.isTest),
              matchedAt: matchedAt.toISOString(),
              sourceMessage: finalSourceMessage,
              receiptUrl,
              receiptPdfUrl,
            },
            signature: signPayload(
              JSON.stringify({ id: payment.id, amount: payment.amount }),
              webhookSecret
            ),
          }

          try {
            const result = await deliverWebhook(targetWebhookUrl, webhookSecret, eventPayload)
            webhookStatusLine = result.ok
              ? `✅ Yuborildi (HTTP ${result.status})`
              : `❌ Xatolik (HTTP ${result.status || 0} - ${String(result.response || '').slice(0, 80)})`

            await db.insert(deliveryLogs).values({
              id: `log_${randomUUID().replace(/-/g, '').slice(0, 12)}`,
              paymentId: payment.id,
              target: 'webhook',
              status: result.ok ? 'success' : 'failed',
              response: `HTTP ${result.status} - ${result.response}`,
              createdAt: new Date(),
            })
          } catch (webhookErr: any) {
            console.error('Real webhook dispatch error:', webhookErr)
            webhookStatusLine = `❌ Xatolik (${webhookErr?.message || 'Connection failed'})`
            await db.insert(deliveryLogs).values({
              id: `log_${randomUUID().replace(/-/g, '').slice(0, 12)}`,
              paymentId: payment.id,
              target: 'webhook',
              status: 'failed',
              response: webhookErr?.message || 'Connection failed',
              createdAt: new Date(),
            })
          }
        })()

        await Promise.allSettled([channelTask, webhookTask])

        await sendTelegramMessage(
          shop.userId,
          `🔔 <b>Yangi To‘lov Muvaffaqiyatli Qabul Qilindi!</b>\n\n` +
            `🏪 <b>Do‘kon:</b> ${shop.name}\n` +
            `💰 <b>Summa:</b> <code>${payment.amount.toLocaleString('uz-UZ')}</code> UZS\n` +
            `💳 <b>Karta:</b> *${displayLast4} (${cardType})\n` +
            `🤖 <b>Tizim:</b> ${provider}\n` +
            `🆔 <b>To‘lov ID:</b> <code>${payment.id}</code>\n` +
            `👤 <b>Mijoz Telegram ID:</b> <code>${payment.userId}</code>\n` +
            `🔗 <b>Webhook:</b> ${webhookStatusLine}\n` +
            `⏰ <b>Vaqt:</b> ${matchedAt.toLocaleString('uz-UZ')}`
        )
      }
    } catch (shopErr) {
      console.error('Shop payment post-processing error:', shopErr)
    }
  }

  const fallbackOrigin = getPublicOrigin() || 'https://paygo-pearl.vercel.app'
  const event: PaymentEvent = {
    eventId: randomUUID(),
    event: 'payment.paid',
    type: 'payment.paid',
    createdAt: matchedAt.toISOString(),
    payment: {
      id: payment.id,
      shopId: payment.shopId,
      userId: payment.userId,
      ...(preservedOrderId ? { orderId: preservedOrderId } : {}),
      amount: payment.amount,
      currency: payment.currency || 'UZS',
      status: 'paid',
      cardLast4,
      isTest: Boolean(payment.isTest),
      matchedAt: matchedAt.toISOString(),
      receiptUrl: `${fallbackOrigin}/pay/${payment.id}/receipt`,
      receiptPdfUrl: `${fallbackOrigin}/api/pay/${payment.id}/receipt?download=1`,
    },
  }

  return {
    matched: true,
    paymentId: payment.id,
    shopId: payment.shopId,
    amount: payment.amount,
    cardLast4,
    cardType,
    provider,
    event,
  }
}
