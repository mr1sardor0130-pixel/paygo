import { randomUUID } from 'node:crypto'
import { NextResponse } from 'next/server'
import { eq } from 'drizzle-orm'
import { z } from 'zod'
import { db } from '@/lib/db'
import { payments, shops } from '@/lib/db/schema'
import {
  authenticatePartnerRequest,
  buildReceiptDetailsFromPayment,
  buildReceiptHttpResponse,
  formatReceiptDate,
  RECEIPT_CORS_HEADERS,
  resolveShopForPayment,
} from '@/lib/receipt-service'
import type { ReceiptDetails } from '@/lib/pdf-receipt'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

const createReceiptSchema = z.object({
  paymentId: z.string().trim().min(2).max(64).optional(),
  orderId: z.string().trim().min(1).max(80).optional(),
  amount: z.number().finite().positive().max(1_000_000_000).optional(),
  shopName: z.string().trim().min(1).max(80).optional(),
  cardNumber: z.string().trim().min(4).max(32).optional(),
  cardLast4: z.string().trim().regex(/^\d{4}$/).optional(),
  cardOwner: z.string().trim().min(1).max(64).optional(),
  cardBank: z.string().trim().min(1).max(32).optional(),
  customerName: z.string().trim().min(1).max(80).optional(),
  customerId: z.union([z.string().trim().min(1).max(40), z.number().int().positive()]).optional(),
  cashback: z.number().finite().min(0).max(100_000_000).optional(),
  status: z.enum(['paid', 'pending', 'expired', 'failed']).optional(),
  date: z.string().trim().min(1).max(48).optional(),
  fiscalId: z.string().trim().min(1).max(32).optional(),
  rrn: z.string().trim().min(1).max(32).optional(),
  format: z.enum(['pdf', 'svg', 'json']).optional().default('pdf'),
  compact: z.boolean().optional().default(true),
  download: z.boolean().optional().default(false),
  includeBase64: z.boolean().optional(),
})

export async function OPTIONS() {
  return new NextResponse(null, { status: 204, headers: RECEIPT_CORS_HEADERS })
}

export async function GET() {
  return NextResponse.json(
    {
      service: 'PayGo Compact Receipt Generator API',
      version: 'v1',
      formats: {
        pdf: 'Compact binary PDF (~2-3 KB, application/pdf)',
        svg: 'Lightweight vector SVG (~1.5 KB, image/svg+xml)',
        json: 'Metadata + base64 compact PDF payload',
      },
      auth: 'Header: x-api-key: <SHOP_API_KEY> or Authorization: Bearer <SHOP_API_KEY>',
      endpoints: {
        byPaymentId: 'GET /api/v1/payments/{id}/receipt?format=pdf|svg|json&download=1',
        generateCustomOrEnriched: 'POST /api/v1/receipts',
      },
    },
    { status: 200, headers: RECEIPT_CORS_HEADERS }
  )
}

export async function POST(request: Request) {
  try {
    const auth = await authenticatePartnerRequest(request, { allowWorkerSecret: true })
    if (!auth.ok) {
      return NextResponse.json(
        { error: auth.error, message: auth.message },
        { status: auth.status, headers: RECEIPT_CORS_HEADERS }
      )
    }

    let rawBody: unknown
    try {
      rawBody = await request.json()
    } catch {
      return NextResponse.json(
        { error: 'invalid_json', message: 'So‘rov tanasi yaroqli JSON formatda bo‘lishi kerak' },
        { status: 400, headers: RECEIPT_CORS_HEADERS }
      )
    }

    const parsed = createReceiptSchema.safeParse(rawBody)
    if (!parsed.success) {
      return NextResponse.json(
        {
          error: 'invalid_request',
          message: 'Kiritilgan chek ma’lumotlari noto‘g‘ri',
          details: parsed.error.issues,
        },
        { status: 400, headers: RECEIPT_CORS_HEADERS }
      )
    }

    const body = parsed.data
    const customerLabelParts = [
      body.customerName,
      body.customerId !== undefined ? `ID: ${String(body.customerId)}` : undefined,
    ].filter(Boolean)
    const customerLabel = customerLabelParts.length > 0 ? customerLabelParts.join(' · ') : undefined

    let existingPayment: any = null
    let existingShop: any = null

    if (body.paymentId) {
      const pRows: any[] = await db
        .select()
        .from(payments)
        .where(eq(payments.id, body.paymentId))
        .limit(1)
      existingPayment = pRows[0] || null

      if (existingPayment) {
        existingShop = await resolveShopForPayment(existingPayment)
        if (
          auth.mode === 'api_key' &&
          existingPayment.userId !== auth.userId &&
          existingShop?.userId !== auth.userId
        ) {
          return NextResponse.json(
            { error: 'forbidden', message: 'Ushbu paymentId boshqa do‘konga tegishli' },
            { status: 403, headers: RECEIPT_CORS_HEADERS }
          )
        }
      }
    }

    let details: ReceiptDetails

    if (existingPayment) {
      const baseDetails = buildReceiptDetailsFromPayment(existingPayment, existingShop, {
        orderId: body.orderId,
        customerLabel,
        cashbackAmount: body.cashback,
        compact: body.compact,
      })
      details = {
        ...baseDetails,
        fiscalId: body.fiscalId || baseDetails.fiscalId,
        rrn: body.rrn || baseDetails.rrn,
      }
    } else {
      if (typeof body.amount !== 'number' || body.amount <= 0) {
        return NextResponse.json(
          {
            error: 'missing_amount',
            message: 'Yangi chek yaratish uchun amount (so‘m) yoki mavjud paymentId yuboring',
          },
          { status: 400, headers: RECEIPT_CORS_HEADERS }
        )
      }

      let callerShop: any = null
      if (auth.shopId) {
        const sRows: any[] = await db
          .select()
          .from(shops)
          .where(eq(shops.id, auth.shopId))
          .limit(1)
        callerShop = sRows[0] || null
      }

      const cardNumber =
        body.cardNumber ||
        (body.cardLast4 ? `986000000000${body.cardLast4}` : undefined) ||
        callerShop?.cardNumber ||
        (callerShop?.cardLast4 ? `986035012345${callerShop.cardLast4}` : '9860166655238557')

      const generatedPaymentId =
        body.paymentId || `rcp_${randomUUID().replace(/-/g, '').slice(0, 12)}`
      const shopName = body.shopName || callerShop?.name || 'PayGo Partner'

      details = {
        paymentId: generatedPaymentId,
        title: shopName,
        shopName,
        amount: Math.round(body.amount),
        cardNumber,
        cardOwner: body.cardOwner || callerShop?.accountOwner || 'Hisob egasi',
        cardBank: body.cardBank || callerShop?.cardBank || 'HUMOCARD',
        date: body.date || formatReceiptDate(new Date()),
        userId: String(body.customerId || callerShop?.userId || auth.userId || '-'),
        status: body.status || 'paid',
        orderId: body.orderId,
        customerLabel,
        cashbackAmount: body.cashback,
        fiscalId: body.fiscalId,
        rrn: body.rrn,
        compact: body.compact,
      }
    }

    return await buildReceiptHttpResponse(details, {
      format: body.format,
      download: body.download,
      includeBase64: body.includeBase64 ?? true,
      compact: body.compact,
    })
  } catch (error) {
    console.error('Partner v1 receipts POST error:', error)
    return NextResponse.json(
      { error: 'internal_error', message: 'Chek faylini yaratishda xatolik yuz berdi' },
      { status: 500, headers: RECEIPT_CORS_HEADERS }
    )
  }
}
