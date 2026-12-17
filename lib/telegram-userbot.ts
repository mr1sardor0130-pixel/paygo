import { randomUUID } from 'node:crypto'
import { TelegramClient } from 'telegram'
import { StringSession } from 'telegram/sessions'
import { NewMessage } from 'telegram/events'
import { and, desc, eq, or } from 'drizzle-orm'
import { db, ensureDbSchema } from './db'
import { auditLogs, businessConnections, shops, userbotConnections } from './db/schema'
import { matchAndConfirmPayment } from './payment-matcher'
import { parseBankNotification } from './telegram-humo-parser'
import { sendTelegramMessage } from './telegram-notifier'

export type UserbotConfig = {
  apiId: number
  apiHash: string
  sessionString: string
  humoChatId?: string
  cardLast4?: string
  workerSecret?: string
  ingestUrl?: string
  shopId?: string
}

export type SyncResult = {
  synced: boolean
  matched: boolean
  paymentId?: string
  reason?: string
  disconnected?: boolean
}

export type UserbotHealth = {
  connected: boolean
  mode: 'business' | 'userbot' | 'none'
  status: 'active' | 'error' | 'disconnected'
  error: string | null
  lastEventAt: string | null
  needsReconnect: boolean
}

const globalForUserbot = globalThis as unknown as {
  __paygoUserbotClients?: Map<string, TelegramClient>
  __paygoUserbotSyncLock?: Map<string, Promise<SyncResult>>
  __paygoUserbotLastSync?: Map<string, number>
  __paygoUserbotFailures?: Map<string, number>
  __paygoUserbotLastAlert?: Map<string, number>
  __paygoUserbotFloodUntil?: Map<string, number>
}

const activeClients = (globalForUserbot.__paygoUserbotClients ??= new Map<string, TelegramClient>())
const syncLocks = (globalForUserbot.__paygoUserbotSyncLock ??= new Map<string, Promise<SyncResult>>())
const lastSyncMap = (globalForUserbot.__paygoUserbotLastSync ??= new Map<string, number>())
const failureCounts = (globalForUserbot.__paygoUserbotFailures ??= new Map<string, number>())
const lastAlertMap = (globalForUserbot.__paygoUserbotLastAlert ??= new Map<string, number>())
const floodUntilMap = (globalForUserbot.__paygoUserbotFloodUntil ??= new Map<string, number>())

const ALERT_COOLDOWN_MS = 30 * 60 * 1000 // 30 minutes anti-spam cooldown per disconnect incident
const CONSECUTIVE_FAILURE_THRESHOLD = 3

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return Promise.race([
    promise,
    new Promise<T>((_, reject) => setTimeout(() => reject(new Error(`${label}_timeout`)), ms)),
  ])
}

