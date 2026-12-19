import { NextResponse } from 'next/server'
import { randomUUID } from 'node:crypto'
import { and, desc, eq, inArray, or } from 'drizzle-orm'
import { db, ensureDbSchema } from '@/lib/db'
import {
  auditLogs,
  authSessions,
  businessConnections,
  deliveryLogs,
  payments,
  shops,
  storeApiKeys,
  systemRoles,
  userbotConnections,
  userProfiles,
} from '@/lib/db/schema'
import { isAdminTelegramId, isSuperAdminTelegramId } from '@/lib/admin'
import { extractOrderIdFromMessage, getPublicOrigin } from '@/lib/receipt-service'
import { getShopCards } from '@/lib/shop-cards'
import { sendTelegramMessage } from '@/lib/telegram-notifier'
import { syncUserbotMessagesForShop } from '@/lib/telegram-userbot'
import { deliverWebhook, signPayload, validateWebhookUrl, type PaymentEvent } from '@/lib/webhook'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

type AdminAuth =
  | { ok: true; telegramId: string; isSuperAdmin: boolean }
  | { ok: false; status: number; error: string }

async function requireStrictAdmin(request: Request): Promise<AdminAuth> {
  await ensureDbSchema()

  const authHeader = request.headers.get('authorization') || ''
  let token = authHeader.replace(/^Bearer\s+/i, '').trim()
  if (!token) {
    token = (request.headers.get('x-auth-token') || '').trim()
  }

  if (!token) {
    return { ok: false, status: 401, error: 'Avtorizatsiya tokeni talab qilinadi' }
  }

  const rows = await db
    .select({
      userId: authSessions.userId,
      telegramId: authSessions.telegramId,
      expiresAt: authSessions.expiresAt,
    })
    .from(authSessions)
    .where(eq(authSessions.token, token))
    .limit(1)

  const session = rows[0]
  if (!session || !session.userId || session.userId === 'pending') {
    return { ok: false, status: 401, error: 'Sessiya topilmadi yoki yaroqsiz' }
  }

  if (session.expiresAt && new Date(session.expiresAt).getTime() < Date.now()) {
    return { ok: false, status: 401, error: 'Sessiya muddati tugagan' }
  }

  const telegramId = String(session.telegramId || session.userId).trim()
  const isSuperAdmin = isSuperAdminTelegramId(telegramId)
  const isAdmin = isSuperAdmin || (await isAdminTelegramId(telegramId))
  if (!isAdmin) {
    return { ok: false, status: 403, error: 'Faqat adminlar uchun ruxsat berilgan' }
  }

  return { ok: true, telegramId, isSuperAdmin }
}

function safeHttpUrl(raw: unknown): { ok: boolean; value: string | null; error?: string } {
  const s = String(raw ?? '').trim()
  if (!s) return { ok: true, value: null }
  try {
    const parsed = new URL(s)
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return { ok: false, value: null, error: 'Faqat http:// yoki https:// havolaga ruxsat beriladi' }
    }
    return { ok: true, value: parsed.toString() }
  } catch {
    return { ok: false, value: null, error: 'Havola formati noto‘g‘ri' }
  }
}

function maskApiKey(key: string): string {
  const clean = String(key || '')
  if (clean.length <= 10) return '••••'
  return `${clean.slice(0, 8)}••••${clean.slice(-4)}`
}

function sanitizeShop(shop: any) {
  if (!shop) return null
  const { userbotSession, ...safe } = shop
  const cards = getShopCards(shop)
  return {
    ...safe,
    hasUserbotSession: Boolean(userbotSession),
    cards,
    cardsCount: cards.length,
    cardRotationIndex: Number(shop.cardRotationIndex || 0),
  }
}

function sanitizeUserbot(conn: any) {
  if (!conn) return null
  const { sessionString, apiHash, ...safe } = conn
  return {
    ...safe,
    hasSession: Boolean(sessionString),
  }
}

function computeEffectiveStatus(status: string, expiresAt: Date | string): string {
  if (status === 'pending' && new Date(expiresAt).getTime() < Date.now()) {
    return 'expired'
  }
  return status
}

async function writeAdminAudit(
  adminTelegramId: string,
  action: string,
  resourceType: string,
  resourceId: string,
  details: Record<string, unknown>
) {
  try {
    await db.insert(auditLogs).values({
      id: `aud_${randomUUID().replace(/-/g, '').slice(0, 14)}`,
      userId: adminTelegramId,
      action,
      resourceType,
      resourceId,
      details: JSON.stringify(details),
      createdAt: new Date(),
    })
  } catch (err) {
    console.warn('Admin audit log write error:', err)
  }
}

function buildWebhookEventPayload(
  payment: any,
  shop: any,
  matchedAtIso: string,
  publicOrigin: string,
  webhookSecret: string
): PaymentEvent {
  const orderId =
    payment.orderId || extractOrderIdFromMessage(payment.sourceMessage) || undefined
  const finalCardNumber =
    payment.cardNumber || shop?.cardNumber || '9860350123453587'
  const finalCardLast4 =
    payment.cardLast4 || shop?.cardLast4 || String(finalCardNumber).slice(-4)
  const finalCardOwner =
    payment.accountOwner || shop?.accountOwner || 'Hisob egasi'
  const origin = publicOrigin || 'https://paygo-pearl.vercel.app'

  return {
    eventId: `evt_${randomUUID().replace(/-/g, '').slice(0, 16)}`,
    event: 'payment.paid',
    type: 'payment.paid',
    createdAt: matchedAtIso,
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
      ...(orderId ? { orderId } : {}),
      amount: payment.amount,
      currency: payment.currency || 'UZS',
      status: 'paid',
      cardLast4: finalCardLast4,
      isTest: Boolean(payment.isTest),
      matchedAt: matchedAtIso,
      sourceMessage: payment.sourceMessage || undefined,
      receiptUrl: `${origin}/pay/${payment.id}/receipt`,
      receiptPdfUrl: `${origin}/api/pay/${payment.id}/receipt?download=1`,
    },
    signature: signPayload(
      JSON.stringify({ id: payment.id, amount: payment.amount }),
      webhookSecret
    ),
  }
}

