'use client'

import { useEffect, useRef, useState } from 'react'
import {
  AlertCircle,
  ArrowLeft,
  Check,
  CheckCircle2,
  Clock3,
  Copy,
  FileText,
  Headphones,
  Info,
  Lock,
  RefreshCw,
  Store,
} from 'lucide-react'
import Link from 'next/link'
import { PayGoLogo } from '@/components/brand-logos'
import { DEFAULT_THEME_ID, getPaymentTheme } from '@/lib/payment-themes'

type PaymentData = {
  id: string
  amount: number
  currency: string
  status: 'pending' | 'paid' | 'expired'
  isTest?: boolean
  expiresAt: string
  matchedAt?: string
  siteLogo?: string | null
  orderInfo?: string | null
  returnUrl?: string | null
  shop: {
    id: string
    name: string
    description?: string | null
    cardNumber: string
    cardLast4: string
    cardBank: string
    accountOwner: string
    isVirtualCard?: boolean
    activeCardIndex?: number
    cardsCount?: number
    logoUrl?: string | null
    tier?: string
    theme?: string
  }
}

function formatCardNumber(card: string): string {
  const clean = card.replace(/\D/g, '')
  if (!clean) return '9860 1666 5523 8557'
  return clean.replace(/(\d{4})(?=\d)/g, '$1 ')
}

function formatAmount(amount: number): string {
  return new Intl.NumberFormat('uz-UZ').format(amount).replace(/,/g, ' ')
}