export function classifyUserbotError(rawError: unknown): {
  code: string
  fatal: boolean
  humanReason: string
  floodSeconds?: number
} {
  const raw = String((rawError as any)?.errorMessage || (rawError as any)?.message || rawError || 'unknown_error')
  const upper = raw.toUpperCase()

  if (upper.includes('AUTH_KEY_UNREGISTERED') || upper.includes('SESSION_REVOKED') || upper.includes('AUTH_KEY_INVALID')) {
    return {
      code: 'SESSION_REVOKED',
      fatal: true,
      humanReason: 'Telegram sessiyasi bekor qilingan yoki boshqa qurilmadan sessiya yakunlangan.',
    }
  }

  if (upper.includes('AUTH_KEY_DUPLICATED')) {
    return {
      code: 'AUTH_KEY_DUPLICATED',
      fatal: true,
      humanReason: 'Bir vaqtning o‘zida bir nechta joydan bitta sessiya ishlatilgani uchun Telegram ulanishni to‘xtatdi.',
    }
  }

  if (upper.includes('USER_DEACTIVATED') || upper.includes('USER_DEACTIVATED_BAN')) {
    return {
      code: 'USER_DEACTIVATED',
      fatal: true,
      humanReason: 'Telegram akkaunt bloklangan yoki o‘chirilgan.',
    }
  }

  if (upper.includes('SESSION_EXPIRED') || upper.includes('SESSION_PASSWORD_NEEDED')) {
    return {
      code: 'SESSION_EXPIRED',
      fatal: true,
      humanReason: 'Telegram sessiya muddati tugagan yoki qayta tasdiqlash talab etiladi.',
    }
  }

  if (upper.includes('API_ID_INVALID') || upper.includes('API_ID_PUBLISHED_FLOOD')) {
    return {
      code: 'API_ID_INVALID',
      fatal: true,
      humanReason: 'Telegram API ID yoki API Hash ma’lumotlari yaroqsiz.',
    }
  }

  const floodMatch = upper.match(/FLOOD_WAIT_(\d+)/)
  if (floodMatch) {
    const waitSec = Number(floodMatch[1]) || 60
    return {
      code: `FLOOD_WAIT_${waitSec}`,
      fatal: false,
      floodSeconds: waitSec,
      humanReason: `Telegram vaqtinchalik cheklov qo‘ydi (${waitSec} soniya kutish kerak).`,
    }
  }

  if (upper.includes('TIMEOUT') || upper.includes('ETIMEDOUT') || upper.includes('ECONNRESET')) {
    return {
      code: 'NETWORK_TIMEOUT',
      fatal: false,
      humanReason: 'Telegram serveri bilan ulanish vaqti tugadi yoki tarmoq uzildi.',
    }
  }

  return {
    code: raw.slice(0, 80),
    fatal: false,
    humanReason: `Aloqa xatosi: ${raw.slice(0, 120)}`,
  }
}

async function evictClient(userId: string) {
  const existing = activeClients.get(userId)
  if (existing) {
    try {
      await withTimeout(existing.disconnect(), 1500, 'disconnect')
    } catch {}
    activeClients.delete(userId)
  }
}

function attachIncomingHandler(client: TelegramClient, userId: string, config: UserbotConfig) {
  const marker = '__paygoHandlerAttached'
  if ((client as any)[marker]) return
  ;(client as any)[marker] = true

  client.addEventHandler(async (event) => {
    try {
      const message = event.message
      const text = message?.message ?? ''
      if (!text) return

      if (config.humoChatId && String(message.chatId) !== config.humoChatId) {
        return
      }

      const notification = parseBankNotification(text)
      if (!notification) return

      if (config.cardLast4 && notification.cardLast4 && config.cardLast4 !== notification.cardLast4) {
        return
      }

      await matchAndConfirmPayment({
        amount: notification.amount,
        cardLast4: notification.cardLast4,
        cardType: notification.cardType,
        provider: notification.provider,
        sourceMessage: text,
        ownerUserId: userId,
        shopIdHint: config.shopId,
        eventTimestampMs: message.date ? message.date * 1000 : Date.now(),
        enforceTimeWindow: false,
        dedupeKey: `tg:${String(message.chatId || 'live')}:${String(message.id || '')}`,
      })
    } catch (err) {
      console.error('Bank userbot message processing error:', err)
    }
  }, new NewMessage({ incoming: true }))
}

export async function startBankUserbot(userId: string, config: UserbotConfig) {
  await evictClient(userId)

  const client = new TelegramClient(
    new StringSession(config.sessionString),
    config.apiId,
    config.apiHash,
    { connectionRetries: 3 }
  )

  await withTimeout(client.connect(), 6500, 'telegram_connect')
  attachIncomingHandler(client, userId, config)
  activeClients.set(userId, client)
  failureCounts.set(userId, 0)
  floodUntilMap.delete(userId)

  return client
}

export const startHumoUserbot = startBankUserbot
export const stopBankUserbot = stopHumoUserbot