export async function GET(request: Request) {
  const auth = await requireStrictAdmin(request)
  if (!auth.ok) {
    return NextResponse.json({ ok: false, error: auth.error }, { status: auth.status })
  }

  try {
    const url = new URL(request.url)
    const view = (url.searchParams.get('view') || 'payments').trim()

    // ------------------------------------------------------------------
    // 1. ALL PAYMENTS EXPLORER (filterable, searchable, with webhook log)
    // ------------------------------------------------------------------
    if (view === 'payments') {
      const q = (url.searchParams.get('q') || '').trim().toLowerCase()
      const statusFilter = (url.searchParams.get('status') || 'all').trim().toLowerCase()
      const typeFilter = (url.searchParams.get('type') || 'all').trim().toLowerCase()
      const shopIdFilter = (url.searchParams.get('shopId') || '').trim()
      const userIdFilter = (url.searchParams.get('userId') || '').trim()
      const limitRaw = Number(url.searchParams.get('limit') || 100)
      const limit = Math.max(1, Math.min(300, Number.isFinite(limitRaw) ? Math.floor(limitRaw) : 100))

      const allShops = await db.select().from(shops).orderBy(desc(shops.createdAt))
      const shopMap = new Map<string, any>()
      for (const s of allShops) {
        shopMap.set(s.id, s)
        if (s.slug) shopMap.set(s.slug, s)
      }

      const conditions = []
      if (shopIdFilter) {
        conditions.push(eq(payments.shopId, shopIdFilter))
      }
      if (userIdFilter) {
        const userOwnedShopIds = allShops
          .filter((s) => s.userId === userIdFilter)
          .map((s) => s.id)
        if (userOwnedShopIds.length > 0) {
          conditions.push(
            or(eq(payments.userId, userIdFilter), inArray(payments.shopId, userOwnedShopIds))
          )
        } else {
          conditions.push(eq(payments.userId, userIdFilter))
        }
      }
      if (typeFilter === 'real') {
        conditions.push(eq(payments.isTest, false))
      } else if (typeFilter === 'test') {
        conditions.push(eq(payments.isTest, true))
      }

      const baseRows =
        conditions.length > 0
          ? await db
              .select()
              .from(payments)
              .where(and(...conditions))
              .orderBy(desc(payments.createdAt))
              .limit(400)
          : await db.select().from(payments).orderBy(desc(payments.createdAt)).limit(400)

      const paymentIds = baseRows.map((p) => p.id)
      const latestWebhookMap = new Map<string, any>()
      if (paymentIds.length > 0) {
        const logs = await db
          .select()
          .from(deliveryLogs)
          .where(inArray(deliveryLogs.paymentId, paymentIds))
          .orderBy(desc(deliveryLogs.createdAt))
        for (const l of logs) {
          if (l.target === 'webhook' && !latestWebhookMap.has(l.paymentId)) {
            latestWebhookMap.set(l.paymentId, {
              status: l.status,
              response: String(l.response || '').slice(0, 180),
              createdAt: l.createdAt,
            })
          }
        }
      }

      const enriched = baseRows
        .map((p) => {
          const shop = shopMap.get(p.shopId) || null
          const effectiveStatus = computeEffectiveStatus(p.status, p.expiresAt)
          const resolvedOrderId = p.orderId || extractOrderIdFromMessage(p.sourceMessage) || null
          const lastWebhook = latestWebhookMap.get(p.id) || null
          const cardLast4 =
            p.cardLast4 || shop?.cardLast4 || (p.cardNumber ? String(p.cardNumber).slice(-4) : null)

          return {
            id: p.id,
            shopId: p.shopId,
            shopName: p.shopId === 'system_tariff' ? 'PayGo Tariflar' : shop?.name || 'Noma’lum do‘kon',
            shopApproved: p.shopId === 'system_tariff' ? true : Boolean(shop?.approved),
            shopOwnerId: shop?.userId || p.userId,
            shopWebhookUrl: shop?.webhookUrl || p.webhookUrl || null,
            userId: p.userId,
            orderId: resolvedOrderId,
            amount: p.amount,
            currency: p.currency || 'UZS',
            status: p.status,
            effectiveStatus,
            isTest: Boolean(p.isTest),
            cardNumber: p.cardNumber || shop?.cardNumber || null,
            cardLast4,
            cardBank: p.cardBank || shop?.cardBank || 'HUMOCARD',
            accountOwner: p.accountOwner || shop?.accountOwner || null,
            isVirtualCard: Boolean(p.isVirtualCard),
            createdAt: p.createdAt,
            expiresAt: p.expiresAt,
            matchedAt: p.matchedAt,
            hasSourceMessage: Boolean(p.sourceMessage),
            lastWebhook,
          }
        })
        .filter((row) => {
          if (statusFilter !== 'all' && row.effectiveStatus !== statusFilter) {
            return false
          }
          if (!q) return true
          return (
            row.id.toLowerCase().includes(q) ||
            String(row.orderId || '').toLowerCase().includes(q) ||
            row.shopName.toLowerCase().includes(q) ||
            String(row.shopId || '').toLowerCase().includes(q) ||
            String(row.userId || '').toLowerCase().includes(q) ||
            String(row.shopOwnerId || '').toLowerCase().includes(q) ||
            String(row.cardLast4 || '').includes(q) ||
            String(row.amount || '').includes(q)
          )
        })

      const summary = {
        totalCount: enriched.length,
        paidCount: enriched.filter((r) => r.effectiveStatus === 'paid').length,
        pendingCount: enriched.filter((r) => r.effectiveStatus === 'pending').length,
        expiredCount: enriched.filter((r) => r.effectiveStatus === 'expired').length,
        rejectedCount: enriched.filter((r) => r.effectiveStatus === 'rejected').length,
        totalVolume: enriched
          .filter((r) => r.effectiveStatus === 'paid')
          .reduce((sum, r) => sum + (Number(r.amount) || 0), 0),
        failedWebhooksCount: enriched.filter((r) => r.lastWebhook?.status === 'failed').length,
      }

      return NextResponse.json({
        ok: true,
        payments: enriched.slice(0, limit),
        summary,
        shops: allShops.map((s) => ({ id: s.id, name: s.name, userId: s.userId })),
      })
    }

    // ------------------------------------------------------------------
    // 2. SINGLE PAYMENT DETAIL (with delivery logs, audit logs, userbot)
    // ------------------------------------------------------------------
    if (view === 'payment_detail') {
      const paymentId = (url.searchParams.get('paymentId') || '').trim()
      if (!paymentId) {
        return NextResponse.json({ ok: false, error: 'paymentId kiritilmadi' }, { status: 400 })
      }

      const rows = await db.select().from(payments).where(eq(payments.id, paymentId)).limit(1)
      const payment = rows[0]
      if (!payment) {
        return NextResponse.json({ ok: false, error: 'To‘lov topilmadi' }, { status: 404 })
      }

      let shop: any = null
      if (payment.shopId && payment.shopId !== 'system_tariff') {
        const sRows = await db
          .select()
          .from(shops)
          .where(or(eq(shops.id, payment.shopId), eq(shops.slug, payment.shopId)))
          .limit(1)
        shop = sRows[0] || null
      }

      const ownerId = shop?.userId || payment.userId
      const userbotRows = ownerId
        ? await db
            .select()
            .from(userbotConnections)
            .where(eq(userbotConnections.userId, ownerId))
            .orderBy(desc(userbotConnections.updatedAt))
        : []
      const logs = await db
        .select()
        .from(deliveryLogs)
        .where(eq(deliveryLogs.paymentId, payment.id))
        .orderBy(desc(deliveryLogs.createdAt))
        .limit(50)
      const audits = await db
        .select()
        .from(auditLogs)
        .where(eq(auditLogs.resourceId, payment.id))
        .orderBy(desc(auditLogs.createdAt))
        .limit(30)

      const origin = getPublicOrigin(request) || 'https://paygo-pearl.vercel.app'
      const effectiveStatus = computeEffectiveStatus(payment.status, payment.expiresAt)
      const resolvedOrderId =
        payment.orderId || extractOrderIdFromMessage(payment.sourceMessage) || null

      return NextResponse.json({
        ok: true,
        payment: {
          ...payment,
          effectiveStatus,
          orderId: resolvedOrderId,
          effectiveWebhookUrl: payment.webhookUrl || shop?.webhookUrl || null,
          payUrl: `${origin}/pay/${payment.id}`,
          receiptUrl: `${origin}/pay/${payment.id}/receipt`,
          receiptPdfUrl: `${origin}/api/pay/${payment.id}/receipt?download=1`,
        },
        shop: sanitizeShop(shop),
        userbots: userbotRows.map(sanitizeUserbot),
        deliveryLogs: logs,
        auditLogs: audits,
      })
    }

    // ------------------------------------------------------------------
    // 3. SHOPS & USERS HEALTH SUMMARY (fast lookup map for admin tables)
    // ------------------------------------------------------------------
    if (view === 'shops_health') {
      const [allShops, allPayments, allConns, allBiz, allKeys] = await Promise.all([
        db.select().from(shops),
        db
          .select({
            id: payments.id,
            shopId: payments.shopId,
            userId: payments.userId,
            amount: payments.amount,
            status: payments.status,
            isTest: payments.isTest,
            expiresAt: payments.expiresAt,
            createdAt: payments.createdAt,
          })
          .from(payments)
          .orderBy(desc(payments.createdAt))
          .limit(1000),
        db.select().from(userbotConnections).orderBy(desc(userbotConnections.updatedAt)),
        db.select().from(businessConnections).orderBy(desc(businessConnections.updatedAt)),
        db
          .select({
            id: storeApiKeys.id,
            shopId: storeApiKeys.shopId,
            userId: storeApiKeys.userId,
            active: storeApiKeys.active,
            lastUsedAt: storeApiKeys.lastUsedAt,
          })
          .from(storeApiKeys),
      ])

      const paymentIds = allPayments.slice(0, 400).map((p) => p.id)
      const webhookByShop = new Map<string, any>()
      if (paymentIds.length > 0) {
        const payShopMap = new Map<string, string>()
        for (const p of allPayments) payShopMap.set(p.id, p.shopId)

        const wLogs = await db
          .select()
          .from(deliveryLogs)
          .where(inArray(deliveryLogs.paymentId, paymentIds))
          .orderBy(desc(deliveryLogs.createdAt))
        for (const l of wLogs) {
          if (l.target !== 'webhook') continue
          const sId = payShopMap.get(l.paymentId)
          if (sId && !webhookByShop.has(sId)) {
            webhookByShop.set(sId, {
              status: l.status,
              response: String(l.response || '').slice(0, 140),
              createdAt: l.createdAt,
            })
          }
        }
      }

      const shopHealth: Record<string, any> = {}
      const userSummary: Record<string, any> = {}

      const ensureUser = (uid: string) => {
        if (!userSummary[uid]) {
          userSummary[uid] = {
            shopsCount: 0,
            approvedShopsCount: 0,
            totalPayments: 0,
            paidPayments: 0,
            pendingPayments: 0,
            totalVolume: 0,
            userbotStatus: 'none',
            userbotError: null,
            userbotLastEventAt: null,
            businessBotActive: false,
            lastActivityAt: null,
          }
        }
        return userSummary[uid]
      }

      for (const s of allShops) {
        const cards = getShopCards(s)
        const conn =
          allConns.find((c) => c.shopId === s.id) ||
          allConns.find((c) => c.userId === s.userId) ||
          null
        const biz = allBiz.find((b) => b.userId === s.userId && b.isEnabled) || null
        const keys = allKeys.filter((k) => k.shopId === s.id && k.active)

        shopHealth[s.id] = {
          cardsCount: cards.length,
          hasVirtualCard: cards.some((c) => c.isVirtual),
          cardRotationIndex: Number(s.cardRotationIndex || 0),
          totalPayments: 0,
          paidPayments: 0,
          pendingPayments: 0,
          expiredPayments: 0,
          totalVolume: 0,
          lastPaymentAt: null,
          lastWebhook: webhookByShop.get(s.id) || null,
          activeApiKeysCount: keys.length,
          userbotStatus: conn?.status || (s.userbotSession ? 'legacy' : 'none'),
          userbotError: conn?.error || null,
          userbotLastEventAt: conn?.lastEventAt || null,
          businessBotActive: Boolean(biz),
        }

        if (s.userId) {
          const us = ensureUser(s.userId)
          us.shopsCount++
          if (s.approved) us.approvedShopsCount++
        }
      }

      for (const c of allConns) {
        if (!c.userId) continue
        const us = ensureUser(c.userId)
        if (us.userbotStatus === 'none' || (c.status === 'active' && us.userbotStatus !== 'active')) {
          us.userbotStatus = c.status
          us.userbotError = c.error || null
          us.userbotLastEventAt = c.lastEventAt || null
        } else if (us.userbotStatus !== 'active' && c.status === 'error') {
          us.userbotStatus = 'error'
          us.userbotError = c.error || null
        }
      }

      for (const b of allBiz) {
        if (b.userId && b.isEnabled) {
          ensureUser(b.userId).businessBotActive = true
        }
      }

      const shopOwnerMap = new Map<string, string>()
      for (const s of allShops) {
        if (s.userId) shopOwnerMap.set(s.id, s.userId)
      }

      for (const p of allPayments) {
        const eff = computeEffectiveStatus(p.status, p.expiresAt)
        const sh = shopHealth[p.shopId]
        if (sh) {
          sh.totalPayments++
          if (eff === 'paid') {
            sh.paidPayments++
            sh.totalVolume += Number(p.amount) || 0
          } else if (eff === 'pending') {
            sh.pendingPayments++
          } else if (eff === 'expired') {
            sh.expiredPayments++
          }
          if (!sh.lastPaymentAt) sh.lastPaymentAt = p.createdAt
        }

        const ownerUid = shopOwnerMap.get(p.shopId) || p.userId
        if (ownerUid) {
          const us = ensureUser(ownerUid)
          us.totalPayments++
          if (eff === 'paid') {
            us.paidPayments++
            us.totalVolume += Number(p.amount) || 0
          } else if (eff === 'pending') {
            us.pendingPayments++
          }
          if (!us.lastActivityAt) us.lastActivityAt = p.createdAt
        }
      }

      return NextResponse.json({
        ok: true,
        shopHealth,
        userSummary,
      })
    }

    // ------------------------------------------------------------------
    // 4. SINGLE SHOP DETAIL (cards, userbot, webhook logs, payments)
    // ------------------------------------------------------------------
    if (view === 'shop_detail') {
      const shopId = (url.searchParams.get('shopId') || '').trim()
      if (!shopId) {
        return NextResponse.json({ ok: false, error: 'shopId kiritilmadi' }, { status: 400 })
      }

      const shopRows = await db
        .select()
        .from(shops)
        .where(or(eq(shops.id, shopId), eq(shops.slug, shopId)))
        .limit(1)
      const shop = shopRows[0]
      if (!shop) {
        return NextResponse.json({ ok: false, error: 'Do‘kon topilmadi' }, { status: 404 })
      }

      const [ownerRows, shopPayments, userbotRows, bizRows, keyRows, recentAudits] =
        await Promise.all([
          db.select().from(userProfiles).where(eq(userProfiles.telegramId, shop.userId)).limit(1),
          db
            .select()
            .from(payments)
            .where(eq(payments.shopId, shop.id))
            .orderBy(desc(payments.createdAt))
            .limit(80),
          db
            .select()
            .from(userbotConnections)
            .where(or(eq(userbotConnections.shopId, shop.id), eq(userbotConnections.userId, shop.userId)))
            .orderBy(desc(userbotConnections.updatedAt)),
          db
            .select()
            .from(businessConnections)
            .where(eq(businessConnections.userId, shop.userId))
            .orderBy(desc(businessConnections.updatedAt)),
          db
            .select({
              id: storeApiKeys.id,
              key: storeApiKeys.key,
              active: storeApiKeys.active,
              lastUsedAt: storeApiKeys.lastUsedAt,
              createdAt: storeApiKeys.createdAt,
            })
            .from(storeApiKeys)
            .where(eq(storeApiKeys.shopId, shop.id))
            .orderBy(desc(storeApiKeys.createdAt)),
          db
            .select()
            .from(auditLogs)
            .where(eq(auditLogs.resourceId, shop.id))
            .orderBy(desc(auditLogs.createdAt))
            .limit(20),
        ])

      const payIds = shopPayments.map((p) => p.id)
      const logs =
        payIds.length > 0
          ? await db
              .select()
              .from(deliveryLogs)
              .where(inArray(deliveryLogs.paymentId, payIds))
              .orderBy(desc(deliveryLogs.createdAt))
              .limit(60)
          : []

      const lastWebhookByPay = new Map<string, any>()
      for (const l of logs) {
        if (l.target === 'webhook' && !lastWebhookByPay.has(l.paymentId)) {
          lastWebhookByPay.set(l.paymentId, {
            status: l.status,
            response: String(l.response || '').slice(0, 160),
            createdAt: l.createdAt,
          })
        }
      }

      const enrichedPayments = shopPayments.map((p) => ({
        id: p.id,
        orderId: p.orderId || extractOrderIdFromMessage(p.sourceMessage) || null,
        userId: p.userId,
        amount: p.amount,
        currency: p.currency || 'UZS',
        status: p.status,
        effectiveStatus: computeEffectiveStatus(p.status, p.expiresAt),
        isTest: Boolean(p.isTest),
        cardLast4: p.cardLast4 || shop.cardLast4 || null,
        isVirtualCard: Boolean(p.isVirtualCard),
        createdAt: p.createdAt,
        matchedAt: p.matchedAt,
        expiresAt: p.expiresAt,
        lastWebhook: lastWebhookByPay.get(p.id) || null,
      }))

      const paidRows = enrichedPayments.filter((p) => p.effectiveStatus === 'paid')
      const stats = {
        totalPayments: enrichedPayments.length,
        paidPayments: paidRows.length,
        pendingPayments: enrichedPayments.filter((p) => p.effectiveStatus === 'pending').length,
        expiredPayments: enrichedPayments.filter((p) => p.effectiveStatus === 'expired').length,
        totalVolume: paidRows.reduce((sum, p) => sum + (Number(p.amount) || 0), 0),
        failedWebhooks: logs.filter((l) => l.target === 'webhook' && l.status === 'failed').length,
      }

      return NextResponse.json({
        ok: true,
        shop: sanitizeShop(shop),
        owner: ownerRows[0] || { telegramId: shop.userId, tier: 'free', termsAccepted: true },
        stats,
        userbots: userbotRows.map(sanitizeUserbot),
        businessBots: bizRows,
        apiKeys: keyRows.map((k) => ({
          id: k.id,
          keyPreview: maskApiKey(k.key),
          active: k.active,
          lastUsedAt: k.lastUsedAt,
          createdAt: k.createdAt,
        })),
        payments: enrichedPayments,
        webhookLogs: logs.slice(0, 40),
        auditLogs: recentAudits,
      })
    }

    // ------------------------------------------------------------------
    // 5. SINGLE USER DETAIL (profile, shops, connections, transactions)
    // ------------------------------------------------------------------
    if (view === 'user_detail') {
      const targetUserId = (url.searchParams.get('userId') || '').trim()
      if (!targetUserId) {
        return NextResponse.json({ ok: false, error: 'userId kiritilmadi' }, { status: 400 })
      }

      const [profileRows, roleRows, userShops, userbotRows, bizRows] = await Promise.all([
        db.select().from(userProfiles).where(eq(userProfiles.telegramId, targetUserId)).limit(1),
        db.select().from(systemRoles).where(eq(systemRoles.telegramId, targetUserId)).limit(1),
        db.select().from(shops).where(eq(shops.userId, targetUserId)).orderBy(desc(shops.createdAt)),
        db
          .select()
          .from(userbotConnections)
          .where(eq(userbotConnections.userId, targetUserId))
          .orderBy(desc(userbotConnections.updatedAt)),
        db
          .select()
          .from(businessConnections)
          .where(eq(businessConnections.userId, targetUserId))
          .orderBy(desc(businessConnections.updatedAt)),
      ])

      const shopIds = userShops.map((s) => s.id)
      const userPayments =
        shopIds.length > 0
          ? await db
              .select()
              .from(payments)
              .where(or(eq(payments.userId, targetUserId), inArray(payments.shopId, shopIds)))
              .orderBy(desc(payments.createdAt))
              .limit(80)
          : await db
              .select()
              .from(payments)
              .where(eq(payments.userId, targetUserId))
              .orderBy(desc(payments.createdAt))
              .limit(80)

      const payIds = userPayments.map((p) => p.id)
      const wLogs =
        payIds.length > 0
          ? await db
              .select()
              .from(deliveryLogs)
              .where(inArray(deliveryLogs.paymentId, payIds))
              .orderBy(desc(deliveryLogs.createdAt))
          : []
      const lastWebhookMap = new Map<string, any>()
      for (const l of wLogs) {
        if (l.target === 'webhook' && !lastWebhookMap.has(l.paymentId)) {
          lastWebhookMap.set(l.paymentId, {
            status: l.status,
            response: String(l.response || '').slice(0, 140),
            createdAt: l.createdAt,
          })
        }
      }

      const shopNameMap = new Map<string, string>()
      for (const s of userShops) shopNameMap.set(s.id, s.name)

      const enrichedPayments = userPayments.map((p) => ({
        id: p.id,
        shopId: p.shopId,
        shopName:
          p.shopId === 'system_tariff'
            ? 'PayGo Tariflar'
            : shopNameMap.get(p.shopId) || p.shopId,
        orderId: p.orderId || extractOrderIdFromMessage(p.sourceMessage) || null,
        amount: p.amount,
        currency: p.currency || 'UZS',
        status: p.status,
        effectiveStatus: computeEffectiveStatus(p.status, p.expiresAt),
        isTest: Boolean(p.isTest),
        cardLast4: p.cardLast4 || null,
        createdAt: p.createdAt,
        matchedAt: p.matchedAt,
        lastWebhook: lastWebhookMap.get(p.id) || null,
      }))

      const paidRows = enrichedPayments.filter((p) => p.effectiveStatus === 'paid')

      return NextResponse.json({
        ok: true,
        user: profileRows[0] || {
          telegramId: targetUserId,
          tier: 'free',
          termsAccepted: false,
          referralCount: 0,
          rewardedDays: 0,
        },
        role: isSuperAdminTelegramId(targetUserId)
          ? 'superadmin'
          : roleRows[0]?.role || 'user',
        stats: {
          shopsCount: userShops.length,
          totalPayments: enrichedPayments.length,
          paidPayments: paidRows.length,
          pendingPayments: enrichedPayments.filter((p) => p.effectiveStatus === 'pending').length,
          totalVolume: paidRows.reduce((sum, p) => sum + (Number(p.amount) || 0), 0),
        },
        shops: userShops.map((s) => {
          const sPays = enrichedPayments.filter((p) => p.shopId === s.id)
          return {
            ...sanitizeShop(s),
            paymentsCount: sPays.length,
            paidCount: sPays.filter((p) => p.effectiveStatus === 'paid').length,
            volume: sPays
              .filter((p) => p.effectiveStatus === 'paid')
              .reduce((sum, p) => sum + (Number(p.amount) || 0), 0),
          }
        }),
        userbots: userbotRows.map(sanitizeUserbot),
        businessBots: bizRows,
        payments: enrichedPayments,
      })
    }

    return NextResponse.json({ ok: false, error: 'Noma’lum ko‘rinish (view)' }, { status: 400 })
  } catch (error: any) {
    console.error('Admin support GET error:', error)
    return NextResponse.json(
      { ok: false, error: error?.message || 'Server xatosi' },
      { status: 500 }
    )
  }
}