export function PaymentPage({ paymentId }: { paymentId: string }) {
  const [data, setData] = useState<PaymentData | null>(null)
  const [loading, setLoading] = useState(true)
  const [fetchError, setFetchError] = useState<string | null>(null)
  const [seconds, setSeconds] = useState(300)
  const [copiedCard, setCopiedCard] = useState(false)
  const [copiedAmount, setCopiedAmount] = useState(false)
  const [checkingManual, setCheckingManual] = useState(false)
  const [manualNotice, setManualNotice] = useState<string | null>(null)
  const [simulating, setSimulating] = useState(false)
  const [extending, setExtending] = useState(false)
  const [redirectCountdown, setRedirectCountdown] = useState<number | null>(null)
  const [currentThemeId, setCurrentThemeId] = useState<string>(DEFAULT_THEME_ID)
  const [isOwnerPreview, setIsOwnerPreview] = useState(false)
  const [shopLogoError, setShopLogoError] = useState(false)
  const [fallbackSiteLogo, setFallbackSiteLogo] = useState<string | null>(null)
  const [switchingCard, setSwitchingCard] = useState(false)
  const [switchMessage, setSwitchMessage] = useState<string | null>(null)

  const hasLoadedRef = useRef(false)

  useEffect(() => {
    setShopLogoError(false)
  }, [data?.shop?.logoUrl])

  useEffect(() => {
    fetch('/api/brand-logos', { cache: 'no-store' })
      .then((res) => res.json())
      .then((json) => {
        if (json?.ok && json?.logos?.paygo) {
          setFallbackSiteLogo(json.logos.paygo)
        }
      })
      .catch(() => {})
  }, [])

  useEffect(() => {
    if (typeof window === 'undefined') return
    const urlParams = new URLSearchParams(window.location.search)
    const previewMode = urlParams.get('preview') || urlParams.get('edit') || urlParams.get('owner')
    if (previewMode === '1' || previewMode === 'true') {
      setIsOwnerPreview(true)
    }

    const qTheme = urlParams.get('theme') || urlParams.get('design') || urlParams.get('dizayn')
    if (qTheme) {
      setCurrentThemeId(getPaymentTheme(qTheme).id)
    } else if (data?.shop?.theme) {
      setCurrentThemeId(getPaymentTheme(data.shop.theme).id)
    } else {
      setCurrentThemeId(DEFAULT_THEME_ID)
    }
  }, [data?.shop?.theme])

  const currentTheme = getPaymentTheme(currentThemeId)
  const isDark = currentTheme.isDark

  const fetchPayment = async (forceCheck = false) => {
    if (forceCheck) {
      setCheckingManual(true)
      setManualNotice(null)
    }
    try {
      const endpoint = forceCheck ? `/api/pay/${paymentId}?check=1` : `/api/pay/${paymentId}`
      const res = await fetch(endpoint, { cache: 'no-store' })
      if (res.ok) {
        const json: PaymentData = await res.json()
        if (json && json.id === paymentId) {
          hasLoadedRef.current = true
          setData(json)
          setFetchError(null)
          if (json.expiresAt) {
            const diff = Math.max(
              0,
              Math.floor((new Date(json.expiresAt).getTime() - Date.now()) / 1000)
            )
            setSeconds(diff)
          }
          if (forceCheck && json.status === 'pending') {
            setManualNotice('Hozircha o‘tkazma aniqlanmadi. Pul o‘tkazilgach bir necha soniya kuting.')
          }
        }
      } else {
        const errJson = await res.json().catch(() => ({}))
        if (!hasLoadedRef.current) {
          setFetchError(
            errJson.error === 'payment_not_found'
              ? 'To‘lov topilmadi'
              : errJson.error || 'Ma’lumotni yuklab bo‘lmadi'
          )
        }
      }
    } catch {
      if (!hasLoadedRef.current) {
        setFetchError('Server bilan aloqa uzildi')
      }
    } finally {
      setLoading(false)
      if (forceCheck) setCheckingManual(false)
    }
  }

  useEffect(() => {
    fetchPayment()
    const interval = setInterval(() => fetchPayment(false), 2500)
    return () => clearInterval(interval)
  }, [paymentId])

  useEffect(() => {
    if (data?.status !== 'pending' || seconds <= 0) return
    const timer = setInterval(() => {
      setSeconds((val) => {
        if (val <= 1) {
          fetchPayment(false)
          return 0
        }
        return val - 1
      })
    }, 1000)
    return () => clearInterval(timer)
  }, [seconds, data?.status])

  useEffect(() => {
    if (data?.status === 'paid' && data?.returnUrl) {
      setRedirectCountdown(3)
      const interval = setInterval(() => {
        setRedirectCountdown((prev) => {
          if (prev === null) return 3
          if (prev <= 1) {
            window.location.href = data.returnUrl!
            return 0
          }
          return prev - 1
        })
      }, 1000)
      return () => clearInterval(interval)
    }
  }, [data?.status, data?.returnUrl])

  const copyToClipboard = async (text: string, type: 'card' | 'amount') => {
    const cleanText = String(text || '').trim()
    let copiedOk = false
    try {
      if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(cleanText)
        copiedOk = true
      }
    } catch {
      copiedOk = false
    }

    if (!copiedOk && typeof document !== 'undefined') {
      try {
        const ta = document.createElement('textarea')
        ta.value = cleanText
        ta.setAttribute('readonly', '')
        ta.style.position = 'fixed'
        ta.style.opacity = '0'
        document.body.appendChild(ta)
        ta.select()
        document.execCommand('copy')
        document.body.removeChild(ta)
      } catch {}
    }

    if (type === 'card') {
      setCopiedCard(true)
      setTimeout(() => setCopiedCard(false), 2000)
    } else {
      setCopiedAmount(true)
      setTimeout(() => setCopiedAmount(false), 2000)
    }
  }

  const handleSwitchCard = async () => {
    if (switchingCard) return
    setSwitchingCard(true)
    setSwitchMessage(null)
    try {
      const res = await fetch(`/api/pay/${paymentId}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'switch_card' }),
      })
      const json = await res.json().catch(() => ({}))
      if (res.ok && json.ok) {
        setData((prev) =>
          prev
            ? {
                ...prev,
                shop: {
                  ...prev.shop,
                  cardNumber: json.cardNumber || prev.shop.cardNumber,
                  cardLast4: json.cardLast4 || prev.shop.cardLast4,
                  cardBank: json.cardBank || prev.shop.cardBank,
                  accountOwner: json.accountOwner || prev.shop.accountOwner,
                  isVirtualCard: Boolean(json.isVirtualCard),
                  activeCardIndex: json.activeCardIndex ?? prev.shop.activeCardIndex,
                  cardsCount: json.cardsCount ?? prev.shop.cardsCount,
                },
              }
            : prev
        )
        setCopiedCard(false)
        setSwitchMessage(`Karta yangilandi: •••• ${json.cardLast4 || ''}`)
        setTimeout(() => setSwitchMessage(null), 3000)
      } else {
        setSwitchMessage(json.message || 'Boshqa zaxira karta mavjud emas')
        setTimeout(() => setSwitchMessage(null), 3000)
      }
    } catch {
      setSwitchMessage('Kartani almashtirishda aloqa xatosi')
      setTimeout(() => setSwitchMessage(null), 3000)
    } finally {
      setSwitchingCard(false)
    }
  }

  const handleExtendTime = async () => {
    setExtending(true)
    try {
      const res = await fetch(`/api/pay/${paymentId}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'extend' }),
      })
      if (res.ok) {
        await fetchPayment(false)
      }
    } catch {
    } finally {
      setExtending(false)
    }
  }

  const handleSimulatePayment = async () => {
    setSimulating(true)
    try {
      const res = await fetch(`/api/pay/${paymentId}`, { method: 'POST' })
      if (res.ok) {
        await fetchPayment(false)
      }
    } catch {
    } finally {
      setSimulating(false)
    }
  }

  const surfaceBg = isDark ? currentTheme.amountCardBg : 'bg-white'
  const surfaceBorder = isDark ? currentTheme.amountCardBorder : 'border-slate-200'
  const innerSurface = isDark ? 'bg-white/[0.03] border-white/10' : 'bg-slate-50/80 border-slate-200'
  const mutedText = isDark ? 'text-slate-400' : 'text-slate-500'
  const primaryText = isDark ? 'text-white' : 'text-slate-900'
  const secondaryText = isDark ? 'text-slate-200' : 'text-slate-700'
  const copyBtnClass = isDark
    ? 'bg-white/[0.05] hover:bg-white/[0.1] border-white/15 text-slate-100'
    : 'bg-white hover:bg-slate-50 border-slate-200 text-slate-700'

  if (loading && !data) {
    return (
      <div className={`min-h-screen ${currentTheme.bgGradient} flex items-center justify-center px-4 ${primaryText}`}>
        <div className="flex flex-col items-center gap-3">
          <div className={`size-9 border-2 border-current border-t-transparent rounded-full animate-spin ${currentTheme.accentText}`} />
          <p className={`text-sm ${mutedText}`}>To‘lov ma’lumotlari yuklanmoqda...</p>
        </div>
      </div>
    )
  }

  if (fetchError && !data) {
    return (
      <div className={`min-h-screen ${currentTheme.bgGradient} flex items-center justify-center px-4 ${primaryText}`}>
        <div className={`max-w-md w-full rounded-2xl border ${surfaceBorder} ${surfaceBg} p-7 shadow-lg text-center`}>
          <div className="mx-auto mb-4 grid size-12 place-items-center rounded-full bg-red-500/10 border border-red-500/30 text-red-500">
            <AlertCircle size={24} />
          </div>
          <h1 className={`text-lg font-semibold ${primaryText}`}>To‘lov topilmadi</h1>
          <p className={`mt-2 text-sm ${mutedText}`}>
            Ushbu to‘lov ({paymentId}) mavjud emas yoki muddati tugagan.
          </p>
          <div className="mt-6 flex flex-col gap-2.5">
            <button
              type="button"
              onClick={() => {
                setLoading(true)
                fetchPayment(false)
              }}
              className={`inline-flex items-center justify-center gap-2 rounded-xl px-4 py-2.5 text-sm font-medium text-white transition ${currentTheme.actionBtnBg}`}
            >
              <RefreshCw size={15} />
              <span>Qayta tekshirish</span>
            </button>
            <Link
              href="/"
              className={`inline-flex items-center justify-center gap-2 rounded-xl border px-4 py-2.5 text-sm font-medium transition ${copyBtnClass}`}
            >
              <ArrowLeft size={15} />
              <span>Bosh sahifa</span>
            </Link>
          </div>
        </div>
      </div>
    )
  }

  const cardNumber = data?.shop?.cardNumber || '9860166655238557'
  const formattedCard = formatCardNumber(cardNumber)
  const cardOwner = data?.shop?.accountOwner || 'Hisob egasi'
  const cardBank = data?.shop?.cardBank || 'HUMOCARD'
  const shopName = data?.shop?.name || 'Kassa'
  const amountNumber = data?.amount ?? 0
  const formattedAmount = formatAmount(amountNumber)
  const isPaid = data?.status === 'paid'
  const isExpired = data?.status === 'expired' || seconds <= 0
  const hasMultipleCards = (data?.shop?.cardsCount || 1) > 1
  const siteLogoUrl = data?.siteLogo || fallbackSiteLogo || undefined

  const mins = Math.floor(seconds / 60)
  const secs = seconds % 60
  const formattedTimer = `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`

  return (
    <div className={`min-h-screen flex flex-col ${currentTheme.bgGradient} ${primaryText} antialiased ${currentTheme.fontClass}`}>
      {/* TOP BAR: PayGo logo (left) + Shop/Kassa name & logo (right) */}
      <header className={`w-full border-b ${currentTheme.headerBorder} ${currentTheme.headerBg} backdrop-blur-md`}>
        <div className="mx-auto max-w-5xl px-4 sm:px-6 h-16 flex items-center justify-between gap-4">
          <div className="flex items-center gap-2.5 min-w-0 shrink-0">
            <PayGoLogo className="h-7 w-auto" url={siteLogoUrl} showText={false} />
            <span className={`text-base font-bold tracking-tight whitespace-nowrap ${primaryText}`}>
              PayGo
            </span>
          </div>

          <div className="flex items-center gap-2.5 min-w-0">
            {data?.shop?.logoUrl && !shopLogoError ? (
              <img
                src={data.shop.logoUrl}
                alt={shopName}
                referrerPolicy="no-referrer"
                className="size-7 rounded-lg object-cover border border-white/15 shrink-0"
                onError={() => setShopLogoError(true)}
              />
            ) : (
              <div className={`size-7 rounded-lg ${currentTheme.accentColor} text-white flex items-center justify-center shrink-0`}>
                <Store size={15} />
              </div>
            )}
            <span className={`text-sm font-semibold truncate max-w-[180px] sm:max-w-[260px] ${primaryText}`}>
              {shopName}
            </span>
          </div>
        </div>
      </header>

      {/* SECURITY NOTICE ROW */}
      <div className="w-full mx-auto max-w-5xl px-4 sm:px-6 pt-3 flex justify-end">
        <div className={`inline-flex items-center gap-1.5 text-xs font-medium ${mutedText}`}>
          <Lock size={13} className="text-emerald-500" />
          <span>Xavfsiz to‘lov</span>
        </div>
      </div>

      {/* MAIN CHECKOUT CONTAINER */}
      <main className="flex-1 flex flex-col items-center justify-center px-4 py-6 sm:py-8">
        {isPaid ? (
          <div className={`w-full max-w-[480px] rounded-2xl border ${surfaceBorder} ${surfaceBg} p-6 sm:p-8 shadow-xl text-center`}>
            <div className="mx-auto mb-4 grid size-14 place-items-center rounded-full bg-emerald-500/15 border border-emerald-500/30 text-emerald-500">
              <CheckCircle2 size={30} />
            </div>
            <h1 className={`text-xl font-bold ${primaryText}`}>To‘lov muvaffaqiyatli tasdiqlandi</h1>
            <p className={`mt-1.5 text-sm ${mutedText}`}>
              {formattedAmount} UZS miqdoridagi o‘tkazma qabul qilindi.
            </p>

            <div className={`mt-6 rounded-xl border p-4 text-left space-y-2.5 text-sm ${innerSurface}`}>
              <div className="flex justify-between gap-4">
                <span className={mutedText}>Miqdor</span>
                <span className={`font-semibold font-mono tabular-nums ${primaryText}`}>
                  {formattedAmount} UZS
                </span>
              </div>
              <div className="flex justify-between gap-4">
                <span className={mutedText}>Karta</span>
                <span className={`font-mono tabular-nums ${secondaryText}`}>{formattedCard}</span>
              </div>
              <div className="flex justify-between gap-4">
                <span className={mutedText}>Qabul qiluvchi</span>
                <span className={secondaryText}>{shopName}</span>
              </div>
              <div className="flex justify-between gap-4">
                <span className={mutedText}>To‘lov ID</span>
                <span className={`font-mono text-xs ${mutedText}`}>{paymentId}</span>
              </div>
            </div>

            <div className="mt-6 flex flex-col gap-2.5">
              <Link
                href={`/pay/${paymentId}/receipt`}
                target="_blank"
                className={`inline-flex items-center justify-center gap-2 rounded-xl px-4 py-3 text-sm font-semibold text-white transition ${currentTheme.actionBtnBg}`}
              >
                <FileText size={16} />
                <span>Chekni yuklab olish</span>
              </Link>
              {data?.returnUrl ? (
                <a
                  href={data.returnUrl}
                  className={`inline-flex items-center justify-center gap-2 rounded-xl border px-4 py-2.5 text-sm font-medium transition ${copyBtnClass}`}
                >
                  <ArrowLeft size={15} />
                  <span>Do‘konga qaytish</span>
                </a>
              ) : (
                <Link
                  href="/"
                  className={`inline-flex items-center justify-center gap-2 rounded-xl border px-4 py-2.5 text-sm font-medium transition ${copyBtnClass}`}
                >
                  <ArrowLeft size={15} />
                  <span>Bosh sahifa</span>
                </Link>
              )}
              {redirectCountdown !== null && (
                <p className={`text-xs mt-1 ${currentTheme.accentText}`}>
                  {redirectCountdown} soniyadan so‘ng do‘konga qaytarilasiz...
                </p>
              )}
            </div>
          </div>
        ) : isExpired ? (
          <div className={`w-full max-w-[480px] rounded-2xl border ${surfaceBorder} ${surfaceBg} p-6 sm:p-8 shadow-xl text-center`}>
            <div className="mx-auto mb-4 grid size-14 place-items-center rounded-full bg-red-500/10 border border-red-500/30 text-red-500">
              <AlertCircle size={28} />
            </div>
            <h1 className={`text-xl font-bold ${primaryText}`}>To‘lov muddati tugadi</h1>
            <p className={`mt-2 text-sm ${mutedText}`}>
              Ajratilgan vaqt yakunlandi. Davom etish uchun to‘lov vaqtini uzaytirishingiz mumkin.
            </p>
            <div className="mt-6 flex flex-col gap-2.5">
              <button
                type="button"
                onClick={handleExtendTime}
                disabled={extending}
                className={`inline-flex items-center justify-center gap-2 rounded-xl px-4 py-3 text-sm font-semibold text-white transition disabled:opacity-60 ${currentTheme.actionBtnBg}`}
              >
                <RefreshCw size={15} className={extending ? 'animate-spin' : ''} />
                <span>{extending ? 'Uzaytirilmoqda...' : 'To‘lov vaqtini uzaytirish'}</span>
              </button>
              <Link
                href="/"
                className={`inline-flex items-center justify-center gap-2 rounded-xl border px-4 py-2.5 text-sm font-medium transition ${copyBtnClass}`}
              >
                <ArrowLeft size={15} />
                <span>Bosh sahifa</span>
              </Link>
            </div>
          </div>
        ) : (
          <div className="w-full max-w-[500px]">
            {/* PAGE HEADING */}
            <div className="text-center mb-6">
              <h1 className={`text-2xl sm:text-[28px] font-bold tracking-tight text-balance ${primaryText}`}>
                Ushbu kartaga to‘lovni amalga oshiring
              </h1>
              <p className={`mt-2 text-sm leading-relaxed max-w-md mx-auto ${mutedText}`}>
                To‘lovni muvaffaqiyatli yakunlash uchun faqat ko‘rsatilgan karta va aniq miqdordan foydalaning.
              </p>
            </div>

            {/* SINGLE CHECKOUT CARD */}
            <section className={`rounded-2xl border ${surfaceBorder} ${surfaceBg} p-5 sm:p-6 shadow-xl space-y-5`}>
              {/* 1. Card Block */}
              <div className={`rounded-xl border p-4 space-y-4 ${innerSurface}`}>
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <div className="flex items-center gap-2 text-xs">
                      <span className={mutedText}>Karta raqami</span>
                      {data?.shop?.isVirtualCard && (
                        <>
                          <span className={mutedText} aria-hidden="true">·</span>
                          <span className="font-semibold text-purple-400">Virtual karta</span>
                        </>
                      )}
                    </div>
                    <button
                      type="button"
                      onClick={() => copyToClipboard(cardNumber.replace(/\D/g, ''), 'card')}
                      title="Karta raqamini nusxalash"
                      className={`mt-1.5 text-left font-mono tabular-nums text-lg sm:text-[21px] font-bold tracking-wide select-all transition hover:opacity-80 ${primaryText}`}
                    >
                      {formattedCard}
                    </button>
                  </div>

                  <button
                    type="button"
                    onClick={() => copyToClipboard(cardNumber.replace(/\D/g, ''), 'card')}
                    className={`inline-flex items-center gap-1.5 rounded-lg border px-3 py-1.5 text-xs font-medium whitespace-nowrap shrink-0 transition active:scale-[0.98] ${copyBtnClass}`}
                  >
                    {copiedCard ? (
                      <>
                        <Check size={14} className="text-emerald-500" />
                        <span>Nusxalandi</span>
                      </>
                    ) : (
                      <>
                        <Copy size={14} />
                        <span>Nusxa olish</span>
                      </>
                    )}
                  </button>
                </div>

                <div className={`pt-3 border-t ${isDark ? 'border-white/10' : 'border-slate-200'} flex items-center justify-between gap-4 text-xs`}>
                  <div className="min-w-0">
                    <p className={mutedText}>Karta egasi</p>
                    <p className={`mt-0.5 font-semibold truncate ${secondaryText}`}>{cardOwner}</p>
                  </div>
                  <div className="text-right shrink-0">
                    <p className={mutedText}>To‘lov tizimi</p>
                    <p className={`mt-0.5 font-semibold ${secondaryText}`}>{cardBank}</p>
                  </div>
                </div>

                {hasMultipleCards && (
                  <div className={`pt-3 border-t ${isDark ? 'border-white/10' : 'border-slate-200'} flex items-center justify-between gap-3 text-xs`}>
                    <span className={mutedText}>
                      {data?.shop?.isVirtualCard
                        ? 'Bank ilovasi qabul qilmasa boshqa kartaga o‘ting'
                        : `Karta ${data?.shop?.activeCardIndex || 1}/${data?.shop?.cardsCount}`}
                    </span>
                    <button
                      type="button"
                      onClick={handleSwitchCard}
                      disabled={switchingCard}
                      className={`inline-flex items-center gap-1.5 font-medium whitespace-nowrap shrink-0 transition hover:underline disabled:opacity-60 ${currentTheme.accentText}`}
                    >
                      <RefreshCw size={13} className={switchingCard ? 'animate-spin' : ''} />
                      <span>{switchingCard ? 'Almashtirilmoqda...' : 'Kartani almashtirish'}</span>
                    </button>
                  </div>
                )}
              </div>

              {switchMessage && (
                <p className={`text-xs font-medium text-center ${currentTheme.accentText}`}>
                  {switchMessage}
                </p>
              )}

              {/* 2. Amount Row */}
              <div className="flex items-center justify-between gap-3 px-1">
                <div>
                  <p className={`text-xs ${mutedText}`}>To‘lov miqdori</p>
                  <p className={`mt-0.5 text-2xl sm:text-[28px] font-bold font-mono tabular-nums tracking-tight ${primaryText}`}>
                    {formattedAmount} <span className={`text-lg font-semibold ${mutedText}`}>UZS</span>
                  </p>
                </div>

                <button
                  type="button"
                  onClick={() => copyToClipboard(String(amountNumber), 'amount')}
                  className={`inline-flex items-center gap-1.5 rounded-lg border px-3 py-1.5 text-xs font-medium whitespace-nowrap shrink-0 transition active:scale-[0.98] ${copyBtnClass}`}
                >
                  {copiedAmount ? (
                    <>
                      <Check size={14} className="text-emerald-500" />
                      <span>Nusxalandi</span>
                    </>
                  ) : (
                    <>
                      <Copy size={14} />
                      <span>Nusxa olish</span>
                    </>
                  )}
                </button>
              </div>

              {/* 3. Exact Amount Notice */}
              <div className={`rounded-xl border px-3.5 py-3 flex items-start gap-2.5 text-xs leading-relaxed ${innerSurface}`}>
                <Info size={16} className={`${mutedText} shrink-0 mt-0.5`} />
                <p className={secondaryText}>
                  <span className={`font-semibold ${primaryText}`}>Diqqat:</span> Faqat ko‘rsatilgan miqdorda to‘lang ({formattedAmount} UZS). Boshqa miqdor qabul qilinmaydi.
                </p>
              </div>

              {/* 4. Countdown Timer Row */}
              <div className={`rounded-xl border px-3.5 py-3 flex items-center justify-between gap-3 text-xs ${innerSurface}`}>
                <div className="flex items-center gap-2">
                  <Clock3 size={16} className={mutedText} />
                  <span className={secondaryText}>
                    To‘lov uchun qolgan vaqt:{' '}
                    <strong className={`font-mono tabular-nums font-bold ${primaryText}`}>
                      {formattedTimer}
                    </strong>
                  </span>
                </div>
                <span
                  aria-hidden="true"
                  className={`size-4 rounded-full border-2 border-current border-t-transparent animate-spin opacity-75 ${currentTheme.accentText}`}
                />
              </div>

              {/* 5. Confirm Button */}
              <div className="space-y-2.5">
                <button
                  type="button"
                  onClick={() => fetchPayment(true)}
                  disabled={checkingManual}
                  className={`w-full rounded-xl py-3 px-4 text-sm font-semibold text-white shadow-md transition active:scale-[0.99] disabled:opacity-70 ${currentTheme.actionBtnBg}`}
                >
                  {checkingManual ? 'Tekshirilmoqda...' : 'To‘lovni tasdiqlash'}
                </button>

                <p className={`text-center text-xs ${mutedText}`}>
                  To‘lov amalga oshirilgandan so‘ng tizim avtomatik ravishda tekshiradi.
                </p>

                {manualNotice && (
                  <p className={`text-center text-xs ${currentTheme.accentText}`}>
                    {manualNotice}
                  </p>
                )}

                {data?.isTest && isOwnerPreview && (
                  <button
                    type="button"
                    onClick={handleSimulatePayment}
                    disabled={simulating}
                    className={`w-full rounded-xl border py-2 px-4 text-xs font-medium transition ${copyBtnClass}`}
                  >
                    {simulating ? 'Tasdiqlanmoqda...' : 'Test to‘lovni tasdiqlash'}
                  </button>
                )}
              </div>
            </section>
          </div>
        )}
      </main>

      {/* MINIMAL FOOTER */}
      <footer className={`w-full border-t ${currentTheme.headerBorder} py-4 px-4 sm:px-6`}>
        <div className={`mx-auto max-w-5xl flex flex-col sm:flex-row items-center justify-between gap-3 text-xs ${mutedText}`}>
          <div className="flex flex-wrap items-center justify-center gap-2">
            <Link href="/legal#terms" className="hover:underline whitespace-nowrap">
              Yordam
            </Link>
            <span aria-hidden="true">·</span>
            <Link href="/legal#privacy" className="hover:underline whitespace-nowrap">
              Maxfiylik siyosati
            </Link>
            <span aria-hidden="true">·</span>
            <Link href="/legal#offer" className="hover:underline whitespace-nowrap">
              Ommaviy oferta
            </Link>
            <span aria-hidden="true">·</span>
            <span className="font-mono">{paymentId}</span>
          </div>

          <a
            href="https://t.me/Paygorasmiy"
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-2 hover:underline whitespace-nowrap"
          >
            <Headphones size={14} />
            <span>Texnik ko‘mak: @Paygorasmiy</span>
          </a>
        </div>
      </footer>
    </div>
  )
}
