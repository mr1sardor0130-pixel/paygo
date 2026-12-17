import { drizzle as drizzlePg } from 'drizzle-orm/node-postgres'
import { Pool } from 'pg'
import { getTableName } from 'drizzle-orm'
import * as schema from './schema'
import fs from 'node:fs'
import path from 'node:path'

const connectionString = process.env.DATABASE_URL || ''
const isLocal = connectionString.includes('localhost') || connectionString.includes('127.0.0.1')

const effectiveConn = connectionString || 'postgresql://postgres:postgres@localhost:5432/paygo'

let rawPool: Pool | null = null

if (connectionString) {
  try {
    rawPool = new Pool({
      connectionString,
      ssl: !isLocal ? { rejectUnauthorized: false } : undefined,
      connectionTimeoutMillis: 10000,
      idleTimeoutMillis: 30000,
      max: 10,
      keepAlive: true,
    })
    rawPool.on('error', (err) => {
      console.error('Postgres pool idle error:', err?.message || err)
    })
  } catch (err) {
    console.error('Failed to initialize Postgres pool:', err)
    rawPool = null
  }
}

// ---------------------------------------------------------------------------
// File & In-Memory Storage Engine (ONLY used when DATABASE_URL is not set)
// ---------------------------------------------------------------------------

const LOCAL_DATA_DIR = path.join(process.cwd(), 'data')
const LOCAL_DATA_FILE = path.join(LOCAL_DATA_DIR, 'paygo_db.json')
const TMP_DATA_FILE = '/tmp/paygo_db.json'

const globalStore = globalThis as unknown as {
  __paygo_db_data?: Record<string, any[]>
}

function loadInitialData(): Record<string, any[]> {
  if (globalStore.__paygo_db_data) {
    return globalStore.__paygo_db_data
  }

  let fileContent = ''
  try {
    if (fs.existsSync(LOCAL_DATA_FILE)) {
      fileContent = fs.readFileSync(LOCAL_DATA_FILE, 'utf-8')
    } else if (fs.existsSync(TMP_DATA_FILE)) {
      fileContent = fs.readFileSync(TMP_DATA_FILE, 'utf-8')
    }
  } catch {
    // Read error fallback
  }

  let parsed: Record<string, any[]> | null = null
  if (fileContent) {
    try {
      parsed = JSON.parse(fileContent)
    } catch {}
  }

  const initial: Record<string, any[]> = parsed || {
    shops: [],
    payments: [],
    auth_sessions: [],
    user_profiles: [],
    system_roles: [],
    system_tariffs: [],
    system_settings: [],
    system_configs: [],
    mandatory_channels: [],
    paid_access_rooms: [],
    paid_access_members: [],
    manual_payment_requests: [],
    delivery_logs: [],
    webhook_endpoints: [],
    channel_endpoints: [],
    store_api_keys: [],
    subscriptions: [],
    audit_logs: [],
    fundraisers: [],
    donations: [],
    userbot_connections: [],
    business_connections: [],
  }

  // Ensure default shop exists in local-only mode
  if (!initial.shops || initial.shops.length === 0) {
    initial.shops = [
      {
        id: '00fa5a68-ba46-4c07-8132-32078e0ad987',
        userId: 'guest-merchant',
        name: 'PayGo Asosiy Do‘kon',
        slug: 'shop-rchant',
        cardNumber: '9860350123453587',
        cardLast4: '3587',
        cardBank: 'HUMOCARD',
        accountOwner: 'Hisob egasi',
        approved: true,
        tier: 'free',
        theme: 'cyber_blue',
        returnUrl: null,
        createdAt: new Date().toISOString(),
      },
    ]
  }

  // Ensure default system settings
  if (!initial.system_settings || initial.system_settings.length === 0) {
    initial.system_settings = [
      {
        key: 'site_logo',
        value: 'https://i.ibb.co/sd8RnH9N/Pix-WYE0d-PXzy-DGc8-OLd6-I6-NXw5y-Og3y6.webp',
        updatedAt: new Date().toISOString(),
      },
    ]
  }

  // Ensure default system roles
  if (!initial.system_roles || initial.system_roles.length === 0) {
    initial.system_roles = [
      {
        id: 'superadmin-root',
        telegramId: '611987619493',
        role: 'superadmin',
        createdAt: new Date().toISOString(),
      },
    ]
  }

  // Ensure default tariffs
  if (!initial.system_tariffs || initial.system_tariffs.length === 0) {
    initial.system_tariffs = [
      {
        id: 'tariff-standard',
        name: 'Standard',
        description: 'Kichik va o‘rta bizneslar uchun',
        price: 50000,
        period: 'month',
        cardNumber: '9860350123453587',
        cardOwner: 'Hisob egasi',
        cardBank: 'HUMOCARD',
        active: true,
        features: 'Cheksiz to‘lovlar, Telegram bot, 24/7 qo‘llab-quvvatlash',
        createdAt: new Date().toISOString(),
      },
    ]
  }

  globalStore.__paygo_db_data = initial
  return initial
}

