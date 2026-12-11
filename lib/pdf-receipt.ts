import { PDFDocument, rgb, StandardFonts } from 'pdf-lib'

export type ReceiptDetails = {
  paymentId: string
  title: string
  amount: number
  cardNumber: string
  cardOwner: string
  date: string
  userId: string
  status: string
  shopName?: string
  cardBank?: string
  orderId?: string
  customerLabel?: string
  cashbackAmount?: number
  fiscalId?: string
  rrn?: string
  compact?: boolean
}

/**
 * Normalizes/transliterates Unicode characters (Uzbek curly apostrophes, math fraktur,
 * Cyrillic, emojis) into clean WinAnsi ASCII so StandardFonts.Helvetica never throws.
 */
export function sanitizePdfText(raw: string | number | null | undefined, maxLen = 64): string {
  const str = String(raw ?? '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[‘’`ʻʼʹ′]/g, "'")
    .replace(/[“”«»]/g, '"')
    .replace(/[—–]/g, '-')
    .replace(/[\u0410-\u044f\u0401\u0451\u040e\u045e\u049a\u049b\u0492\u0493\u04b2\u04b3]/g, (ch) => {
      const map: Record<string, string> = {
        А: 'A', Б: 'B', В: 'V', Г: 'G', Д: 'D', Е: 'E', Ё: 'Yo', Ж: 'J', З: 'Z', И: 'I', Й: 'Y',
        К: 'K', Л: 'L', М: 'M', Н: 'N', О: 'O', П: 'P', Р: 'R', С: 'S', Т: 'T', У: 'U', Ф: 'F',
        Х: 'X', Ц: 'Ts', Ч: 'Ch', Ш: 'Sh', Щ: 'Sh', Ъ: "'", Ы: 'I', Ь: '', Э: 'E', Ю: 'Yu', Я: 'Ya',
        а: 'a', б: 'b', в: 'v', г: 'g', д: 'd', е: 'e', ё: 'yo', ж: 'j', з: 'z', и: 'i', й: 'y',
        к: 'k', л: 'l', м: 'm', н: 'n', о: 'o', п: 'p', р: 'r', с: 's', т: 't', у: 'u', ф: 'f',
        х: 'x', ц: 'ts', ч: 'ch', ш: 'sh', щ: 'sh', ъ: "'", ы: 'i', ь: '', э: 'e', ю: 'yu', я: 'ya',
        Ў: "O'", ў: "o'", Қ: 'Q', қ: 'q', Ғ: "G'", ғ: "g'", Ҳ: 'H', ҳ: 'h',
      }
      return map[ch] ?? ''
    })
    .replace(/[^\x20-\x7E]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()

  if (!str) return '-'
  return str.length > maxLen ? `${str.slice(0, maxLen - 3)}...` : str
}

function maskCardDisplay(rawCard: string): string {
  const digits = String(rawCard || '').replace(/\D/g, '')
  if (digits.length >= 16) {
    return `${digits.slice(0, 4)} **** **** ${digits.slice(-4)}`
  }
  if (digits.length >= 4) {
    return `**** **** **** ${digits.slice(-4)}`
  }
  return '9860 **** **** 3587'
}

function computeFiscalId(paymentId: string): string {
  const clean = String(paymentId || 'PAYGO').replace(/[^A-Za-z0-9]/g, '').toUpperCase()
  return `FISC-${clean.slice(-8) || '00000001'}`
}

function computeRrn(paymentId: string): string {
  let hash = 0
  for (let i = 0; i < paymentId.length; i++) {
    hash = (hash * 31 + paymentId.charCodeAt(i)) % 100000000
  }
  return `9860${String(Math.abs(hash)).padStart(8, '0')}`
}

function escapeXml(input: string | number | null | undefined): string {
  return String(input ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

/**
 * Generates an ultra-compact (~2 KB) official PDF receipt buffer using pdf-lib.
 */
export async function generateReceiptPdfBuffer(details: ReceiptDetails): Promise<Buffer> {
  const pdfDoc = await PDFDocument.create()
  const isCompact = details.compact !== false
  const pageWidth = isCompact ? 340 : 595.28
  const pageHeight = isCompact ? 470 : 841.89
  const page = pdfDoc.addPage([pageWidth, pageHeight])

  const helvetica = await pdfDoc.embedFont(StandardFonts.Helvetica)
  const helveticaBold = await pdfDoc.embedFont(StandardFonts.HelveticaBold)

  const shopLabel = sanitizePdfText(details.shopName || details.title || 'PayGo Merchant', 36)
  const paymentIdSafe = sanitizePdfText(details.paymentId, 32)
  const amountNum = Number.isFinite(Number(details.amount)) ? Math.round(Number(details.amount)) : 0
  const amountStr = `${amountNum.toLocaleString('en-US').replace(/,/g, ' ')} UZS`
  const cardMasked = maskCardDisplay(details.cardNumber)
  const cardBankSafe = sanitizePdfText(details.cardBank || 'HUMOCARD', 18)
  const ownerSafe = sanitizePdfText(details.cardOwner || 'Hisob egasi', 30)
  const customerSafe = sanitizePdfText(details.customerLabel || details.userId || '-', 32)
  const dateSafe = sanitizePdfText(details.date || new Date().toISOString().slice(0, 16).replace('T', ' '), 28)
  const fiscalSafe = sanitizePdfText(details.fiscalId || computeFiscalId(details.paymentId), 24)
  const rrnSafe = sanitizePdfText(details.rrn || computeRrn(details.paymentId), 24)

  const isPaid = String(details.status || '').toLowerCase() === 'paid'
  const statusBadgeText = isPaid ? "PAID / TO'LANDI" : sanitizePdfText(details.status.toUpperCase(), 18)

  if (isCompact) {
    // Compact thermal / partner receipt (~2 KB PDF)
    const pad = 18
    const headerH = 62

    page.drawRectangle({
      x: 0,
      y: pageHeight - headerH,
      width: pageWidth,
      height: headerH,
      color: rgb(0.06, 0.14, 0.32),
    })

    page.drawText('PAYGO', {
      x: pad,
      y: pageHeight - 28,
      size: 15,
      font: helveticaBold,
      color: rgb(1, 1, 1),
    })

    page.drawText('RASMIY TO\'LOV CHEKI', {
      x: pad,
      y: pageHeight - 46,
      size: 8.5,
      font: helvetica,
      color: rgb(0.75, 0.86, 1),
    })

    // Status pill
    page.drawRectangle({
      x: pageWidth - 118,
      y: pageHeight - 43,
      width: 100,
      height: 22,
      color: isPaid ? rgb(0.08, 0.56, 0.36) : rgb(0.78, 0.52, 0.08),
    })
    page.drawText(statusBadgeText, {
      x: pageWidth - 109,
      y: pageHeight - 35,
      size: 8,
      font: helveticaBold,
      color: rgb(1, 1, 1),
    })

    // Amount Box
    const amountBoxY = pageHeight - headerH - 68
    page.drawRectangle({
      x: pad,
      y: amountBoxY,
      width: pageWidth - pad * 2,
      height: 54,
      color: rgb(0.95, 0.97, 1),
      borderColor: rgb(0.84, 0.89, 0.96),
      borderWidth: 1,
    })

    page.drawText('SUMMA (0% KOMISSIYA)', {
      x: pad + 12,
      y: amountBoxY + 37,
      size: 7.5,
      font: helveticaBold,
      color: rgb(0.38, 0.45, 0.56),
    })
    page.drawText(amountStr, {
      x: pad + 12,
      y: amountBoxY + 13,
      size: 18,
      font: helveticaBold,
      color: rgb(0.05, 0.1, 0.22),
    })

    // Rows
    let y = amountBoxY - 22
    const drawCompactRow = (label: string, value: string, bold = false) => {
      page.drawText(label, {
        x: pad,
        y,
        size: 8.5,
        font: helvetica,
        color: rgb(0.42, 0.48, 0.58),
      })
      page.drawText(value, {
        x: 132,
        y,
        size: 8.5,
        font: bold ? helveticaBold : helvetica,
        color: rgb(0.08, 0.13, 0.22),
      })
      y -= 21
    }

    drawCompactRow('Do\'kon:', shopLabel, true)
    drawCompactRow('To\'lov ID:', paymentIdSafe, true)
    if (details.orderId) {
      drawCompactRow('Buyurtma ID:', sanitizePdfText(details.orderId, 30))
    }
    drawCompactRow('Mijoz:', customerSafe)
    drawCompactRow('Karta:', `${cardMasked} (${cardBankSafe})`, true)
    drawCompactRow('Hisob egasi:', ownerSafe)
    if (typeof details.cashbackAmount === 'number' && details.cashbackAmount > 0) {
      drawCompactRow('Cashback:', `+${Math.round(details.cashbackAmount).toLocaleString('en-US').replace(/,/g, ' ')} UZS`)
    }
    drawCompactRow('Sana / Vaqt:', dateSafe)
    drawCompactRow('Fiskal / RRN:', `${fiscalSafe} / ${rrnSafe}`)

    page.drawLine({
      start: { x: pad, y: 46 },
      end: { x: pageWidth - pad, y: 46 },
      thickness: 0.8,
      color: rgb(0.86, 0.9, 0.95),
    })

    page.drawText('PayGo Automated Billing • Verified Digital Receipt', {
      x: pad,
      y: 28,
      size: 8,
      font: helveticaBold,
      color: rgb(0.15, 0.39, 0.86),
    })
    page.drawText(`https://paygo.uz/pay/${paymentIdSafe}/receipt`, {
      x: pad,
      y: 15,
      size: 7.5,
      font: helvetica,
      color: rgb(0.45, 0.52, 0.62),
    })
  } else {
    // Classic A4 layout
    page.drawRectangle({
      x: 0,
      y: pageHeight - 110,
      width: pageWidth,
      height: 110,
      color: rgb(0.09, 0.41, 0.88),
    })
    page.drawText('PayGo Billing System', {
      x: 40,
      y: pageHeight - 50,
      size: 22,
      font: helveticaBold,
      color: rgb(1, 1, 1),
    })
    page.drawText("OFFICIAL PAYMENT RECEIPT / TO'LOV CHEKI", {
      x: 40,
      y: pageHeight - 80,
      size: 11,
      font: helvetica,
      color: rgb(0.85, 0.92, 1),
    })
    page.drawRectangle({
      x: pageWidth - 170,
      y: pageHeight - 68,
      width: 130,
      height: 30,
      color: rgb(0.9, 0.98, 0.94),
      borderColor: rgb(0.08, 0.52, 0.35),
      borderWidth: 1,
    })
    page.drawText(statusBadgeText, {
      x: pageWidth - 152,
      y: pageHeight - 57,
      size: 10,
      font: helveticaBold,
      color: rgb(0.08, 0.52, 0.35),
    })

    page.drawRectangle({
      x: 40,
      y: pageHeight - 460,
      width: pageWidth - 80,
      height: 320,
      color: rgb(0.98, 0.98, 1),
      borderColor: rgb(0.88, 0.91, 0.96),
      borderWidth: 1,
    })

    let startY = pageHeight - 175
    const drawRow = (label: string, value: string, isBold = false) => {
      page.drawText(label, { x: 60, y: startY, size: 12, font: helvetica, color: rgb(0.39, 0.45, 0.55) })
      page.drawText(value, {
        x: 230,
        y: startY,
        size: 12,
        font: isBold ? helveticaBold : helvetica,
        color: rgb(0.08, 0.13, 0.22),
      })
      startY -= 32
    }

    drawRow('Tranzaksiya ID:', paymentIdSafe, true)
    drawRow('Xizmat / Do\'kon:', shopLabel, true)
    drawRow("To'lov Summasi:", amountStr, true)
    drawRow('Sana va Vaqt:', dateSafe)
    drawRow('Foydalanuvchi ID:', customerSafe)
    drawRow('Qabul Qiluvchi Karta:', `${cardMasked} (${cardBankSafe})`)
    drawRow('Karta Egasi:', ownerSafe)
    drawRow("To'lov Holati:", isPaid ? 'Muvaffaqiyatli (Tasdiqlangan)' : statusBadgeText)

    page.drawLine({
      start: { x: 60, y: startY + 12 },
      end: { x: pageWidth - 60, y: startY + 12 },
      thickness: 1,
      color: rgb(0.85, 0.88, 0.93),
    })
    page.drawText("Ushbu chek PayGo avtomatlashtirilgan to'lov tizimi tomonidan shakllantirildi.", {
      x: 40,
      y: 80,
      size: 10,
      font: helvetica,
      color: rgb(0.5, 0.5, 0.5),
    })
  }

  const pdfBytes = await pdfDoc.save({ useObjectStreams: true })
  return Buffer.from(pdfBytes)
}

/**
 * Generates a lightweight (~1.5 KB) vector SVG receipt image for instant preview / download.
 */
export function generateReceiptSvg(details: ReceiptDetails): string {
  const shopLabel = escapeXml(details.shopName || details.title || 'PayGo Merchant')
  const payId = escapeXml(details.paymentId)
  const amountNum = Number.isFinite(Number(details.amount)) ? Math.round(Number(details.amount)) : 0
  const amountStr = `${amountNum.toLocaleString('en-US').replace(/,/g, ' ')} UZS`
  const cardMasked = escapeXml(maskCardDisplay(details.cardNumber))
  const bank = escapeXml(details.cardBank || 'HUMOCARD')
  const owner = escapeXml(details.cardOwner || 'Hisob egasi')
  const customer = escapeXml(details.customerLabel || details.userId || '-')
  const dateStr = escapeXml(details.date || new Date().toISOString().slice(0, 16).replace('T', ' '))
  const fiscal = escapeXml(details.fiscalId || computeFiscalId(details.paymentId))
  const isPaid = String(details.status || '').toLowerCase() === 'paid'
  const badgeColor = isPaid ? '#10b981' : '#f59e0b'
  const badgeText = isPaid ? "TO'LANDI" : escapeXml(String(details.status || 'PENDING').toUpperCase())

  return `<svg xmlns="http://www.w3.org/2000/svg" width="360" height="440" viewBox="0 0 360 440">
  <rect width="360" height="440" rx="18" fill="#ffffff" stroke="#e2e8f0"/>
  <rect width="360" height="68" rx="18" fill="#0f2350"/>
  <rect y="50" width="360" height="18" fill="#0f2350"/>
  <text x="20" y="32" fill="#ffffff" font-family="Arial,sans-serif" font-size="16" font-weight="700">PAYGO CHEK</text>
  <text x="20" y="50" fill="#93c5fd" font-family="Arial,sans-serif" font-size="10">${shopLabel}</text>
  <rect x="248" y="21" width="92" height="24" rx="12" fill="${badgeColor}"/>
  <text x="294" y="37" text-anchor="middle" fill="#ffffff" font-family="Arial,sans-serif" font-size="10" font-weight="700">${badgeText}</text>
  <rect x="20" y="84" width="320" height="58" rx="12" fill="#f8fafc" stroke="#e2e8f0"/>
  <text x="34" y="104" fill="#64748b" font-family="Arial,sans-serif" font-size="10" font-weight="600">TO'LANGAN SUMMA</text>
  <text x="34" y="129" fill="#0f172a" font-family="Arial,sans-serif" font-size="22" font-weight="800">${escapeXml(amountStr)}</text>
  <g font-family="Arial,sans-serif" font-size="11">
    <text x="20" y="172" fill="#64748b">To'lov ID:</text><text x="340" y="172" text-anchor="end" fill="#0f172a" font-weight="700">${payId}</text>
    <text x="20" y="200" fill="#64748b">Do'kon:</text><text x="340" y="200" text-anchor="end" fill="#0f172a" font-weight="700">${shopLabel}</text>
    <text x="20" y="228" fill="#64748b">Karta:</text><text x="340" y="228" text-anchor="end" fill="#0f172a" font-weight="700">${cardMasked}</text>
    <text x="20" y="256" fill="#64748b">Tizim:</text><text x="340" y="256" text-anchor="end" fill="#1d4ed8" font-weight="700">${bank}</text>
    <text x="20" y="284" fill="#64748b">Hisob egasi:</text><text x="340" y="284" text-anchor="end" fill="#0f172a">${owner}</text>
    <text x="20" y="312" fill="#64748b">Mijoz:</text><text x="340" y="312" text-anchor="end" fill="#0f172a">${customer}</text>
    <text x="20" y="340" fill="#64748b">Sana:</text><text x="340" y="340" text-anchor="end" fill="#0f172a">${dateStr}</text>
    <text x="20" y="368" fill="#64748b">Fiskal ID:</text><text x="340" y="368" text-anchor="end" fill="#334155">${fiscal}</text>
  </g>
  <line x1="20" y1="392" x2="340" y2="392" stroke="#e2e8f0" stroke-dasharray="4 4"/>
  <text x="180" y="416" text-anchor="middle" fill="#64748b" font-family="Arial,sans-serif" font-size="10">PayGo Secure Billing System • 0% Komissiya</text>
</svg>`
}
