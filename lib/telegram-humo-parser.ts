export type CardNotification = {
  amount: number
  currency: 'UZS'
  cardLast4: string
  fullCard?: string
  cardType?: 'UZCARD' | 'HUMO' | 'VISA' | 'MASTERCARD' | 'UNKNOWN'
  provider?: '@CardXabarBot' | '@humocardbot' | 'bank_sms' | 'general'
  terminal?: string
  rrn?: string
  operationId?: string
  sender?: string
  date?: string
  time?: string
  balance?: number
  raw: string
}

// Backward-compatible alias
export type HumoNotification = CardNotification

export function parseCardXabarNotification(raw: string): CardNotification | null {
  return parseBankNotification(raw)
}

export function parseHumoNotification(raw: string): CardNotification | null {
  return parseBankNotification(raw)
}

export function parseBankNotification(raw: string): CardNotification | null {
  if (!raw || typeof raw !== 'string') return null

  const cleanText = raw.trim()

  // 1. Check if it is an income transaction
  const isIncome =
    /(?:perevod\s*na\s*kartu|popolnenie|to['’`]?ldirish|kirim|tushum|mablag['’`]?\s*tushdi|qabul\s*qilindi|postuplenie|odobreno|oplata|оплата|одобрено|перевод\s*на\s*карту|пополнение)/i.test(
      cleanText
    ) ||
    /(?:➕|\+)\s*[\d\s.,]+(?:UZS|so['’`]?m)/i.test(cleanText) ||
    (!/(?:yechib|chiqim|spisanie|oplata\s*uslug|xarid|списание)/i.test(cleanText) &&
      /(?:UZS|so['’`]?m)/i.test(cleanText))

  if (!isIncome) return null

  // Exclude balance lines when extracting fallback transaction amount
  const nonBalanceText = cleanText
    .split(/\r?\n/)
    .filter((line) => !/^\s*(?:💰|💵|ostatok|balans|qoldiq|mavjud|доступно|баланс)/i.test(line))
    .join('\n')

  // 2. Extract transaction amount (Crucial: prioritize positive/transaction line over final balance)
  let amount: number | null = null

  // A) Match @CardXabarBot / @humocardbot pattern: ➕ 1.000,00 UZS or ➕ 1 000.00 UZS or + 1 000.00 UZS
  const plusMatch = cleanText.match(/(?:➕|\+)\s*([\d\s.,]+)\s*(?:UZS|so['’`]?m)?/i)
  if (plusMatch) {
    amount = cleanAmount(plusMatch[1])
  }

  // B) Match "ОПЛАТА\n1,000.00 UZS" (PDF receipt / CardXabar check format)
  if (!amount) {
    const oplataMatch = nonBalanceText.match(/(?:oplata|оплата)\s*[\n\r:]*\s*([\d\s.,]+)\s*(?:UZS|so['’`]?m)/i)
    if (oplataMatch) {
      amount = cleanAmount(oplataMatch[1])
    }
  }

  // C) Match "To'ldirish: +10 000.00 UZS" or "Kirim: 10 000 UZS"
  if (!amount) {
    const incomeWordMatch = nonBalanceText.match(
      /(?:perevod|to['’`]?ldirish|kirim|tushum|mablag['’`]?|popolnenie|summa:?)\s*[+:]?\s*([\d\s.,]+)\s*(?:UZS|so['’`]?m)?/i
    )
    if (incomeWordMatch) {
      amount = cleanAmount(incomeWordMatch[1])
    }
  }

  // D) Fallback to any currency amount on non-balance lines
  if (!amount) {
    const genericMatch = nonBalanceText.match(/([\d\s.,]+)\s*(?:UZS|so['’`]?m)/i)
    if (genericMatch) {
      amount = cleanAmount(genericMatch[1])
    }
  }

  if (!amount || amount <= 0) return null

  // 3. Extract Card Last 4 digits & determine Card Type
  let cardLast4 = ''
  let fullCard = ''
  let cardType: CardNotification['cardType'] = 'UNKNOWN'

  const lines = cleanText.split(/\r?\n/)
  const cardLine =
    lines.find((line) => line.includes('💳')) ||
    lines.find((line) => /(?:^|\s)(?:карта|karta|card|счет)\s*[:\-]/i.test(line)) ||
    lines.find((line) => /(?:humocard|uzcard|humo|visa|mastercard)\s*[*•xX\d]/i.test(line)) ||
    ''

  // Look for card on dedicated card line first:
  // e.g. "💳 HUMOCARD *8557", "💳 HUMO *8557", "💳 ***1641", "💳 561468***1641", "💳 9860 **** **** 8557"
  if (cardLine) {
    const lineMaskedMatch = cardLine.match(/\b(\d{4,6})[*•\sxX]{1,12}(\d{4})\b/)
    if (lineMaskedMatch) {
      cardLast4 = lineMaskedMatch[2]
      fullCard = lineMaskedMatch[0].replace(/\s+/g, '')
    } else {
      const lineStarMatch = cardLine.match(/(?:[*•xX]{1,12})\s*(\d{4})\b/)
      if (lineStarMatch) {
        cardLast4 = lineStarMatch[1]
        fullCard = `*${lineStarMatch[1]}`
      } else {
        const linePlainMatch = cardLine.match(/(?:💳|карта:?|karta:?|card:?|счет:?|humocard|uzcard|humo|visa|mastercard)\s*[:\-]?\s*([0-9*•\s]{4,24})/i)
        if (linePlainMatch) {
          const digitsOnly = linePlainMatch[1].replace(/\D/g, '')
          if (digitsOnly.length >= 4) {
            cardLast4 = digitsOnly.slice(-4)
            fullCard = linePlainMatch[1].replace(/\s/g, '')
          }
        }
      }
    }
  }

  // Look for full or masked numbers in whole text like 561468***1641, 8600123456781234, 9860 **** **** 3587
  if (!cardLast4) {
    const maskedMatch = cleanText.match(/\b(\d{4,6})[*•\sxX]{2,12}(\d{4})\b/)
    if (maskedMatch) {
      cardLast4 = maskedMatch[2]
      fullCard = maskedMatch[0].replace(/\s+/g, '')
    }
  }

  // Fallback: single/multi masked digits like *8557 or ***1641 anywhere in text
  if (!cardLast4) {
    const fourDigitsMatch = cleanText.match(/(?:[*•]{1,6}|[xX]{2,4})\s*(\d{4})\b/)
    if (fourDigitsMatch) {
      cardLast4 = fourDigitsMatch[1]
      fullCard = `*${fourDigitsMatch[1]}`
    }
  }

  // Identify Card Type from the card line first (avoids false UZCARD match from "UZCARD2HU" P2P labels)
  const cardDetectTarget = (cardLine || cleanText).toUpperCase()
  if (cardDetectTarget.includes('HUMOCARD') || cardDetectTarget.includes('HUMO') || cardDetectTarget.includes('9860')) {
    cardType = 'HUMO'
  } else if (
    cardDetectTarget.includes('UZCARD') ||
    cardDetectTarget.includes('UZKART') ||
    cardDetectTarget.includes('5614') ||
    cardDetectTarget.includes('8600')
  ) {
    cardType = 'UZCARD'
  } else if (cardDetectTarget.includes('VISA')) {
    cardType = 'VISA'
  } else if (cardDetectTarget.includes('MASTERCARD')) {
    cardType = 'MASTERCARD'
  } else {
    const upperAll = cleanText.toUpperCase()
    if (upperAll.includes('HUMOCARD') || upperAll.includes('9860')) {
      cardType = 'HUMO'
    } else if (upperAll.includes('UZCARD') || upperAll.includes('UZKART') || upperAll.includes('5614') || upperAll.includes('8600')) {
      cardType = 'UZCARD'
    }
  }

  // 4. Identify Provider (@CardXabarBot vs @humocardbot)
  let provider: CardNotification['provider'] = 'general'
  if (
    /humocardbot|humocard/i.test(cleanText) ||
    cardType === 'HUMO'
  ) {
    provider = '@humocardbot'
  }
  if (
    cleanText.includes('Perevod na kartu') ||
    cleanText.includes('CardXabar') ||
    cleanText.includes('MASTERCARD BLACK UZCARD') ||
    cleanText.includes('UZKART NA DR HUMO') ||
    cleanText.includes('ОДОБРЕНО')
  ) {
    provider = '@CardXabarBot'
  }

  // 5. Extract RRN, Operation ID, Terminal
  const rrnMatch = cleanText.match(/RRN\s*[:\s]*([0-9A-Za-z]+)/i)
  const rrn = rrnMatch ? rrnMatch[1] : undefined

  const opIdMatch = cleanText.match(/(?:номер операции|operation id|id):?\s*(\d+)/i)
  const operationId = opIdMatch ? opIdMatch[1] : undefined

  const termMatch = cleanText.match(/(?:терминал|идент\. терминала|terminal):?\s*([0-9A-Za-z]+)/i)
  const terminal = termMatch ? termMatch[1] : undefined

  // 6. Extract Time and Date
  const time = cleanText.match(/\b([01]?\d|2[0-3]):[0-5]\d(?::[0-5]\d)?\b/)?.[0]
  const date =
    cleanText.match(/\b\d{2}[./-]\d{2}[./-]\d{2,4}\b/)?.[0] ||
    cleanText.match(/\b\d{4}[./-]\d{2}[./-]\d{2}\b/)?.[0]

  // 7. Extract remaining balance if present (e.g. 💰 43.000,10 UZS or 💵 10 125.00 UZS)
  let balance: number | undefined
  const balMatch = cleanText.match(/(?:💰|💵|ostatok|balans|qoldiq|mavjud|баланс|доступно):?\s*([\d\s.,]+)\s*(?:UZS|so['’`]?m)?/i)
  if (balMatch) {
    balance = cleanAmount(balMatch[1]) || undefined
  }

  return {
    amount: Math.round(amount * 100) / 100,
    currency: 'UZS',
    cardLast4,
    fullCard,
    cardType,
    provider,
    terminal,
    rrn,
    operationId,
    date,
    time,
    balance,
    raw: cleanText,
  }
}

function cleanAmount(rawNum: string): number | null {
  if (!rawNum) return null
  let numStr = rawNum.replace(/[+\s]/g, '')
  if (numStr.includes(',') && numStr.includes('.')) {
    if (numStr.lastIndexOf(',') > numStr.lastIndexOf('.')) {
      // 1.000,00 -> 1000.00
      numStr = numStr.replace(/\./g, '').replace(',', '.')
    } else {
      // 1,000.00 -> 1000.00
      numStr = numStr.replace(/,/g, '')
    }
  } else if (numStr.includes(',')) {
    // 1,000 (thousands) vs 10,50 (decimal)
    if (/^\d{1,3}(,\d{3})+$/.test(numStr)) {
      numStr = numStr.replace(/,/g, '')
    } else {
      numStr = numStr.replace(',', '.')
    }
  } else if (numStr.includes('.')) {
    // 1.000 (thousands) vs 1000.00 (decimal)
    if (/^\d{1,3}(\.\d{3})+$/.test(numStr)) {
      numStr = numStr.replace(/\./g, '')
    }
  }

  const num = Number.parseFloat(numStr)
  return Number.isFinite(num) && num > 0 ? num : null
}
