import crypto from 'node:crypto'
import { NextResponse } from 'next/server'
import { desc, eq, or } from 'drizzle-orm'
import { db, ensureDbSchema } from '@/lib/db'
import { payments, shops, storeApiKeys, systemTariffs } from '@/lib/db/schema'
import {
  generateReceiptPdfBuffer,
  generateReceiptSvg,
  type ReceiptDetails,
} from '@/lib/pdf-receipt'

export const RECEIPT_CORS_HEADERS: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization, x-api-key, x-worker-secret, x-telegram-user-id',
  'Cache-Control': 'no-store, no-cache, must-revalidate, proxy-revalidate',
}

export type PartnerAuthResult =
  | {
      ok: true
      mode: 'api_key' | 'worker_secret'
      userId: string | null
      shopId: string | null
    }
  | {
      ok: false
      status: number
      error: string
      message: string
    }

function timingSafeMatch(provided: string, expected: string): boolean {
  const a = Buffer.from(provided, 'utf8')
  const b = Buffer.from(expected, 'utf8')
  if (a.length !== b.length) return false
  return crypto.timingSafeEqual(a, b)
}

export function extractBearerOrHeader(request: Request, headerName: string): string | null {
  const direct = request.headers.get(headerName)?.trim()
  if (direct) return direct
  const auth = request.headers.get('authorization')?.trim()
  if (auth && /^Bearer\s+/i.test(auth)) {
    const token = auth.replace(/^Bearer\s+/i, '').trim()
    return token || null
  }
  return null
}

export function isWorkerSecretAuthorized(request: Request): boolean {
  const expected = process.env.PAYBOT_WORKER_SECRET || 'paybot-secret-dev'
  const workerHeader = request.headers.get('x-worker-secret')?.trim()
  if (workerHeader && timingSafeMatch(workerHeader, expected)) return true

  const auth = request.headers.get('authorization')?.trim()
  if (auth && /^Bearer\s+/i.test(auth)) {
    const bearer = auth.replace(/^Bearer\s+/i, '').trim()
    if (bearer && timingSafeMatch(bearer, expected)) return true
  }
  return false
}

export async function authenticatePartnerRequest(
  request: Request,
  options: { allowWorkerSecret?: boolean } = {}
): Promise<PartnerAuthResult> {
  await ensureDbSchema()

  if (options.allowWorkerSecret && isWorkerSecretAuthorized(request)) {
    return { ok: true, mode: 'worker_secret', userId: null, shopId: null }
  }

  const apiKey = extractBearerOrHeader(request, 'x-api-key')
  if (!apiKey) {
    return {
      ok: false,
      status: 401,
      error: 'missing_api_key',
      message: 'x-api-key yoki Authorization: Bearer <API_KEY> sarlavhasi talab qilinadi',
    }
  }

  const rows: any[] = await db
    .select()
    .from(storeApiKeys)
    .where(eq(storeApiKeys.key, apiKey))
    .limit(1)

  if (!rows.length || !rows[0].active) {
    return {
      ok: false,
      status: 403,
      error: 'invalid_api_key',
      message: 'API kalit noto‘g‘ri yoki faol emas',
    }
  }

  return {
    ok: true,
    mode: 'api_key',
    userId: rows[0].userId,
    shopId: rows[0].shopId,
  }
}

export async function resolveShopForPayment(payment: any): Promise<any | null> {
  if (!payment) return null

  if (payment.shopId === 'system_tariff') {
    const tariffRows: any[] = await db
      .select()
      .from(systemTariffs)
      .where(eq(systemTariffs.active, true))
      .limit(1)
    const matchedTariff = tariffRows[0]
    return {
      id: 'system_tariff',
      name: 'PayGo Tariflar',
      cardNumber: matchedTariff?.cardNumber || '9860350123453587',
      cardLast4: (matchedTariff?.cardNumber || '9860350123453587').slice(-4),
      cardBank: matchedTariff?.cardBank || 'HUMOCARD',
      accountOwner: matchedTariff?.cardOwner || 'PayGo Official',
      userId: payment.userId,
    }
  }

  if (payment.shopId) {
    const shopRows: any[] = await db
      .select()
      .from(shops)
      .where(or(eq(shops.id, payment.shopId), eq(shops.slug, payment.shopId)))
      .limit(1)
    if (shopRows[0]) return shopRows[0]
  }

  if (!payment.shopId && payment.userId) {
    const shopRows: any[] = await db
      .select()
      .from(shops)
      .where(eq(shops.userId, payment.userId))
      .orderBy(desc(shops.createdAt))
      .limit(1)
    if (shopRows[0]) return shopRows[0]
  }

  return null
}

