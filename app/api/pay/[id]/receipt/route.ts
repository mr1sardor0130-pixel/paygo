import { NextResponse } from 'next/server'
import { eq } from 'drizzle-orm'
import { db, ensureDbSchema } from '@/lib/db'
import { payments } from '@/lib/db/schema'
import {
  authenticatePartnerRequest,
  buildReceiptDetailsFromPayment,
  buildReceiptHttpResponse,
  extractBearerOrHeader,
  RECEIPT_CORS_HEADERS,
  resolveShopForPayment,
} from '@/lib/receipt-service'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

export async function OPTIONS() {
  return new NextResponse(null, { status: 204, headers: RECEIPT_CORS_HEADERS })
}

export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    await ensureDbSchema()
    const { id } = await params
    const url = new URL(request.url)

    const formatParam = (url.searchParams.get('format') || 'pdf').toLowerCase()
    const format: 'pdf' | 'svg' | 'json' =
      formatParam === 'svg' ? 'svg' : formatParam === 'json' ? 'json' : 'pdf'
    const download =
      url.searchParams.get('download') === '1' || url.searchParams.get('download') === 'true'
    const compact =
      url.searchParams.get('compact') !== '0' && url.searchParams.get('compact') !== 'false'
    const includeBase64Param = url.searchParams.get('includeBase64')
    const includeBase64 =
      includeBase64Param === null
        ? true
        : includeBase64Param === '1' || includeBase64Param === 'true'

    const paymentRows: any[] = await db
      .select()
      .from(payments)
      .where(eq(payments.id, id))
      .limit(1)

    const payment = paymentRows[0]
    if (!payment) {
      return NextResponse.json(
        { error: 'payment_not_found', message: 'Ushbu to‘lov topilmadi' },
        { status: 404, headers: RECEIPT_CORS_HEADERS }
      )
    }

    const shop = await resolveShopForPayment(payment)

    // If caller explicitly supplied API credentials, enforce shop ownership
    const hasAuthCredential = Boolean(extractBearerOrHeader(request, 'x-api-key'))
    if (hasAuthCredential) {
      const auth = await authenticatePartnerRequest(request, { allowWorkerSecret: true })
      if (!auth.ok) {
        return NextResponse.json(
          { error: auth.error, message: auth.message },
          { status: auth.status, headers: RECEIPT_CORS_HEADERS }
        )
      }
      if (auth.mode === 'api_key' && payment.userId !== auth.userId && shop?.userId !== auth.userId) {
        return NextResponse.json(
          { error: 'forbidden', message: 'Ushbu to‘lov chekiga ruxsat yo‘q' },
          { status: 403, headers: RECEIPT_CORS_HEADERS }
        )
      }
    }

    const details = buildReceiptDetailsFromPayment(payment, shop, { compact })

    return await buildReceiptHttpResponse(details, {
      format,
      download,
      includeBase64,
      compact,
    })
  } catch (error) {
    console.error('Public receipt GET error:', error)
    return NextResponse.json(
      { error: 'internal_error', message: 'Chek yaratishda xatolik yuz berdi' },
      { status: 500, headers: RECEIPT_CORS_HEADERS }
    )
  }
}
