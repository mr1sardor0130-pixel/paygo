import { TelegramClient } from 'telegram'
import { StringSession } from 'telegram/sessions'
import { NewMessage } from 'telegram/events'
import { desc, eq, or } from 'drizzle-orm'
import { db, ensureDbSchema } from './db'
import { shops, userbotConnections } from './db/schema'
import { matchAndConfirmPayment } from './payment-matcher'
import { parseBankNotification } from './telegram-humo-parser'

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

const globalForUserbot = globalThis as unknown as {
  __paygoUserbotClients?: Map<string, TelegramClient>
  __paygoUserbotSyncLock?: Map<string, Promise<SyncResult>>
  __paygoUserbotLastSync?: Map<string, number>
}

const activeClients = (globalForUserbot.__paygoUserbotClients ??= new Map<string, TelegramClient>())
const syncLocks = (globalForUserbot.__paygoUserbotSyncLock ??= new Map<string, Promise<SyncResult>>())
const lastSyncMap = (globalForUserbot.__paygoUserbotLastSync ??= new Map<string, number>())

export type SyncResult = {
  synced: boolean
  matched: boolean
  paymentId?: string
  reason?: string
}

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return Promise.race([
    promise,
    new Promise<T>((_, reject) => setTimeout(() => reject(new Error(`${label}_timeout`)), ms)),
  ])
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
  if (activeClients.has(userId)) {
    try {
      await activeClients.get(userId)?.disconnect()
    } catch {}
    activeClients.delete(userId)
  }

  const client = new TelegramClient(
    new StringSession(config.sessionString),
    config.apiId,
    config.apiHash,
    { connectionRetries: 3 }
  )

  await withTimeout(client.connect(), 6000, 'telegram_connect')
  attachIncomingHandler(client, userId, config)
  activeClients.set(userId, client)

  return client
}

export const startHumoUserbot = startBankUserbot
export const stopBankUserbot = stopHumoUserbot

export function stopHumoUserbot(userId: string) {
  if (activeClients.has(userId)) {
    try {
      activeClients.get(userId)?.disconnect()
    } catch {}
    activeClients.delete(userId)
  }
}

export function isUserbotActive(userId: string): boolean {
  return activeClients.has(userId)
}

/**
 * Serverless-safe on-demand sync:
 * Connects (or reuses cached TelegramClient) using the merchant's saved session,
 * reads the latest messages from @humocardbot and @CardXabarBot,
 * and confirms any matching pending payment directly in the database.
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
  const lastSync = lastSyncMap.get(lockKey) || 0
  const minIntervalMs = params.force ? 1500 : 6000

  if (now - lastSync < minIntervalMs) {
    return { synced: false, matched: false, reason: 'throttled' }
  }

  const existingLock = syncLocks.get(lockKey)
  if (existingLock) {
    return existingLock
  }

  const task = (async (): Promise<SyncResult> => {
    lastSyncMap.set(lockKey, Date.now())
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
        .orderBy(desc(userbotConnections.createdAt))
        .limit(5)

      const activeConn =
        connRows.find((c: any) => c.status === 'active' && c.sessionString) ||
        connRows.find((c: any) => Boolean(c.sessionString))

      let sessionString = activeConn?.sessionString || ''
      let resolvedUserId = activeConn?.userId || userId
      let apiId = Number(activeConn?.apiId || process.env.TELEGRAM_API_ID || 0)
      let apiHash = String(activeConn?.apiHash || process.env.TELEGRAM_API_HASH || '').trim()

      if (!sessionString && shopId && shopId !== 'system_tariff') {
        const shopRows = await db.select().from(shops).where(eq(shops.id, shopId)).limit(1)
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

      // 2. Reuse warm client or connect cleanly
      let client = activeClients.get(resolvedUserId)
      if (!client || !client.connected) {
        client = new TelegramClient(
          new StringSession(sessionString),
          apiId,
          apiHash,
          { connectionRetries: 2 }
        )
        await withTimeout(client.connect(), 4500, 'userbot_connect')
        attachIncomingHandler(client, resolvedUserId, {
          apiId,
          apiHash,
          sessionString,
          shopId: shopId || activeConn?.shopId,
          humoChatId: activeConn?.chatId || undefined,
        })
        activeClients.set(resolvedUserId, client)
      }

      // 3. Poll recent messages from @humocardbot, @CardXabarBot, and optional custom chatId
      const sourceChats = Array.from(
        new Set(['@humocardbot', '@CardXabarBot', activeConn?.chatId].filter(Boolean) as string[])
      )

      const fetchResults = await Promise.allSettled(
        sourceChats.map(async (chatRef) => {
          const messages = await withTimeout(client!.getMessages(chatRef, { limit: 10 }), 3500, `getMessages_${chatRef}`)
          return { chatRef, messages }
        })
      )

      for (const res of fetchResults) {
        if (res.status !== 'fulfilled') continue
        const { chatRef, messages } = res.value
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
            if (activeConn?.id) {
              db.update(userbotConnections)
                .set({ lastEventAt: new Date(), error: null, updatedAt: new Date() })
                .where(eq(userbotConnections.id, activeConn.id))
                .catch(() => {})
            }
            return { synced: true, matched: true, paymentId: matchRes.paymentId }
          }
        }
      }

      if (activeConn?.id) {
        db.update(userbotConnections)
          .set({ lastEventAt: new Date(), error: null, updatedAt: new Date() })
          .where(eq(userbotConnections.id, activeConn.id))
          .catch(() => {})
      }

      return { synced: true, matched: false }
    } catch (err: any) {
      const msg = String(err?.errorMessage || err?.message || 'sync_failed')
      console.warn('Userbot sync notice:', msg)
      if (msg.includes('AUTH_KEY_UNREGISTERED') || msg.includes('SESSION_REVOKED')) {
        try {
          if (userId) {
            await db
              .update(userbotConnections)
              .set({ status: 'error', error: msg, updatedAt: new Date() })
              .where(eq(userbotConnections.userId, userId))
          }
        } catch {}
        if (userId) activeClients.delete(userId)
      }
      return { synced: false, matched: false, reason: msg }
    } finally {
      syncLocks.delete(lockKey)
    }
  })()

  syncLocks.set(lockKey, task)
  return task
}