export function stopHumoUserbot(userId: string) {
  const existing = activeClients.get(userId)
  if (existing) {
    try {
      existing.disconnect()
    } catch {}
    activeClients.delete(userId)
  }
  failureCounts.delete(userId)
  floodUntilMap.delete(userId)
}

export function isUserbotActive(userId: string): boolean {
  const client = activeClients.get(userId)
  return Boolean(client && client.connected)
}

/**
 * Sends a deduplicated Telegram Bot alert to the merchant when their userbot disconnects.
 * Never spams: sends at most once per status transition or every 30 minutes while failing.
 */
export async function notifyUserbotDisconnected(params: {
  userId: string
  reason: string
  code: string
  fatal?: boolean
  previousStatus?: string | null
}): Promise<boolean> {
  const userId = String(params.userId || '').trim()
  if (!userId || !/^\d+$/.test(userId)) {
    return false
  }

  const now = Date.now()
  const memLast = lastAlertMap.get(userId) || 0
  if (now - memLast < ALERT_COOLDOWN_MS && params.previousStatus === 'error') {
    return false
  }

  // Also check persistent audit_logs across serverless cold starts
  try {
    const recentAlerts: any[] = await db
      .select({ createdAt: auditLogs.createdAt })
      .from(auditLogs)
      .where(and(eq(auditLogs.userId, userId), eq(auditLogs.action, 'userbot_disconnect_alert')))
      .orderBy(desc(auditLogs.createdAt))
      .limit(1)

    if (recentAlerts.length > 0 && recentAlerts[0]?.createdAt) {
      const lastDbMs = new Date(recentAlerts[0].createdAt).getTime()
      if (Number.isFinite(lastDbMs) && now - lastDbMs < ALERT_COOLDOWN_MS && params.previousStatus === 'error') {
        lastAlertMap.set(userId, lastDbMs)
        return false
      }
    }
  } catch {}

  lastAlertMap.set(userId, now)

  try {
    await db.insert(auditLogs).values({
      id: `aud_${randomUUID().replace(/-/g, '').slice(0, 14)}`,
      userId,
      action: 'userbot_disconnect_alert',
      resourceType: 'userbot',
      resourceId: params.code,
      details: params.reason,
      createdAt: new Date(now),
    })
  } catch {}

  const message =
    `⚠️ <b>Diqqat! Userbot aloqasi uzildi</b>\n\n` +
    `Sizning Telegram Userbot ulanishingiz to‘xtab qoldi. Yangi to‘lovlar avtomatik tasdiqlanishi uchun uni qayta ulashingiz kerak.\n\n` +
    `📌 <b>Sabab:</b> ${params.reason}\n` +
    `🔎 <b>Kod:</b> <code>${params.code}</code>\n\n` +
    `👇 Quyidagi tugma orqali darhol qayta ulashingiz mumkin:`

  const res = await sendTelegramMessage(userId, message, {
    inline_keyboard: [
      [{ text: '🔄 Userbotni qayta ulash', callback_data: 'conn_method_userbot_start' }],
      [{ text: '🤖 Holatni tekshirish', callback_data: 'userbot_connect_prompt' }],
    ],
  })

  return Boolean(res?.ok)
}

