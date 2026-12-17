import crypto from 'node:crypto'

export type PaymentEvent = {
  eventId: string
  event?: 'payment.paid' | 'payment.expired' | 'payment.failed' | 'payment.rejected'
  type?: 'payment.paid' | 'payment.expired' | 'payment.failed' | 'payment.rejected'
  createdAt: string
  shop?: {
    id: string
    name: string
    cardNumber?: string
    cardLast4?: string
    cardOwner?: string
  }
  payment: {
    id: string
    shopId?: string
    userId?: string
    orderId?: string
    amount: number
    currency: string
    status: 'paid' | 'expired' | 'rejected'
    cardLast4?: string
    isTest?: boolean
    matchedAt?: string
    sourceMessage?: string
    receiptUrl?: string
    receiptPdfUrl?: string
  }
  signature?: string
}

function isBlockedPrivateHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '')
  if (
    host === 'localhost' ||
    host === '127.0.0.1' ||
    host === '::1' ||
    host === '0.0.0.0' ||
    host === '169.254.169.254' ||
    host.endsWith('.local') ||
    host.endsWith('.internal')
  ) {
    return true
  }
  if (/^10\./.test(host) || /^192\.168\./.test(host) || /^169\.254\./.test(host)) {
    return true
  }
  const m172 = host.match(/^172\.(\d+)\./)
  if (m172) {
    const second = Number(m172[1])
    if (second >= 16 && second <= 31) return true
  }
  return false
}

export function validateWebhookUrl(rawUrl: string): { ok: boolean; url?: string; error?: string } {
  try {
    const parsed = new URL(String(rawUrl || '').trim())
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return { ok: false, error: 'Faqat http:// yoki https:// webhook manzillariga ruxsat beriladi' }
    }
    if (isBlockedPrivateHost(parsed.hostname)) {
      return { ok: false, error: 'Ichki yoki lokal tarmoq manzillariga webhook yuborilmaydi' }
    }
    return { ok: true, url: parsed.toString() }
  } catch {
    return { ok: false, error: 'Webhook URL formati noto‘g‘ri' }
  }
}

export function signPayload(payload: string, secret: any) {
  const cleanSecret =
    typeof secret === 'string'
      ? secret
      : typeof secret === 'object' && secret !== null
      ? (secret.secret || secret.id || JSON.stringify(secret))
      : String(secret || 'paybot-secret-dev')
  const cleanPayload = typeof payload === 'string' ? payload : JSON.stringify(payload)
  return crypto.createHmac('sha256', cleanSecret).update(cleanPayload).digest('hex')
}

export async function deliverWebhook(url: string, secret: any, event: PaymentEvent | any) {
  try {
    // Fail-safe handling if parameters were passed in swapped order (url, event, secret)
    let targetUrl = url
    let targetSecret = secret
    let targetEvent = event

    if (typeof secret === 'object' && secret !== null && !event) {
      targetEvent = secret
      targetSecret = process.env.PAYBOT_WORKER_SECRET || 'paybot-secret-dev'
    }

    const urlCheck = validateWebhookUrl(targetUrl)
    if (!urlCheck.ok || !urlCheck.url) {
      return {
        ok: false,
        success: false,
        status: 0,
        statusCode: 0,
        error: urlCheck.error || 'Noto‘g‘ri webhook URL',
        response: urlCheck.error || 'Noto‘g‘ri webhook URL',
      }
    }

    const body = typeof targetEvent === 'string' ? targetEvent : JSON.stringify(targetEvent)
    const eventType = targetEvent?.event || targetEvent?.type || 'payment.paid'
    const eventId = targetEvent?.eventId || targetEvent?.paymentId || `evt_${Date.now()}`
    const sigHeader = `sha256=${signPayload(body, targetSecret)}`

    const response = await fetch(urlCheck.url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-paygo-event': eventType,
        'x-paygo-event-id': eventId,
        'x-paygo-signature': sigHeader,
        'x-paybot-event': eventType,
        'x-paybot-event-id': eventId,
        'x-paybot-signature': sigHeader,
      },
      body,
      signal: AbortSignal.timeout(8000),
    })

    const responseText = await response.text()
    return {
      ok: response.ok,
      success: response.ok,
      status: response.status,
      statusCode: response.status,
      response: responseText.slice(0, 500),
    }
  } catch (err: any) {
    return {
      ok: false,
      success: false,
      status: 0,
      statusCode: 0,
      error: err?.message || 'Serverga bog‘lanib bo‘lmadi',
      response: err?.message || 'Serverga bog‘lanib bo‘lmadi',
    }
  }
}