export async function POST(request: Request) {
  const auth = await requireStrictAdmin(request)
  if (!auth.ok) {
    return NextResponse.json({ ok: false, error: auth.error }, { status: auth.status })
  }

  try {
    const body = await request.json().catch(() => ({}))
    const action = String(body?.action || '').trim()

    // ------------------------------------------------------------------
    // 1. FORCE SYNC USERBOT FOR A CUSTOMER / SHOP
    // ------------------------------------------------------------------
    if (action === 'sync_userbot') {
      const targetShopId = body.shopId ? String(body.shopId).trim() : undefined
      let targetUserId = body.userId ? String(body.userId).trim() : undefined

      if (!targetUserId && targetShopId) {
        const sRows = await db.select().from(shops).where(eq(shops.id, targetShopId)).limit(1)
        targetUserId = sRows[0]?.userId
      }

      if (!targetUserId) {
        return NextResponse.json(
          { ok: false, error: 'userId yoki shopId talab qilinadi' },
          { status: 400 }
        )
      }

      const syncResult = await syncUserbotMessagesForShop({
        userId: targetUserId,
        shopId: targetShopId,
        force: true,
      })

      await writeAdminAudit(auth.telegramId, 'admin_sync_userbot', 'user', targetUserId, {
        shopId: targetShopId || null,
        synced: syncResult.synced,
        matched: syncResult.matched,
        paymentId: syncResult.paymentId || null,
        reason: syncResult.reason || null,
        disconnected: Boolean(syncResult.disconnected),
      })

      return NextResponse.json({
        ok: true,
        result: syncResult,
        message: syncResult.matched
          ? `Yangi to‘lov topildi va tasdiqlandi${syncResult.paymentId ? `: ${syncResult.paymentId}` : ''}!`
          : syncResult.disconnected
          ? 'Userbot aloqasi uzilgan! Mijoz userbotni qayta ulashi kerak.'
          : syncResult.reason
          ? `Sinxronlash natijasi: ${syncResult.reason}`
          : 'Sinxronlash yakunlandi, yangi mos keluvchi xabar topilmadi.',
      })
    }

    // ------------------------------------------------------------------
    // 2. RESEND WEBHOOK FOR AN EXISTING PAYMENT
    // ------------------------------------------------------------------
    if (action === 'resend_webhook') {
      const paymentId = String(body.paymentId || '').trim()
      if (!paymentId) {
        return NextResponse.json({ ok: false, error: 'paymentId kiritilmadi' }, { status: 400 })
      }

      const rows = await db.select().from(payments).where(eq(payments.id, paymentId)).limit(1)
      const payment = rows[0]
      if (!payment) {
        return NextResponse.json({ ok: false, error: 'To‘lov topilmadi' }, { status: 404 })
      }

      const shopRows = payment.shopId
        ? await db.select().from(shops).where(eq(shops.id, payment.shopId)).limit(1)
        : []
      const shop = shopRows[0] || null
      const targetUrl = String(body.webhookUrl || payment.webhookUrl || shop?.webhookUrl || '').trim()

      const urlCheck = validateWebhookUrl(targetUrl)
      if (!urlCheck.ok || !urlCheck.url) {
        return NextResponse.json(
          { ok: false, error: urlCheck.error || 'Webhook URL o‘rnatilmagan yoki noto‘g‘ri' },
          { status: 400 }
        )
      }

      const webhookSecret = process.env.PAYBOT_WORKER_SECRET || 'paybot-secret-dev'
      const matchedAtIso = (payment.matchedAt ? new Date(payment.matchedAt) : new Date()).toISOString()
      const origin = getPublicOrigin(request) || 'https://paygo-pearl.vercel.app'
      const payload = buildWebhookEventPayload(payment, shop, matchedAtIso, origin, webhookSecret)
      const result = await deliverWebhook(urlCheck.url, webhookSecret, payload)

      await db.insert(deliveryLogs).values({
        id: `log_${randomUUID().replace(/-/g, '').slice(0, 12)}`,
        paymentId: payment.id,
        target: 'webhook',
        status: result.ok ? 'success' : 'failed',
        response: `[Admin qayta yubordi] HTTP ${result.status} - ${result.response}`,
        createdAt: new Date(),
      })

      await writeAdminAudit(auth.telegramId, 'admin_resend_webhook', 'payment', payment.id, {
        webhookUrl: urlCheck.url,
        httpStatus: result.status,
        ok: result.ok,
      })

      return NextResponse.json({
        ok: result.ok,
        status: result.status,
        response: result.response,
        message: result.ok
          ? `Webhook muvaffaqiyatli qayta yuborildi (HTTP ${result.status})`
          : `Webhook yetkazib bo‘lmadi (HTTP ${result.status || 0}): ${result.response || 'xatolik'}`,
      })
    }

    // ------------------------------------------------------------------
    // 3. SEND TEST WEBHOOK TO A SHOP URL (SSRF-safe)
    // ------------------------------------------------------------------
    if (action === 'test_webhook') {
      const shopId = String(body.shopId || '').trim()
      let webhookUrl = String(body.webhookUrl || '').trim()

      let shop: any = null
      if (shopId) {
        const sRows = await db.select().from(shops).where(eq(shops.id, shopId)).limit(1)
        shop = sRows[0] || null
        if (!webhookUrl && shop?.webhookUrl) {
          webhookUrl = shop.webhookUrl
        }
      }

      const urlCheck = validateWebhookUrl(webhookUrl)
      if (!urlCheck.ok || !urlCheck.url) {
        return NextResponse.json(
          { ok: false, error: urlCheck.error || 'Webhook URL noto‘g‘ri' },
          { status: 400 }
        )
      }

      const webhookSecret = process.env.PAYBOT_WORKER_SECRET || 'paybot-secret-dev'
      const testPayId = `pay_admin_test_${randomUUID().replace(/-/g, '').slice(0, 8)}`
      const eventPayload: PaymentEvent = {
        eventId: `evt_test_${randomUUID().replace(/-/g, '').slice(0, 12)}`,
        event: 'payment.paid',
        type: 'payment.paid',
        createdAt: new Date().toISOString(),
        shop: {
          id: shop?.id || shopId || 'test_shop',
          name: shop?.name || 'PayGo Test Do‘kon',
          cardNumber: shop?.cardNumber || '9860350123453587',
          cardLast4: shop?.cardLast4 || '3587',
          cardOwner: shop?.accountOwner || 'Hisob egasi',
        },
        payment: {
          id: testPayId,
          shopId: shop?.id || shopId || 'test_shop',
          orderId: `test_order_${Date.now()}`,
          amount: 1000,
          currency: 'UZS',
          status: 'paid',
          cardLast4: shop?.cardLast4 || '3587',
          isTest: true,
          matchedAt: new Date().toISOString(),
        },
        signature: signPayload(JSON.stringify({ id: testPayId, amount: 1000 }), webhookSecret),
      }

      const result = await deliverWebhook(urlCheck.url, webhookSecret, eventPayload)
      await writeAdminAudit(auth.telegramId, 'admin_test_webhook', 'shop', shopId || 'unknown', {
        webhookUrl: urlCheck.url,
        httpStatus: result.status,
        ok: result.ok,
      })

      return NextResponse.json({
        ok: result.ok,
        status: result.status,
        response: result.response,
        message: result.ok
          ? `Sinov webhook yetkazildi (HTTP ${result.status})`
          : `Sinov webhook xatosi (HTTP ${result.status || 0}): ${result.response || 'ulanib bo‘lmadi'}`,
      })
    }

    // ------------------------------------------------------------------
    // 4. MANUAL CONFIRM PAYMENT (pending/expired -> paid)
    // ------------------------------------------------------------------
    if (action === 'manual_confirm_payment') {
      const paymentId = String(body.paymentId || '').trim()
      const note = String(body.note || '').trim().slice(0, 240)
      const sendWebhook = body.sendWebhook !== false
      const notifyMerchant = body.notifyMerchant !== false

      if (!paymentId) {
        return NextResponse.json({ ok: false, error: 'paymentId kiritilmadi' }, { status: 400 })
      }

      const existingRows = await db.select().from(payments).where(eq(payments.id, paymentId)).limit(1)
      const existing = existingRows[0]
      if (!existing) {
        return NextResponse.json({ ok: false, error: 'To‘lov topilmadi' }, { status: 404 })
      }
      if (existing.status === 'paid') {
        return NextResponse.json({ ok: true, message: 'Ushbu to‘lov allaqachon tasdiqlangan' })
      }

      const matchedAt = new Date()
      const preservedOrderId =
        existing.orderId || extractOrderIdFromMessage(existing.sourceMessage) || undefined
      const sourceNote = note
        ? `Admin (${auth.telegramId}) qo‘lda tasdiqladi: ${note}`
        : `Admin (${auth.telegramId}) tomonidan qo‘lda tasdiqlandi`

      const claimed = await db
        .update(payments)
        .set({
          status: 'paid',
          matchedAt,
          ...(preservedOrderId ? { orderId: preservedOrderId } : {}),
          sourceMessage: existing.sourceMessage
            ? `${existing.sourceMessage}\n---\n${sourceNote}`
            : sourceNote,
        })
        .where(and(eq(payments.id, paymentId), or(eq(payments.status, 'pending'), eq(payments.status, 'expired'), eq(payments.status, 'rejected'))))
        .returning()

      if (!claimed.length) {
        return NextResponse.json({ ok: false, error: 'To‘lov holatini yangilab bo‘lmadi' }, { status: 409 })
      }

      const shopRows = existing.shopId
        ? await db.select().from(shops).where(eq(shops.id, existing.shopId)).limit(1)
        : []
      const shop = shopRows[0] || null

      let webhookInfo: { ok: boolean; status: number } | null = null
      const targetUrl = existing.webhookUrl || shop?.webhookUrl || ''
      if (sendWebhook && targetUrl) {
        const urlCheck = validateWebhookUrl(targetUrl)
        if (urlCheck.ok && urlCheck.url) {
          const secret = process.env.PAYBOT_WORKER_SECRET || 'paybot-secret-dev'
          const origin = getPublicOrigin(request) || 'https://paygo-pearl.vercel.app'
          const payload = buildWebhookEventPayload(
            { ...existing, orderId: preservedOrderId, matchedAt },
            shop,
            matchedAt.toISOString(),
            origin,
            secret
          )
          const whRes = await deliverWebhook(urlCheck.url, secret, payload)
          webhookInfo = { ok: whRes.ok, status: whRes.status }
          await db.insert(deliveryLogs).values({
            id: `log_${randomUUID().replace(/-/g, '').slice(0, 12)}`,
            paymentId: existing.id,
            target: 'webhook',
            status: whRes.ok ? 'success' : 'failed',
            response: `[Admin qo‘lda tasdiqladi] HTTP ${whRes.status} - ${whRes.response}`,
            createdAt: new Date(),
          })
        }
      }

      if (notifyMerchant && shop?.userId && /^\d+$/.test(shop.userId)) {
        await sendTelegramMessage(
          shop.userId,
          `✅ <b>To‘lov Admin Tomonidan Tasdiqlandi!</b>\n\n` +
            `🏪 <b>Do‘kon:</b> ${shop.name}\n` +
            `💰 <b>Summa:</b> <code>${existing.amount.toLocaleString('uz-UZ')}</code> UZS\n` +
            `🆔 <b>To‘lov ID:</b> <code>${existing.id}</code>\n` +
            (preservedOrderId ? `🧾 <b>Buyurtma ID:</b> <code>${preservedOrderId}</code>\n` : '') +
            (webhookInfo ? `🔗 <b>Webhook:</b> ${webhookInfo.ok ? `✅ HTTP ${webhookInfo.status}` : `❌ HTTP ${webhookInfo.status}`}\n` : '') +
            (note ? `📝 <b>Izoh:</b> ${note.replace(/</g, '&lt;').replace(/>/g, '&gt;')}\n` : '')
        )
      }

      await writeAdminAudit(auth.telegramId, 'admin_manual_confirm_payment', 'payment', existing.id, {
        amount: existing.amount,
        shopId: existing.shopId,
        note: note || null,
        webhookSent: Boolean(webhookInfo),
        webhookOk: webhookInfo?.ok ?? null,
      })

      return NextResponse.json({
        ok: true,
        webhook: webhookInfo,
        message: webhookInfo
          ? `To‘lov tasdiqlandi (Webhook: HTTP ${webhookInfo.status})`
          : 'To‘lov muvaffaqiyatli tasdiqlandi!',
      })
    }

    // ------------------------------------------------------------------
    // 5. EXTEND PAYMENT EXPIRY
    // ------------------------------------------------------------------
    if (action === 'extend_payment') {
      const paymentId = String(body.paymentId || '').trim()
      const rawMin = Number(body.minutes || 60)
      const minutes = Math.max(5, Math.min(1440, Number.isFinite(rawMin) ? Math.floor(rawMin) : 60))

      if (!paymentId) {
        return NextResponse.json({ ok: false, error: 'paymentId kiritilmadi' }, { status: 400 })
      }

      const newExpiresAt = new Date(Date.now() + minutes * 60 * 1000)
      await db
        .update(payments)
        .set({ expiresAt: newExpiresAt, status: 'pending' })
        .where(eq(payments.id, paymentId))

      await writeAdminAudit(auth.telegramId, 'admin_extend_payment', 'payment', paymentId, {
        minutes,
        newExpiresAt: newExpiresAt.toISOString(),
      })

      return NextResponse.json({
        ok: true,
        expiresAt: newExpiresAt.toISOString(),
        message: `To‘lov muddati +${minutes} daqiqaga uzaytirildi`,
      })
    }

    // ------------------------------------------------------------------
    // 6. REJECT PENDING PAYMENT
    // ------------------------------------------------------------------
    if (action === 'reject_payment') {
      const paymentId = String(body.paymentId || '').trim()
      if (!paymentId) {
        return NextResponse.json({ ok: false, error: 'paymentId kiritilmadi' }, { status: 400 })
      }

      const updated = await db
        .update(payments)
        .set({ status: 'rejected' })
        .where(and(eq(payments.id, paymentId), eq(payments.status, 'pending')))
        .returning()

      if (!updated.length) {
        return NextResponse.json(
          { ok: false, error: 'Faqat kutilayotgan to‘lovni rad etish mumkin' },
          { status: 400 }
        )
      }

      await writeAdminAudit(auth.telegramId, 'admin_reject_payment', 'payment', paymentId, {
        reason: String(body.reason || '').slice(0, 200) || null,
      })

      return NextResponse.json({ ok: true, message: 'To‘lov rad etildi' })
    }

    // ------------------------------------------------------------------
    // 7. RESET CARD ROTATION INDEX
    // ------------------------------------------------------------------
    if (action === 'reset_card_rotation') {
      const shopId = String(body.shopId || '').trim()
      if (!shopId) {
        return NextResponse.json({ ok: false, error: 'shopId kiritilmadi' }, { status: 400 })
      }

      await db.update(shops).set({ cardRotationIndex: 0 }).where(eq(shops.id, shopId))
      await writeAdminAudit(auth.telegramId, 'admin_reset_card_rotation', 'shop', shopId, {})

      return NextResponse.json({ ok: true, message: 'Karta navbati 1-kartadan boshlanadigan qilib tiklandi' })
    }

    // ------------------------------------------------------------------
    // 8. UPDATE SHOP SETTINGS (with URL validation & audit logging)
    // ------------------------------------------------------------------
    if (action === 'update_shop_settings') {
      const shopId = String(body.shopId || '').trim()
      if (!shopId) {
        return NextResponse.json({ ok: false, error: 'shopId kiritilmadi' }, { status: 400 })
      }

      const updateData: Record<string, any> = {}
      if (body.name !== undefined) {
        const cleanName = String(body.name).trim()
        if (!cleanName) {
          return NextResponse.json({ ok: false, error: 'Do‘kon nomi bo‘sh bo‘lishi mumkin emas' }, { status: 400 })
        }
        updateData.name = cleanName.slice(0, 120)
      }
      if (body.description !== undefined) {
        updateData.description = String(body.description || '').trim().slice(0, 400) || null
      }
      if (body.cardNumber !== undefined) {
        const cleanCard = String(body.cardNumber).replace(/\D/g, '')
        if (cleanCard.length < 16) {
          return NextResponse.json({ ok: false, error: 'Karta raqami 16 xonali bo‘lishi kerak' }, { status: 400 })
        }
        updateData.cardNumber = cleanCard.slice(0, 16)
        updateData.cardLast4 = cleanCard.slice(0, 16).slice(-4)
      }
      if (body.accountOwner !== undefined) {
        updateData.accountOwner = String(body.accountOwner || '').trim().slice(0, 100) || null
      }
      if (body.cardBank !== undefined) {
        updateData.cardBank = String(body.cardBank || 'HUMOCARD').trim().slice(0, 40)
      }
      if (body.telegramChannelId !== undefined) {
        updateData.telegramChannelId = String(body.telegramChannelId || '').trim().slice(0, 80) || null
      }
      if (body.webhookUrl !== undefined) {
        const rawWh = String(body.webhookUrl || '').trim()
        if (!rawWh) {
          updateData.webhookUrl = null
        } else {
          const check = validateWebhookUrl(rawWh)
          if (!check.ok || !check.url) {
            return NextResponse.json({ ok: false, error: check.error || 'Webhook URL noto‘g‘ri' }, { status: 400 })
          }
          updateData.webhookUrl = check.url
        }
      }
      if (body.returnUrl !== undefined) {
        const check = safeHttpUrl(body.returnUrl)
        if (!check.ok) {
          return NextResponse.json({ ok: false, error: check.error || 'Return URL noto‘g‘ri' }, { status: 400 })
        }
        updateData.returnUrl = check.value
      }
      if (body.logoUrl !== undefined) {
        const check = safeHttpUrl(body.logoUrl)
        if (!check.ok) {
          return NextResponse.json({ ok: false, error: check.error || 'Logo URL noto‘g‘ri' }, { status: 400 })
        }
        updateData.logoUrl = check.value
      }
      if (body.approved !== undefined) {
        updateData.approved = Boolean(body.approved)
      }
      if (body.tier !== undefined) {
        updateData.tier = body.tier === 'premium' ? 'premium' : 'free'
      }

      if (Object.keys(updateData).length === 0) {
        return NextResponse.json({ ok: false, error: 'O‘zgartirish uchun ma’lumot berilmadi' }, { status: 400 })
      }

      await db.update(shops).set(updateData).where(eq(shops.id, shopId))
      await writeAdminAudit(auth.telegramId, 'admin_update_shop', 'shop', shopId, {
        fields: Object.keys(updateData),
      })

      return NextResponse.json({ ok: true, message: 'Do‘kon sozlamalari saqlandi!' })
    }

    // ------------------------------------------------------------------
    // 9. SEND DIRECT SUPPORT MESSAGE TO CUSTOMER VIA BOT
    // ------------------------------------------------------------------
    if (action === 'send_user_message') {
      const targetTgId = String(body.telegramId || '').trim()
      const messageText = String(body.text || '').trim()

      if (!targetTgId || !/^\d+$/.test(targetTgId)) {
        return NextResponse.json({ ok: false, error: 'To‘g‘ri Telegram ID kiritilmadi' }, { status: 400 })
      }
      if (!messageText || messageText.length > 2000) {
        return NextResponse.json({ ok: false, error: 'Xabar matni 1–2000 belgi bo‘lishi kerak' }, { status: 400 })
      }

      const escaped = messageText
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')

      const res = await sendTelegramMessage(
        targetTgId,
        `💬 <b>PayGo Qo‘llab-quvvatlash Xizmati:</b>\n\n${escaped}`
      )

      await writeAdminAudit(auth.telegramId, 'admin_send_user_dm', 'user', targetTgId, {
        ok: Boolean(res?.ok),
        length: messageText.length,
      })

      if (!res?.ok) {
        return NextResponse.json(
          { ok: false, error: 'Xabar yuborilmadi (mijoz botni bloklagan yoki Telegram API xatosi)' },
          { status: 502 }
        )
      }

      return NextResponse.json({ ok: true, message: `Xabar ${targetTgId} ga yuborildi!` })
    }

    return NextResponse.json({ ok: false, error: 'Noma’lum amal' }, { status: 400 })
  } catch (error: any) {
    console.error('Admin support POST error:', error)
    return NextResponse.json(
      { ok: false, error: error?.message || 'Server xatosi' },
      { status: 500 }
    )
  }
}
