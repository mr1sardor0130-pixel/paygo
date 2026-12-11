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
  await ensureDbSchema()

  const workerSecret = process.env.PAYBOT_WORKER_SECRET || 'paybot-secret-dev'
  const headerSecret = request.headers.get('x-worker-secret')

  if (workerSecret && process.env.NODE_ENV === 'production' && !safeCompareSecret(headerSecret, workerSecret)) {
    return NextResponse.json({ error: 'unauthorized' }, { status: 401 })
  }

  let body: any = {}
  try {
    body = await request.json()
  } catch {
    const rawText = await request.text()
    body = { sourceMessage: rawText }
  }

  let amount = typeof body.amount === 'number' ? body.amount : Number(body.amount)
  let cardLast4 = String(body.cardLast4 || '').trim()
  const sourceMessage = String(body.sourceMessage || body.raw || body.text || '').trim()
  let provider = String(body.provider || '').trim()
  let cardType = String(body.cardType || '').trim()

  if (sourceMessage) {
    const parsedNotification = parseBankNotification(sourceMessage)
    if (parsedNotification) {
      if (!amount || Number.isNaN(amount) || amount <= 0) {
        amount = parsedNotification.amount
      }
      if (!cardLast4 && parsedNotification.cardLast4) {
        cardLast4 = parsedNotification.cardLast4
      }
      if (!cardType || cardType === 'UNKNOWN') {
        cardType = parsedNotification.cardType || 'UNKNOWN'
      }
      if (!provider || provider === 'general') {
        provider = parsedNotification.provider || '@humocardbot'
      }
    }
  }

  if (!amount || Number.isNaN(amount) || amount <= 0) {
    return NextResponse.json({ error: 'invalid_amount', message: 'To‘lov summasi aniqlanmadi' }, { status: 400 })
  }

  const eventTimestampMs =
    typeof body.eventTimestampMs === 'number' && Number.isFinite(body.eventTimestampMs)
      ? body.eventTimestampMs
      : undefined

  const result = await matchAndConfirmPayment({
    amount,
    cardLast4,
    cardType: cardType || 'UNKNOWN',
    provider: provider || '@humocardbot',
    sourceMessage,
    ownerUserId: body.ownerUserId ? String(body.ownerUserId) : undefined,
    shopIdHint: body.shopId ? String(body.shopId) : undefined,
    eventTimestampMs,
    enforceTimeWindow: Boolean(body.enforceTimeWindow),
    dedupeKey: body.dedupeKey ? String(body.dedupeKey) : undefined,
  })

  if (!result.matched) {
    return NextResponse.json({
      matched: false,
      reason: result.reason || 'payment_not_found',
      amount,
      cardLast4,
      provider: provider || '@humocardbot',
    })
  }

  return NextResponse.json({
    matched: true,
    event: result.event,
    delivery: 'queued',
    provider: result.provider,
    cardType: result.cardType,
    cardLast4: result.cardLast4,
  })
}