export function extractOrderIdFromMessage(sourceMessage?: string | null): string | undefined {
  if (!sourceMessage) return undefined
  const match = String(sourceMessage).match(/Buyurtma:\s*#?([A-Za-z0-9._-]+)/i)
  return match?.[1]
}

export function formatReceiptDate(dateInput?: Date | string | null): string {
  const d = dateInput ? new Date(dateInput) : new Date()
  if (Number.isNaN(d.getTime())) {
    return new Date().toISOString().slice(0, 16).replace('T', ' ')
  }
  const yyyy = d.getFullYear()
  const mm = String(d.getMonth() + 1).padStart(2, '0')
  const dd = String(d.getDate()).padStart(2, '0')
  const hh = String(d.getHours()).padStart(2, '0')
  const mi = String(d.getMinutes()).padStart(2, '0')
  return `${yyyy}-${mm}-${dd} ${hh}:${mi}`
}

export function buildReceiptDetailsFromPayment(
  payment: any,
  shop: any | null,
  overrides?: {
    orderId?: string
    customerLabel?: string
    cashbackAmount?: number
    compact?: boolean
  }
): ReceiptDetails {
  const isExpired =
    payment.status === 'pending' && new Date(payment.expiresAt).getTime() < Date.now()
  const effectiveStatus = isExpired ? 'expired' : payment.status

  const cardNumber =
    payment.cardNumber ||
    shop?.cardNumber ||
    (payment.cardLast4
      ? `986035012345${payment.cardLast4}`
      : shop?.cardLast4
        ? `986035012345${shop.cardLast4}`
        : '9860350123453587')

  return {
    paymentId: payment.id,
    title: shop?.name || 'PayGo Merchant',
    shopName: shop?.name || 'PayGo Merchant',
    amount: Number(payment.amount) || 0,
    cardNumber,
    cardOwner: payment.accountOwner || shop?.accountOwner || 'Hisob egasi',
    cardBank: payment.cardBank || shop?.cardBank || 'HUMOCARD',
    date: formatReceiptDate(payment.matchedAt || payment.createdAt),
    userId: String(payment.userId || '-'),
    status: String(effectiveStatus || 'pending'),
    orderId: overrides?.orderId || payment.orderId || extractOrderIdFromMessage(payment.sourceMessage),
    customerLabel: overrides?.customerLabel,
    cashbackAmount: overrides?.cashbackAmount,
    compact: overrides?.compact !== false,
  }
}

export function getPublicOrigin(request?: Request): string {
  if (request) {
    const reqHost = request.headers.get('x-forwarded-host') || request.headers.get('host') || ''
    const reqProto = request.headers.get('x-forwarded-proto') || 'https'
    if (reqHost && !reqHost.includes('localhost') && !reqHost.includes('127.0.0.1')) {
      return `${reqProto}://${reqHost}`.replace(/\/$/, '')
    }
  }
  const envOrigin = process.env.APP_URL || process.env.NEXT_PUBLIC_APP_URL || ''
  return envOrigin ? envOrigin.replace(/\/$/, '') : ''
}

export function safeReceiptSlug(raw: string): string {
  const cleaned = String(raw || 'receipt').replace(/[^A-Za-z0-9_-]/g, '')
  return cleaned.slice(0, 48) || 'receipt'
}

export async function buildReceiptHttpResponse(
  details: ReceiptDetails,
  options: {
    format?: 'pdf' | 'svg' | 'json'
    download?: boolean
    includeBase64?: boolean
    compact?: boolean
  } = {}
): Promise<NextResponse> {
  const format = options.format || 'pdf'
  const slug = safeReceiptSlug(details.paymentId)
  const dispositionType = options.download ? 'attachment' : 'inline'

  if (format === 'svg') {
    const svg = generateReceiptSvg(details)
    const buf = Buffer.from(svg, 'utf8')
    const filename = `PayGo_Check_${slug}.svg`
    return new NextResponse(new Uint8Array(buf), {
      status: 200,
      headers: {
        ...RECEIPT_CORS_HEADERS,
        'Content-Type': 'image/svg+xml; charset=utf-8',
        'Content-Length': String(buf.length),
        'Content-Disposition': `${dispositionType}; filename="${filename}"`,
      },
    })
  }

  const pdfBuffer = await generateReceiptPdfBuffer({
    ...details,
    compact: options.compact !== false,
  })

  if (format === 'json') {
    const filename = `PayGo_Check_${slug}.pdf`
    const includeBase64 = options.includeBase64 !== false
    return NextResponse.json(
      {
        ok: true,
        paymentId: details.paymentId,
        status: details.status,
        amount: details.amount,
        currency: 'UZS',
        shopName: details.shopName || details.title,
        filename,
        mimeType: 'application/pdf',
        sizeBytes: pdfBuffer.length,
        ...(includeBase64 ? { base64: pdfBuffer.toString('base64') } : {}),
      },
      { status: 200, headers: RECEIPT_CORS_HEADERS }
    )
  }

  const filename = `PayGo_Check_${slug}.pdf`
  return new NextResponse(new Uint8Array(pdfBuffer), {
    status: 200,
    headers: {
      ...RECEIPT_CORS_HEADERS,
      'Content-Type': 'application/pdf',
      'Content-Length': String(pdfBuffer.length),
      'Content-Disposition': `${dispositionType}; filename="${filename}"`,
    },
  })
}
