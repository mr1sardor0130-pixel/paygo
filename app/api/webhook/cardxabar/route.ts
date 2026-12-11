import { NextResponse } from 'next/server'
import { timingSafeEqual } from 'node:crypto'
import { ensureDbSchema } from '@/lib/db'
import { matchAndConfirmPayment } from '@/lib/payment-matcher'
import { parseBankNotification } from '@/lib/telegram-humo-parser'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

function safeCompareSecret(provided: string | null, expected: string): boolean {
  if (!provided || !expected) return false
  const a = Buffer.from(provided)
  const b = Buffer.from(expected)
  if (a.length !== b.length) return false
  return timingSafeEqual(a, b)
}

export async function POST(request: Request) {
  try {
    await ensureDbSchema()

    const workerSecret = process.env.PAYBOT_WORKER_SECRET || 'paybot-secret-dev'
    const urlObj = new URL(request.url)
    const providedSecret =
      request.headers.get('x-worker-secret') ||
      request.headers.get('x-webhook-secret') ||
      request.headers.get('authorization')?.replace(/^Bearer\s+/i, '').trim() ||
      urlObj.searchParams.get('secret')

    if (workerSecret && process.env.NODE_ENV === 'production' && !safeCompareSecret(providedSecret, workerSecret)) {
      return NextResponse.json({ ok: false, error: 'unauthorized' }, { status: 401 })
    }

    let rawText = ''
    let body: any = {}

    const contentType = request.headers.get('content-type') || ''
    if (contentType.includes('application/json')) {
      body = await request.json()
      if (body?.message?.text) {
        rawText = body.message.text
      } else if (body?.channel_post?.text) {
        rawText = body.channel_post.text
      } else if (body?.text) {
        rawText = body.text
      } else if (body?.raw) {
        rawText = body.raw
      }
    } else {
      rawText = await request.text()
    }

    if (!rawText && !body.amount) {
      return NextResponse.json(
        { error: 'empty_payload', message: '@CardXabarBot yoki to‘lov xabari matni topilmadi' },
        { status: 400 }
      )
    }

    const parsed = parseBankNotification(rawText)
    const amount = Number(body.amount || parsed?.amount)
    const cardLast4 = String(body.cardLast4 || parsed?.cardLast4 || '').trim()
    const cardType = String(parsed?.cardType || body.cardType || 'UNKNOWN')
    const provider = String(parsed?.provider || '@humocardbot')

    if (!amount || Number.isNaN(amount) || amount <= 0) {
      return NextResponse.json(
        {
          ok: false,
          error: 'amount_not_detected',
          message: 'To‘lov summasi topilmadi. @CardXabarBot / @humocardbot xabar formatini tekshiring.',
        },
        { status: 400 }
      )
    }

    const data = await matchAndConfirmPayment({
      amount,
      cardLast4,
      cardType,
      provider,
      sourceMessage: rawText || JSON.stringify(body),
      ownerUserId: body.ownerUserId ? String(body.ownerUserId) : undefined,
      shopIdHint: body.shopId ? String(body.shopId) : undefined,
    })

    return NextResponse.json({
      ok: true,
      message: 'To‘lov xabarnomasi muvaffaqiyatli qabul qilindi',
      parsed: {
        amount,
        cardLast4,
        cardType,
        provider,
        terminal: parsed?.terminal,
        rrn: parsed?.rrn,
      },
      matchResult: data,
    })
  } catch (err: any) {
    console.error('CardXabar webhook error:', err)
    return NextResponse.json({ error: 'internal_error', message: err?.message || 'Server xatosi' }, { status: 500 })
  }
}

export async function GET() {
  return NextResponse.json({
    status: 'active',
    service: 'PayGo CardXabar / Humo Universal Webhook Ingest',
    supportedProviders: ['@CardXabarBot', '@humocardbot', 'UZCARD', 'HUMO', 'VISA', 'Mastercard'],
  })
}