async function fetchRecentBankMessages(params: {
  userId: string
  sessionString: string
  apiId: number
  apiHash: string
  shopId?: string
  humoChatId?: string
  sourceChats: string[]
}): Promise<{ chatRef: string; messages: any[] }[]> {
  const attemptFetch = async (forceReconnect: boolean) => {
    if (forceReconnect) {
      await evictClient(params.userId)
    }

    let client = activeClients.get(params.userId)
    if (!client || !client.connected) {
      client = new TelegramClient(
        new StringSession(params.sessionString),
        params.apiId,
        params.apiHash,
        { connectionRetries: 2 }
      )
      await withTimeout(client.connect(), 6500, 'userbot_connect')
      attachIncomingHandler(client, params.userId, {
        apiId: params.apiId,
        apiHash: params.apiHash,
        sessionString: params.sessionString,
        shopId: params.shopId,
        humoChatId: params.humoChatId,
      })
      activeClients.set(params.userId, client)
    }

    const fetchResults = await Promise.allSettled(
      params.sourceChats.map(async (chatRef) => {
        const messages = await withTimeout(
          client!.getMessages(chatRef, { limit: 25 }),
          5000,
          `getMessages_${chatRef}`
        )
        return { chatRef, messages }
      })
    )

    const fulfilled = fetchResults
      .filter((r): r is PromiseFulfilledResult<{ chatRef: string; messages: any[] }> => r.status === 'fulfilled')
      .map((r) => r.value)

    if (fulfilled.length === 0) {
      const firstRejected = fetchResults.find((r): r is PromiseRejectedResult => r.status === 'rejected')
      throw firstRejected?.reason || new Error('all_chats_fetch_failed')
    }

    return fulfilled
  }

  try {
    return await attemptFetch(false)
  } catch (firstErr) {
    const classified = classifyUserbotError(firstErr)
    // Fatal auth errors or explicit FloodWait cannot be fixed by retrying immediately
    if (classified.fatal || classified.floodSeconds) {
      throw firstErr
    }
    // Self-heal stale socket / dead connection by reconnecting cleanly once
    return await attemptFetch(true)
  }
}

/**
 * Resolves live connection health for a merchant (Business Chatbot or Userbot).
 */
export async function getUserbotHealthForUser(userIdStr: string): Promise<UserbotHealth> {
  const cleanId = String(userIdStr || '').trim()
  if (!cleanId) {
    return {
      connected: false,
      mode: 'none',
      status: 'disconnected',
      error: null,
      lastEventAt: null,
      needsReconnect: false,
    }
  }

  try {
    await ensureDbSchema()

    const bizRows: any[] = await db
      .select()
      .from(businessConnections)
      .where(and(eq(businessConnections.userId, cleanId), eq(businessConnections.isEnabled, true)))
      .limit(1)

    if (bizRows.length > 0) {
      return {
        connected: true,
        mode: 'business',
        status: 'active',
        error: null,
        lastEventAt: bizRows[0]?.connectedAt ? new Date(bizRows[0].connectedAt).toISOString() : null,
        needsReconnect: false,
      }
    }

    const connRows: any[] = await db
      .select()
      .from(userbotConnections)
      .where(eq(userbotConnections.userId, cleanId))
      .orderBy(desc(userbotConnections.updatedAt), desc(userbotConnections.createdAt))
      .limit(5)

    const latest = connRows[0]
    if (latest) {
      if (latest.status === 'error') {
        return {
          connected: false,
          mode: 'userbot',
          status: 'error',
          error: latest.error || 'Userbot aloqasi uzilgan',
          lastEventAt: latest.lastEventAt ? new Date(latest.lastEventAt).toISOString() : null,
          needsReconnect: true,
        }
      }

      if (latest.status === 'active' && latest.sessionString) {
        return {
          connected: true,
          mode: 'userbot',
          status: 'active',
          error: latest.error || null,
          lastEventAt: latest.lastEventAt ? new Date(latest.lastEventAt).toISOString() : null,
          needsReconnect: false,
        }
      }
    }

    const shopRows: any[] = await db
      .select({ userbotSession: shops.userbotSession })
      .from(shops)
      .where(eq(shops.userId, cleanId))
      .limit(1)

    if (shopRows[0]?.userbotSession) {
      return {
        connected: true,
        mode: 'userbot',
        status: 'active',
        error: null,
        lastEventAt: null,
        needsReconnect: false,
      }
    }
  } catch (err) {
    console.warn('getUserbotHealthForUser error:', err)
  }

  return {
    connected: false,
    mode: 'none',
    status: 'disconnected',
    error: null,
    lastEventAt: null,
    needsReconnect: false,
  }
}

