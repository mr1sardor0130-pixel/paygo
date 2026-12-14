export type ShopCard = {
  id: string
  cardNumber: string
  cardLast4: string
  cardBank: string
  accountOwner: string
  isVirtual: boolean
}

export const MAX_SHOP_CARDS = 3

export function normalizeCardDigits(raw: unknown): string {
  return String(raw ?? '').replace(/\D/g, '').slice(0, 16)
}

export function normalizeShopCards(
  rawCards: unknown,
  fallback?: {
    cardNumber?: string | null
    cardLast4?: string | null
    cardBank?: string | null
    accountOwner?: string | null
    isVirtual?: boolean | null
  }
): ShopCard[] {
  let parsed: any[] = []
  if (Array.isArray(rawCards)) {
    parsed = rawCards
  } else if (typeof rawCards === 'string' && rawCards.trim()) {
    try {
      const json = JSON.parse(rawCards)
      if (Array.isArray(json)) parsed = json
    } catch {
      parsed = []
    }
  }

  const normalized: ShopCard[] = []
  const seenNumbers = new Set<string>()

  for (let i = 0; i < parsed.length && normalized.length < MAX_SHOP_CARDS; i++) {
    const item = parsed[i]
    if (!item || typeof item !== 'object') continue
    const digits = normalizeCardDigits(item.cardNumber)
    if (digits.length < 4) continue
    if (seenNumbers.has(digits)) continue
    seenNumbers.add(digits)

    const bank = String(item.cardBank || fallback?.cardBank || 'HUMOCARD').trim().slice(0, 24) || 'HUMOCARD'
    const owner = String(item.accountOwner || fallback?.accountOwner || 'Hisob egasi').trim().slice(0, 64) || 'Hisob egasi'
    normalized.push({
      id: typeof item.id === 'string' && item.id.trim() ? item.id.trim().slice(0, 32) : `card_${normalized.length + 1}`,
      cardNumber: digits,
      cardLast4: digits.slice(-4),
      cardBank: bank,
      accountOwner: owner,
      isVirtual: Boolean(item.isVirtual),
    })
  }

  if (normalized.length === 0) {
    const fallbackDigits =
      normalizeCardDigits(fallback?.cardNumber) ||
      (fallback?.cardLast4 ? `986035012345${normalizeCardDigits(fallback.cardLast4).slice(-4)}` : '9860350123453587')
    normalized.push({
      id: 'card_1',
      cardNumber: fallbackDigits,
      cardLast4: fallbackDigits.slice(-4),
      cardBank: String(fallback?.cardBank || 'HUMOCARD').trim() || 'HUMOCARD',
      accountOwner: String(fallback?.accountOwner || 'Hisob egasi').trim() || 'Hisob egasi',
      isVirtual: Boolean(fallback?.isVirtual),
    })
  }

  return normalized
}

export function getShopCards(shop: any): ShopCard[] {
  if (!shop) return normalizeShopCards([])
  return normalizeShopCards(shop.cardsJson ?? shop.cards, {
    cardNumber: shop.cardNumber,
    cardLast4: shop.cardLast4,
    cardBank: shop.cardBank,
    accountOwner: shop.accountOwner,
  })
}

export type PendingPaymentSnapshot = {
  amount?: number | null
  cardNumber?: string | null
  cardLast4?: string | null
  expiresAt?: Date | string | null
}

/**
 * Smart round-robin card selection:
 * 1. Follows strict sequential rotation (1 -> 2 -> 3 -> 1) via `cardRotationIndex`.
 * 2. Prevents same-amount collisions by skipping cards that already have an active
 *    pending payment for the exact same amount whenever an idle card exists.
 * 3. Falls back to the least-loaded card in round-robin order if all cards are busy.
 */
export function selectNextCardForPayment(
  shop: any,
  pendingPayments: PendingPaymentSnapshot[],
  amount: number
): {
  card: ShopCard
  selectedIndex: number
  nextRotationIndex: number
  cardsCount: number
} {
  const cards = getShopCards(shop)
  const count = cards.length
  if (count <= 1) {
    return {
      card: cards[0],
      selectedIndex: 0,
      nextRotationIndex: 0,
      cardsCount: count,
    }
  }

  const nowMs = Date.now()
  const activePending = (pendingPayments || []).filter((p) => {
    if (!p.expiresAt) return true
    const expMs = new Date(p.expiresAt).getTime()
    return Number.isFinite(expMs) && expMs >= nowMs
  })

  const resolvePendingLast4 = (p: PendingPaymentSnapshot): string => {
    const last4 = normalizeCardDigits(p.cardLast4)
    if (last4.length >= 4) return last4.slice(-4)
    const num = normalizeCardDigits(p.cardNumber)
    if (num.length >= 4) return num.slice(-4)
    return ''
  }

  const startIdx = Math.abs(Number(shop?.cardRotationIndex || 0)) % count
  const orderedIndices = Array.from({ length: count }, (_, offset) => (startIdx + offset) % count)

  const roundedAmount = Math.round(Number(amount) || 0)

  // Pass 1: Strict round-robin order, picking the first card with NO pending payment of same amount
  for (const idx of orderedIndices) {
    const candidate = cards[idx]
    const hasSameAmountPending = activePending.some((p) => {
      const pLast4 = resolvePendingLast4(p)
      const matchesCard = !pLast4 || pLast4 === candidate.cardLast4
      return matchesCard && Math.round(Number(p.amount) || 0) === roundedAmount
    })
    if (!hasSameAmountPending) {
      return {
        card: candidate,
        selectedIndex: idx,
        nextRotationIndex: (idx + 1) % count,
        cardsCount: count,
      }
    }
  }

  // Pass 2: All cards currently have a pending payment with this same amount -> pick least-loaded in round-robin order
  let bestIdx = orderedIndices[0]
  let bestLoad = Number.POSITIVE_INFINITY
  for (const idx of orderedIndices) {
    const candidate = cards[idx]
    const load = activePending.filter((p) => resolvePendingLast4(p) === candidate.cardLast4).length
    if (load < bestLoad) {
      bestLoad = load
      bestIdx = idx
    }
  }

  return {
    card: cards[bestIdx],
    selectedIndex: bestIdx,
    nextRotationIndex: (bestIdx + 1) % count,
    cardsCount: count,
  }
}

export function pickNextSwitchCard(
  shop: any,
  currentCardNumber?: string | null,
  currentCardLast4?: string | null,
  requestedCardId?: string | null
): {
  card: ShopCard
  selectedIndex: number
  cardsCount: number
} | null {
  const cards = getShopCards(shop)
  if (cards.length <= 1) return null

  if (requestedCardId) {
    const reqIdx = cards.findIndex((c) => c.id === requestedCardId)
    if (reqIdx !== -1) {
      return {
        card: cards[reqIdx],
        selectedIndex: reqIdx,
        cardsCount: cards.length,
      }
    }
  }

  const curDigits = normalizeCardDigits(currentCardNumber)
  const curLast4 = normalizeCardDigits(currentCardLast4).slice(-4) || curDigits.slice(-4)

  let currentIdx = -1
  if (curDigits) {
    currentIdx = cards.findIndex((c) => c.cardNumber === curDigits)
  }
  if (currentIdx === -1 && curLast4) {
    currentIdx = cards.findIndex((c) => c.cardLast4 === curLast4)
  }

  const nextIdx = currentIdx === -1 ? 0 : (currentIdx + 1) % cards.length
  return {
    card: cards[nextIdx],
    selectedIndex: nextIdx,
    cardsCount: cards.length,
  }
}
