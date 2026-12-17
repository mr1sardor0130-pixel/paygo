import { NextResponse } from 'next/server'

export const dynamic = 'force-dynamic'

export async function GET() {
  const docs = {
    service: 'PayGo HUMO Payment Automation API',
    version: '2.4.0',
    description: 'HUMO to‘lovlarini qabul qilish, avtomatlashtirish, webhooklar va telegram bildirishnomalari hujjati',
    endpoints: {
      create_payment: {
        method: 'POST',
        path: '/api/v1/payments',
        headers: { 'Authorization': 'Bearer YOUR_SHOP_API_KEY', 'Content-Type': 'application/json' },
        request_body: {
          amount: 25000,
          currency: 'UZS',
          order_id: 'order_12345',
          description: 'Maxsus buyurtma uchun to‘lov',
        },
        response: {
          ok: true,
          payment_id: 'pay_9f81a2bc',
          pay_url: 'https://ais-dev-...run.app/pay/pay_9f81a2bc',
          amount: 25000,
          currency: 'UZS',
          card_number: '9860350123453587',
          card_owner: 'AZIZBEK KARIMOV',
          expires_at: '2026-08-30T11:10:00Z (5 daqiqa)',
        }
      },
      check_payment: {
        method: 'GET',
        path: '/api/pay/{payment_id}',
        alt_path: '/api/pay/status?id={payment_id}',
        response: {
          ok: true,
          id: 'pay_9f81a2bc',
          orderId: 'order_12345',
          status: 'paid | pending | expired',
          amount: 25000,
          currency: 'UZS',
          cardLast4: '3587',
          isTest: false,
        }
      },
      get_payment_receipt: {
        method: 'GET',
        path: '/api/v1/payments/{payment_id}/receipt?format=pdf|svg|json&download=1',
        headers: { 'x-api-key': 'YOUR_SHOP_API_KEY' },
        description: 'Mavjud to‘lov uchun juda kichik (~2 KB PDF yoki ~1.5 KB SVG) rasmiy chek faylini qaytaradi',
      },
      generate_receipt_script: {
        method: 'POST',
        path: '/api/v1/receipts',
        headers: { 'x-api-key': 'YOUR_SHOP_API_KEY', 'Content-Type': 'application/json' },
        request_body: {
          paymentId: 'pay_f0d957352288',
          orderId: 'pg_1797017614447_e14128',
          amount: 1000,
          customerName: 'Sardor',
          customerId: '8021115446',
          cashback: 30,
          cardLast4: '8557',
          format: 'pdf',
        },
        response: 'Binary application/pdf (~2 KB), image/svg+xml (~1.5 KB), yoki format=json bo‘lsa base64 JSON',
      },
      webhook_notification: {
        method: 'POST',
        event: 'payment.paid',
        headers: {
          'Content-Type': 'application/json',
          'X-PayGo-Signature': 'sha256=<hmac_sha256_hash>',
          'X-PayGo-Event': 'payment.paid',
        },
        json_schema_url: '/api/docs/webhook-schema.json',
      }
    }
  }

  return NextResponse.json(docs)
}