let saveTimer: NodeJS.Timeout | null = null
function persistDataLater() {
  if (saveTimer) return
  saveTimer = setTimeout(() => {
    saveTimer = null
    try {
      const data = globalStore.__paygo_db_data
      if (!data) return
      const json = JSON.stringify(data)
      try {
        if (!fs.existsSync(LOCAL_DATA_DIR)) {
          fs.mkdirSync(LOCAL_DATA_DIR, { recursive: true })
        }
        fs.writeFileSync(LOCAL_DATA_FILE, json, 'utf-8')
      } catch {}
      try {
        fs.writeFileSync(TMP_DATA_FILE, json, 'utf-8')
      } catch {}
    } catch {
      // Ignore write errors in read-only environments
    }
  }, 100)
}

function getMemoryStore(): Record<string, any[]> {
  return loadInitialData()
}

// ---------------------------------------------------------------------------
// Drizzle Query Evaluators (local-only mode)
// ---------------------------------------------------------------------------

function getRowValue(row: any, key: string): any {
  if (!row || !key) return undefined
  if (key in row) return row[key]
  const snake = key.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`)
  if (snake in row) return row[snake]
  const camel = key.replace(/_([a-z])/g, (_, letter) => letter.toUpperCase())
  if (camel in row) return row[camel]
  return undefined
}

function evaluateCond(cond: any, row: any): boolean {
  if (!cond) return true
  if (typeof cond === 'function') return cond(row)

  if (cond.queryChunks && Array.isArray(cond.queryChunks)) {
    const textParts: string[] = []
    const subSqls: any[] = []
    let colName: string | null = null
    let targetVal: any = undefined
    let hasTargetParam = false

    for (const chunk of cond.queryChunks) {
      if (!chunk) continue
      if (Array.isArray(chunk)) {
        targetVal = chunk.map((p: any) => (p && typeof p === 'object' && 'value' in p ? p.value : p))
        hasTargetParam = true
      } else if (typeof chunk === 'object') {
        if ('name' in chunk && 'table' in chunk) {
          colName = chunk.name
        } else if ('value' in chunk) {
          // Drizzle StringChunk has value: string[] without 'encoder'; Param has 'encoder'
          const isParamChunk = 'encoder' in chunk
          if (!isParamChunk && Array.isArray(chunk.value)) {
            textParts.push(chunk.value.join(' ').toLowerCase())
          } else {
            targetVal = chunk.value
            hasTargetParam = true
          }
        } else if (chunk.queryChunks) {
          subSqls.push(chunk)
        }
      }
    }

    if (subSqls.length > 0) {
      const isOr = textParts.some((t) => /\bor\b/.test(t))
      if (isOr) {
        return subSqls.some((sub) => evaluateCond(sub, row))
      }
      return subSqls.every((sub) => evaluateCond(sub, row))
    }

    if (colName !== null) {
      const rowVal = getRowValue(row, colName)
      const joinedSql = textParts.join(' ')
      if (joinedSql.includes('is null')) {
        return rowVal === null || rowVal === undefined
      }
      if (joinedSql.includes('is not null')) {
        return rowVal !== null && rowVal !== undefined
      }
      if (!hasTargetParam || targetVal === null || targetVal === undefined) {
        return rowVal === null || rowVal === undefined
      }
      if (Array.isArray(targetVal)) {
        return targetVal.map(String).includes(String(rowVal ?? ''))
      }
      return String(rowVal ?? '') === String(targetVal ?? '')
    }
  }

  return true
}

function extractOrder(orderClause: any): { column: string; isDesc: boolean } | null {
  if (!orderClause) return null
  if (orderClause.name) {
    return { column: orderClause.name, isDesc: false }
  }
  if (orderClause.queryChunks) {
    let colName: string | null = null
    let isDesc = false
    for (const chunk of orderClause.queryChunks) {
      if (chunk && typeof chunk === 'object') {
        if ('name' in chunk && 'table' in chunk) {
          colName = chunk.name
        } else if ('value' in chunk && Array.isArray(chunk.value)) {
          if (chunk.value.join(' ').toLowerCase().includes('desc')) {
            isDesc = true
          }
        }
      }
    }
    if (colName) return { column: colName, isDesc }
  }
  return null
}

function resolveTableName(table: any): string {
  if (!table) return 'shops'
  if (typeof table === 'string') return table
  try {
    return getTableName(table) || table._?.name || 'shops'
  } catch {
    return table._?.name || 'shops'
  }
}

function createInMemoryQueryBuilder(selection?: any) {
  return {
    from: (table: any) => {
      const tableName = resolveTableName(table)
      let _where: any = null
      let _orders: any[] = []
      let _limit: number | null = null

      const qb = {
        where: (cond: any) => {
          _where = cond
          return qb
        },
        orderBy: (...orders: any[]) => {
          _orders = orders
          return qb
        },
        limit: (n: number) => {
          _limit = n
          return qb
        },
        then: (resolve: (rows: any[]) => void, reject?: (err: any) => void) => {
          try {
            const store = getMemoryStore()
            let rows = [...(store[tableName] || [])]

            if (_where) {
              rows = rows.filter((r) => evaluateCond(_where, r))
            }

            if (_orders.length > 0) {
              const ord = extractOrder(_orders[0])
              if (ord) {
                rows.sort((a, b) => {
                  const valA = a[ord.column]
                  const valB = b[ord.column]
                  if (valA === valB) return 0
                  const res = valA > valB ? 1 : -1
                  return ord.isDesc ? -res : res
                })
              }
            }

            if (_limit !== null && _limit >= 0) {
              rows = rows.slice(0, _limit)
            }

            if (selection && typeof selection === 'object') {
              if ('count' in selection) {
                resolve([{ count: rows.length }])
                return
              }
              rows = rows.map((r) => {
                const out: any = {}
                for (const k of Object.keys(selection)) {
                  const col = selection[k]
                  const colName = col && typeof col === 'object' && col.name ? col.name : k
                  out[k] = r[colName]
                }
                return out
              })
            }

            resolve(rows)
          } catch (err) {
            if (reject) reject(err)
            else resolve([])
          }
        },
      }
      return qb
    },
  }
}

const inMemoryDb = {
  select: (fields?: any) => createInMemoryQueryBuilder(fields),
  execute: async () => ({ rows: [], rowCount: 0 }),
  insert: (table: any) => {
    const tableName = resolveTableName(table)
    return {
      values: (val: any) => {
        const rows = Array.isArray(val) ? val : [val]
        const store = getMemoryStore()
        if (!store[tableName]) store[tableName] = []

        for (const row of rows) {
          const item = { ...row }
          const pkKey =
            'id' in item && item.id
              ? 'id'
              : 'token' in item && item.token
                ? 'token'
                : 'key' in item && item.key
                  ? 'key'
                  : 'telegramId' in item && item.telegramId
                    ? 'telegramId'
                    : null
          const existingIndex = pkKey
            ? store[tableName].findIndex((x) => x[pkKey] && x[pkKey] === item[pkKey])
            : -1
          if (existingIndex >= 0) {
            store[tableName][existingIndex] = { ...store[tableName][existingIndex], ...item }
          } else {
            store[tableName].push(item)
          }
        }
        persistDataLater()

        const insertResult = {
          onConflictDoUpdate: (config?: any) => {
            if (config?.set) {
              for (const row of rows) {
                const targetKey = row.id ? 'id' : row.token ? 'token' : row.key ? 'key' : row.telegramId ? 'telegramId' : 'id'
                const targetVal = row[targetKey]
                const idx = store[tableName].findIndex((x) => x[targetKey] === targetVal)
                if (idx >= 0) {
                  store[tableName][idx] = { ...store[tableName][idx], ...config.set }
                }
              }
              persistDataLater()
            }
            return insertResult
          },
          returning: () => insertResult,
          then: (resolve: (rows: any[]) => void) => {
            resolve(rows)
          },
        }
        return insertResult
      },
    }
  },
  update: (table: any) => {
    const tableName = resolveTableName(table)
    return {
      set: (updates: any) => ({
        where: (cond: any) => {
          const executeUpdate = () => {
            const store = getMemoryStore()
            const list = store[tableName] || []
            const updatedRows: any[] = []
            for (let i = 0; i < list.length; i++) {
              if (evaluateCond(cond, list[i])) {
                list[i] = { ...list[i], ...updates }
                updatedRows.push(list[i])
              }
            }
            persistDataLater()
            return updatedRows
          }
          return {
            returning: () => ({
              then: (resolve: (rows: any[]) => void) => {
                resolve(executeUpdate())
              },
            }),
            then: (resolve: (res: { rowCount: number }) => void) => {
              const updatedRows = executeUpdate()
              resolve({ rowCount: updatedRows.length })
            },
          }
        },
      }),
    }
  },
  delete: (table: any) => {
    const tableName = resolveTableName(table)
    return {
      where: (cond: any) => ({
        then: (resolve: (res: { rowCount: number }) => void) => {
          const store = getMemoryStore()
          const list = store[tableName] || []
          const remaining: any[] = []
          let count = 0
          for (let i = 0; i < list.length; i++) {
            if (evaluateCond(cond, list[i])) {
              count++
            } else {
              remaining.push(list[i])
            }
          }
          store[tableName] = remaining
          persistDataLater()
          resolve({ rowCount: count })
        },
      }),
    }
  },
}

// ---------------------------------------------------------------------------
// Primary Postgres Drizzle Instance (no silent RAM split-brain!)
// ---------------------------------------------------------------------------

const drizzlePgInstance = connectionString && rawPool ? drizzlePg(rawPool, { schema }) : null

export const db: any = drizzlePgInstance || inMemoryDb

export const pool = {
  query: async (queryText: any, params?: any[]) => {
    if (!rawPool) {
      return { rows: [], rowCount: 0 }
    }
    return await rawPool.query(queryText, params)
  },
  on: (_event: string, _cb: any) => {},
  end: () => rawPool?.end(),
}

// Ensure essential schema tables & columns exist on production Postgres DB
let columnsEnsured = false
let ensureSchemaPromise: Promise<void> | null = null

export async function ensureDbSchema() {
  if (columnsEnsured) return
  if (ensureSchemaPromise) return ensureSchemaPromise

  ensureSchemaPromise = (async () => {
    if (!rawPool) {
      loadInitialData()
      columnsEnsured = true
      return
    }

    const queries = [
      `CREATE TABLE IF NOT EXISTS "shops" (
        "id" text PRIMARY KEY,
        "userId" text NOT NULL,
        "name" text NOT NULL,
        "description" text,
        "logoUrl" text,
        "approved" boolean NOT NULL DEFAULT false,
        "slug" text NOT NULL UNIQUE,
        "cardLast4" text NOT NULL DEFAULT '3587',
        "cardNumber" text NOT NULL DEFAULT '9860350123453587',
        "cardBank" text DEFAULT 'HUMOCARD',
        "accountOwner" text DEFAULT 'Hisob egasi',
        "cardsJson" text,
        "cardRotationIndex" integer NOT NULL DEFAULT 0,
        "webhookUrl" text,
        "returnUrl" text,
        "telegramChannelId" text,
        "userbotSession" text,
        "tier" text NOT NULL DEFAULT 'free',
        "theme" text NOT NULL DEFAULT 'cyber_blue',
        "createdAt" timestamp NOT NULL DEFAULT NOW()
      );`,
      `ALTER TABLE "shops" ADD COLUMN IF NOT EXISTS "description" text;`,
      `ALTER TABLE "shops" ADD COLUMN IF NOT EXISTS "logoUrl" text;`,
      `ALTER TABLE "shops" ADD COLUMN IF NOT EXISTS "returnUrl" text;`,
      `ALTER TABLE "shops" ADD COLUMN IF NOT EXISTS "theme" text NOT NULL DEFAULT 'cyber_blue';`,
      `ALTER TABLE "shops" ADD COLUMN IF NOT EXISTS "tier" text NOT NULL DEFAULT 'free';`,
      `ALTER TABLE "shops" ADD COLUMN IF NOT EXISTS "cardsJson" text;`,
      `ALTER TABLE "shops" ADD COLUMN IF NOT EXISTS "cardRotationIndex" integer NOT NULL DEFAULT 0;`,

      `CREATE TABLE IF NOT EXISTS "payments" (
        "id" text PRIMARY KEY,
        "shopId" text NOT NULL,
        "userId" text NOT NULL,
        "amount" integer NOT NULL,
        "currency" text NOT NULL DEFAULT 'UZS',
        "multiplier" integer NOT NULL DEFAULT 1,
        "cardNumber" text,
        "cardLast4" text,
        "cardBank" text,
        "accountOwner" text,
        "isVirtualCard" boolean DEFAULT false,
        "status" text NOT NULL DEFAULT 'pending',
        "isTest" boolean DEFAULT false,
        "returnUrl" text,
        "webhookUrl" text,
        "expiresAt" timestamp NOT NULL,
        "matchedAt" timestamp,
        "orderId" text,
        "sourceMessage" text,
        "createdAt" timestamp NOT NULL DEFAULT NOW()
      );`,
      `ALTER TABLE "payments" ADD COLUMN IF NOT EXISTS "multiplier" integer NOT NULL DEFAULT 1;`,
      `ALTER TABLE "payments" ADD COLUMN IF NOT EXISTS "cardNumber" text;`,
      `ALTER TABLE "payments" ADD COLUMN IF NOT EXISTS "cardLast4" text;`,
      `ALTER TABLE "payments" ADD COLUMN IF NOT EXISTS "cardBank" text;`,
      `ALTER TABLE "payments" ADD COLUMN IF NOT EXISTS "accountOwner" text;`,
      `ALTER TABLE "payments" ADD COLUMN IF NOT EXISTS "isVirtualCard" boolean DEFAULT false;`,
      `ALTER TABLE "payments" ADD COLUMN IF NOT EXISTS "isTest" boolean DEFAULT false;`,
      `ALTER TABLE "payments" ADD COLUMN IF NOT EXISTS "returnUrl" text;`,
      `ALTER TABLE "payments" ADD COLUMN IF NOT EXISTS "webhookUrl" text;`,
      `ALTER TABLE "payments" ADD COLUMN IF NOT EXISTS "matchedAt" timestamp;`,
      `ALTER TABLE "payments" ADD COLUMN IF NOT EXISTS "orderId" text;`,
      `ALTER TABLE "payments" ADD COLUMN IF NOT EXISTS "sourceMessage" text;`,

      `CREATE TABLE IF NOT EXISTS "auth_sessions" (
        "token" text PRIMARY KEY,
        "userId" text NOT NULL,
        "telegramId" text,
        "shopId" text,
        "role" text DEFAULT 'user',
        "createdAt" timestamp NOT NULL DEFAULT NOW(),
        "expiresAt" timestamp NOT NULL
      );`,

      `CREATE TABLE IF NOT EXISTS "user_profiles" (
        "telegramId" text PRIMARY KEY,
        "termsAccepted" boolean NOT NULL DEFAULT false,
        "tier" text NOT NULL DEFAULT 'free',
        "premiumEndsAt" timestamp,
        "acceptedAt" timestamp,
        "referredBy" text,
        "referralCount" integer NOT NULL DEFAULT 0,
        "rewardedDays" integer NOT NULL DEFAULT 0,
        "createdAt" timestamp NOT NULL DEFAULT NOW()
      );`,

      `CREATE TABLE IF NOT EXISTS "store_api_keys" (
        "id" text PRIMARY KEY,
        "shopId" text NOT NULL,
        "userId" text NOT NULL,
        "key" text NOT NULL UNIQUE,
        "secret" text NOT NULL,
        "active" boolean NOT NULL DEFAULT true,
        "lastUsedAt" timestamp,
        "createdAt" timestamp NOT NULL DEFAULT NOW()
      );`,

      `CREATE TABLE IF NOT EXISTS "delivery_logs" (
        "id" text PRIMARY KEY,
        "paymentId" text NOT NULL,
        "target" text NOT NULL,
        "status" text NOT NULL,
        "response" text,
        "createdAt" timestamp NOT NULL DEFAULT NOW()
      );`,

      `CREATE TABLE IF NOT EXISTS "webhook_endpoints" (
        "id" text PRIMARY KEY,
        "userId" text NOT NULL,
        "url" text NOT NULL,
        "secret" text NOT NULL,
        "active" boolean NOT NULL DEFAULT true,
        "createdAt" timestamp NOT NULL DEFAULT NOW()
      );`,

      `CREATE TABLE IF NOT EXISTS "channel_endpoints" (
        "id" text PRIMARY KEY,
        "shopId" text NOT NULL,
        "userId" text NOT NULL,
        "channelId" text NOT NULL,
        "active" boolean NOT NULL DEFAULT true,
        "createdAt" timestamp NOT NULL DEFAULT NOW()
      );`,

      `CREATE TABLE IF NOT EXISTS "userbot_connections" (
        "id" text PRIMARY KEY,
        "shopId" text NOT NULL,
        "userId" text NOT NULL,
        "apiId" integer,
        "apiHash" text,
        "sessionString" text NOT NULL,
        "chatId" text,
        "status" text NOT NULL DEFAULT 'connecting',
        "lastEventAt" timestamp,
        "error" text,
        "createdAt" timestamp NOT NULL DEFAULT NOW(),
        "updatedAt" timestamp NOT NULL DEFAULT NOW()
      );`,
      `ALTER TABLE "userbot_connections" ADD COLUMN IF NOT EXISTS "apiId" integer;`,
      `ALTER TABLE "userbot_connections" ADD COLUMN IF NOT EXISTS "apiHash" text;`,

      `CREATE TABLE IF NOT EXISTS "subscriptions" (
        "id" text PRIMARY KEY,
        "shopId" text NOT NULL,
        "userId" text NOT NULL,
        "plan" text NOT NULL,
        "quantity" integer NOT NULL DEFAULT 1,
        "totalPrice" integer NOT NULL,
        "expiresAt" timestamp,
        "createdAt" timestamp NOT NULL DEFAULT NOW()
      );`,

      `CREATE TABLE IF NOT EXISTS "audit_logs" (
        "id" text PRIMARY KEY,
        "userId" text NOT NULL,
        "action" text NOT NULL,
        "resourceType" text,
        "resourceId" text,
        "details" text,
        "createdAt" timestamp NOT NULL DEFAULT NOW()
      );`,

      `CREATE TABLE IF NOT EXISTS "fundraisers" (
        "id" text PRIMARY KEY,
        "shopId" text NOT NULL,
        "userId" text NOT NULL,
        "title" text NOT NULL,
        "description" text,
        "goalAmount" integer NOT NULL DEFAULT 0,
        "collectedAmount" integer NOT NULL DEFAULT 0,
        "donorCount" integer NOT NULL DEFAULT 0,
        "active" boolean NOT NULL DEFAULT true,
        "createdAt" timestamp NOT NULL DEFAULT NOW(),
        "updatedAt" timestamp NOT NULL DEFAULT NOW()
      );`,

      `CREATE TABLE IF NOT EXISTS "donations" (
        "id" text PRIMARY KEY,
        "fundraiserId" text NOT NULL,
        "donorTempId" text NOT NULL,
        "donorName" text NOT NULL,
        "amount" integer NOT NULL,
        "comment" text,
        "status" text NOT NULL DEFAULT 'pending',
        "paymentId" text,
        "createdAt" timestamp NOT NULL DEFAULT NOW()
      );`,

      `CREATE TABLE IF NOT EXISTS "system_settings" (
        "key" text PRIMARY KEY,
        "value" text NOT NULL,
        "updatedAt" timestamp NOT NULL DEFAULT NOW()
      );`,

      `CREATE TABLE IF NOT EXISTS "system_configs" (
        "key" text PRIMARY KEY,
        "value" text NOT NULL,
        "updatedAt" timestamp NOT NULL DEFAULT NOW()
      );`,

      `CREATE TABLE IF NOT EXISTS "mandatory_channels" (
        "id" text PRIMARY KEY,
        "name" text NOT NULL,
        "channelId" text NOT NULL,
        "inviteUrl" text NOT NULL,
        "type" text NOT NULL DEFAULT 'channel',
        "active" boolean NOT NULL DEFAULT true,
        "createdAt" timestamp NOT NULL DEFAULT NOW()
      );`,

      `CREATE TABLE IF NOT EXISTS "system_tariffs" (
        "id" text PRIMARY KEY,
        "name" text NOT NULL,
        "description" text,
        "features" text,
        "price" integer NOT NULL,
        "period" text NOT NULL DEFAULT 'month',
        "cardNumber" text NOT NULL DEFAULT '9860350123453587',
        "cardOwner" text NOT NULL DEFAULT 'AZizbek I',
        "cardBank" text DEFAULT 'HUMOCARD',
        "active" boolean NOT NULL DEFAULT true,
        "createdAt" timestamp NOT NULL DEFAULT NOW(),
        "updatedAt" timestamp NOT NULL DEFAULT NOW()
      );`,

      `CREATE TABLE IF NOT EXISTS "system_roles" (
        "id" text PRIMARY KEY,
        "telegramId" text NOT NULL,
        "role" text NOT NULL DEFAULT 'admin',
        "addedBy" text,
        "createdAt" timestamp NOT NULL DEFAULT NOW()
      );`,

      `CREATE TABLE IF NOT EXISTS "paid_access_rooms" (
        "id" text PRIMARY KEY,
        "shopId" text,
        "title" text NOT NULL,
        "chatId" text NOT NULL,
        "type" text NOT NULL DEFAULT 'group',
        "mode" text NOT NULL DEFAULT 'write_permission',
        "hourlyPrice" integer NOT NULL DEFAULT 5000,
        "dailyPrice" integer NOT NULL DEFAULT 15000,
        "weeklyPrice" integer NOT NULL DEFAULT 50000,
        "monthlyPrice" integer NOT NULL DEFAULT 120000,
        "currency" text NOT NULL DEFAULT 'UZS',
        "paymentType" text NOT NULL DEFAULT 'auto',
        "manualCardNumber" text,
        "manualCardOwner" text,
        "manualInstructions" text,
        "active" boolean NOT NULL DEFAULT true,
        "welcomeMessage" text,
        "ownerTelegramId" text,
        "createdAt" timestamp NOT NULL DEFAULT NOW(),
        "updatedAt" timestamp NOT NULL DEFAULT NOW()
      );`,
      `ALTER TABLE "paid_access_rooms" ADD COLUMN IF NOT EXISTS "paymentType" text NOT NULL DEFAULT 'auto';`,
      `ALTER TABLE "paid_access_rooms" ADD COLUMN IF NOT EXISTS "manualCardNumber" text;`,
      `ALTER TABLE "paid_access_rooms" ADD COLUMN IF NOT EXISTS "manualCardOwner" text;`,
      `ALTER TABLE "paid_access_rooms" ADD COLUMN IF NOT EXISTS "manualInstructions" text;`,

      `CREATE TABLE IF NOT EXISTS "paid_access_members" (
        "id" text PRIMARY KEY,
        "roomId" text NOT NULL,
        "userId" text NOT NULL,
        "username" text,
        "fullName" text,
        "plan" text NOT NULL DEFAULT 'month',
        "amountPaid" integer NOT NULL DEFAULT 0,
        "status" text NOT NULL DEFAULT 'active',
        "startsAt" timestamp NOT NULL DEFAULT NOW(),
        "expiresAt" timestamp NOT NULL,
        "paymentId" text,
        "createdAt" timestamp NOT NULL DEFAULT NOW()
      );`,

      `CREATE TABLE IF NOT EXISTS "manual_payment_requests" (
        "id" text PRIMARY KEY,
        "roomId" text NOT NULL,
        "userId" text NOT NULL,
        "username" text,
        "fullName" text,
        "period" text NOT NULL,
        "amount" integer NOT NULL,
        "photoFileId" text,
        "status" text NOT NULL DEFAULT 'pending',
        "adminMessageId" integer,
        "adminChatId" text,
        "createdAt" timestamp NOT NULL DEFAULT NOW(),
        "updatedAt" timestamp NOT NULL DEFAULT NOW()
      );`,

      `CREATE TABLE IF NOT EXISTS "business_connections" (
        "id" text PRIMARY KEY,
        "userId" text NOT NULL,
        "userChatId" text NOT NULL,
        "canReply" boolean NOT NULL DEFAULT true,
        "isEnabled" boolean NOT NULL DEFAULT true,
        "username" text,
        "firstName" text,
        "connectedAt" timestamp NOT NULL DEFAULT NOW(),
        "updatedAt" timestamp NOT NULL DEFAULT NOW()
      );`,
    ]

    let succeeded = 0
    for (const q of queries) {
      try {
        await rawPool.query(q)
        succeeded++
      } catch (err: any) {
        console.warn('DB schema query warning:', err?.message || err)
      }
    }

    if (succeeded > 0) {
      columnsEnsured = true
    }
  })()

  try {
    await ensureSchemaPromise
  } finally {
    if (!columnsEnsured) {
      ensureSchemaPromise = null
    }
  }
}