/**
 * Serverless-safe on-demand sync:
 * Connects (or reuses cached TelegramClient) using the merchant's saved session,
 * reads the latest messages from @humocardbot and @CardXabarBot,
 * and confirms any matching pending payment directly in the database.
 * Automatically self-heals broken sockets and sends a Telegram alert if disconnected.
 */
export async function syncUserbotMessagesForShop(params: {
  userId?: string | null
  shopId?: string | null
  force?: boolean
}): Promise<SyncResult> {
  const userId = String(params.userId || '').trim()
  const shopId = String(params.shopId || '').trim()
  if (!userId && !shopId) {
    return { synced: false, matched: false, reason: 'missing_target' }
  }

  const lockKey = userId || shopId
  const now = Date.now()

  // Respect FloodWait cooldown if active
  const floodUntil = floodUntilMap.get(lockKey) || 0
  if (floodUntil > now) {
    return { synced: false, matched: false, reason: 'flood_wait_active' }
  }

  const lastSync = lastSyncMap.get(lockKey) || 0
  const minIntervalMs = params.force ? 1200 : 4500

  if (now - lastSync < minIntervalMs) {
    return { synced: false, matched: false, reason: 'throttled' }
  }

  const existingLock = syncLocks.get(lockKey)
  if (existingLock) {
    return existingLock
  }

  const task = (async (): Promise<SyncResult> => {
    lastSyncMap.set(lockKey, Date.now())
    let activeConn: any = null
    let resolvedUserId = userId

    try {
      await ensureDbSchema()

      // 1. Resolve saved userbot session from userbot_connections or shops
      const connRows: any[] = await db
        .select()
        .from(userbotConnections)
        .where(
          userId && shopId
            ? or(eq(userbotConnections.userId, userId), eq(userbotConnections.shopId, shopId))
            : userId
              ? eq(userbotConnections.userId, userId)
              : eq(userbotConnections.shopId, shopId)
        )
        .orderBy(desc(userbotConnections.updatedAt), desc(userbotConnections.createdAt))
        .limit(5)

      activeConn =
        connRows.find((c: any) => c.status === 'active' && c.sessionString) ||
        connRows.find((c: any) => Boolean(c.sessionString))

      let sessionString = activeConn?.sessionString || ''
      resolvedUserId = activeConn?.userId || userId
      const apiId = Number(activeConn?.apiId || process.env.TELEGRAM_API_ID || 0)
      const apiHash = String(activeConn?.apiHash || process.env.TELEGRAM_API_HASH || '').trim()

      if (!sessionString && shopId && shopId !== 'system_tariff') {
        const shopRows: any[] = await db.select().from(shops).where(eq(shops.id, shopId)).limit(1)
        if (shopRows[0]?.userbotSession) {
          sessionString = shopRows[0].userbotSession
          resolvedUserId = resolvedUserId || shopRows[0].userId
        }
      }

      if (!sessionString) {
        return { synced: false, matched: false, reason: 'no_userbot_session' }
      }

      if (!apiId || !apiHash) {
        return { synced: false, matched: false, reason: 'missing_api_credentials' }
      }

      // If previous state already failed with fatal session revocation, avoid hammering Telegram unless force=true
      if (activeConn?.status === 'error' && !params.force) {
        const errUpper = String(activeConn.error || '').toUpperCase()
        if (
          errUpper.includes('SESSION_REVOKED') ||
          errUpper.includes('AUTH_KEY_UNREGISTERED') ||
          errUpper.includes('AUTH_KEY_DUPLICATED') ||
          errUpper.includes('USER_DEACTIVATED')
        ) {
          return {
            synced: false,
            matched: false,
            disconnected: true,
            reason: activeConn.error,
          }
        }
      }

      // 2. Fetch recent messages with automatic stale-socket reconnect fallback
      const sourceChats = Array.from(
        new Set(['@humocardbot', '@CardXabarBot', activeConn?.chatId].filter(Boolean) as string[])
      )

      const chatPayloads = await fetchRecentBankMessages({
        userId: resolvedUserId,
        sessionString,
        apiId,
        apiHash,
        shopId: shopId || activeConn?.shopId,
        humoChatId: activeConn?.chatId || undefined,
        sourceChats,
      })

      // Sync succeeded — reset error counters and restore active status if previously degraded
      failureCounts.set(resolvedUserId, 0)
      floodUntilMap.delete(lockKey)

      let matchedPaymentId: string | undefined
      for (const { chatRef, messages } of chatPayloads) {
        for (const msg of messages) {
          const text = msg?.message ?? ''
          if (!text) continue
          const parsed = parseBankNotification(text)
          if (!parsed || parsed.amount <= 0) continue

          const matchRes = await matchAndConfirmPayment({
            amount: parsed.amount,
            cardLast4: parsed.cardLast4,
            cardType: parsed.cardType,
            provider: parsed.provider,
            sourceMessage: text,
            ownerUserId: resolvedUserId,
            shopIdHint: shopId || activeConn?.shopId,
            eventTimestampMs: msg.date ? msg.date * 1000 : undefined,
            enforceTimeWindow: Boolean(msg.date),
            dedupeKey: `tg:${chatRef}:${String(msg.id)}`,
          })

          if (matchRes.matched) {
            matchedPaymentId = matchRes.paymentId
            break
          }
        }
        if (matchedPaymentId) break
      }

      if (activeConn?.id) {
        try {
          await db
            .update(userbotConnections)
            .set({
              status: 'active',
              lastEventAt: new Date(),
              error: null,
              updatedAt: new Date(),
            })
            .where(eq(userbotConnections.id, activeConn.id))
        } catch {}
      }

      if (matchedPaymentId) {
        return { synced: true, matched: true, paymentId: matchedPaymentId }
      }

      return { synced: true, matched: false }
    } catch (err: any) {
      const classified = classifyUserbotError(err)
      const targetUser = resolvedUserId || userId
      console.warn('Userbot sync notice:', classified.code, classified.humanReason)

      if (classified.floodSeconds) {
        floodUntilMap.set(lockKey, Date.now() + Math.min(classified.floodSeconds, 300) * 1000)
      }

      const prevCount = failureCounts.get(targetUser) || 0
      const nextCount = prevCount + 1
      failureCounts.set(targetUser, nextCount)

      const shouldMarkError = classified.fatal || nextCount >= CONSECUTIVE_FAILURE_THRESHOLD
      if (shouldMarkError) {
        await evictClient(targetUser)
        const previousStatus = activeConn?.status || null

        if (activeConn?.id) {
          try {
            await db
              .update(userbotConnections)
              .set({
                status: 'error',
                error: `${classified.code}: ${classified.humanReason}`,
                updatedAt: new Date(),
              })
              .where(eq(userbotConnections.id, activeConn.id))
          } catch {}
        } else if (targetUser) {
          try {
            await db
              .update(userbotConnections)
              .set({
                status: 'error',
                error: `${classified.code}: ${classified.humanReason}`,
                updatedAt: new Date(),
              })
              .where(eq(userbotConnections.userId, targetUser))
          } catch {}
        }

        if (classified.fatal && targetUser) {
          try {
            await db.update(shops).set({ userbotSession: null }).where(eq(shops.userId, targetUser))
          } catch {}
        }

        await notifyUserbotDisconnected({
          userId: targetUser,
          reason: classified.humanReason,
          code: classified.code,
          fatal: classified.fatal,
          previousStatus,
        })
      }

      return {
        synced: false,
        matched: false,
        disconnected: shouldMarkError,
        reason: `${classified.code}: ${classified.humanReason}`,
      }
    } finally {
      syncLocks.delete(lockKey)
    }
  })()

  syncLocks.set(lockKey, task)
  return task
}
