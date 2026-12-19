'use client'

import { useCallback, useEffect, useState } from 'react'
import {
  Activity,
  AlertCircle,
  Check,
  CheckCircle2,
  Clock,
  Copy,
  CreditCard,
  ExternalLink,
  Eye,
  FileText,
  Key,
  Loader2,
  RefreshCw,
  RotateCcw,
  Search,
  Send,
  ShieldCheck,
  Store,
  User,
  Webhook,
  X,
  XCircle,
} from 'lucide-react'

function formatMoney(val: unknown): string {
  const num = Number(val) || 0
  return num.toLocaleString('uz-UZ')
}

function formatDate(val?: string | Date | null): string {
  if (!val) return '—'
  const d = new Date(val)
  if (Number.isNaN(d.getTime())) return '—'
  return d.toLocaleString('uz-UZ', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  })
}

function formatCardDisplay(card?: string | null, last4?: string | null): string {
  const digits = String(card || '').replace(/\D/g, '')
  if (digits.length === 16) {
    return `${digits.slice(0, 4)} ${digits.slice(4, 8)} ${digits.slice(8, 12)} ${digits.slice(12, 16)}`
  }
  return last4 ? `•••• ${last4}` : '—'
}

function statusMeta(status?: string | null): { label: string; textClass: string } {
  switch (status) {
    case 'paid':
      return { label: 'To‘langan', textClass: 'text-[#15803d]' }
    case 'pending':
      return { label: 'Kutilmoqda', textClass: 'text-[#b45309]' }
    case 'expired':
      return { label: 'Muddati o‘tgan', textClass: 'text-[#b91c1c]' }
    case 'rejected':
      return { label: 'Rad etilgan', textClass: 'text-[#64748b]' }
    default:
      return { label: status || 'Noma’lum', textClass: 'text-[#64748b]' }
  }
}

function userbotStatusMeta(status?: string | null): { label: string; textClass: string } {
  switch (status) {
    case 'active':
      return { label: 'Faol', textClass: 'text-[#15803d]' }
    case 'legacy':
      return { label: 'Sessiya bor', textClass: 'text-[#1d4ed8]' }
    case 'error':
    case 'disconnected':
      return { label: 'Uzilgan / Xato', textClass: 'text-[#b91c1c]' }
    default:
      return { label: 'Ulanmagan', textClass: 'text-[#64748b]' }
  }
}

function isSafeExternalUrl(url?: string | null): boolean {
  if (!url) return false
  try {
    const parsed = new URL(url, 'https://paygo-pearl.vercel.app')
    return parsed.protocol === 'https:' || parsed.protocol === 'http:'
  } catch {
    return false
  }
}

function buildAuthHeaders(token: string) {
  return {
    Authorization: `Bearer ${token}`,
  }
}

export interface AdminPaymentsExplorerProps {
  token: string
  showToast: (text: string, type?: 'success' | 'error') => void
  onOpenShop: (shopId: string) => void
  onOpenUser: (userId: string) => void
  initialShopId?: string
  initialUserId?: string
}

export function AdminPaymentsExplorer({
  token,
  showToast,
  onOpenShop,
  onOpenUser,
  initialShopId = '',
  initialUserId = '',
}: AdminPaymentsExplorerProps) {
  const [rows, setRows] = useState<any[]>([])
  const [summary, setSummary] = useState<any>(null)
  const [shopsList, setShopsList] = useState<Array<{ id: string; name: string; userId: string }>>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)

  const [query, setQuery] = useState('')
  const [appliedQuery, setAppliedQuery] = useState('')
  const [statusFilter, setStatusFilter] = useState<'all' | 'paid' | 'pending' | 'expired' | 'rejected'>('all')
  const [typeFilter, setTypeFilter] = useState<'all' | 'real' | 'test'>('all')
  const [shopFilter, setShopFilter] = useState(initialShopId)
  const [userFilter, setUserFilter] = useState(initialUserId)
  const [selectedPaymentId, setSelectedPaymentId] = useState<string | null>(null)

  const loadPayments = useCallback(async () => {
    if (!token) {
      setError('Admin sessiyasi topilmadi. Iltimos qayta tizimga kiring.')
      setLoading(false)
      return
    }
    setLoading(true)
    setError(null)
    try {
      const params = new URLSearchParams({
        view: 'payments',
        status: statusFilter,
        type: typeFilter,
        limit: '150',
      })
      if (appliedQuery.trim()) params.set('q', appliedQuery.trim())
      if (shopFilter) params.set('shopId', shopFilter)
      if (userFilter) params.set('userId', userFilter)

      const res = await fetch(`/api/admin/support?${params.toString()}`, {
        headers: buildAuthHeaders(token),
      })
      const data = await res.json()
      if (!res.ok || !data.ok) {
        setError(data.error || 'Tranzaksiyalarni yuklab bo‘lmadi')
      } else {
        setRows(data.payments || [])
        setSummary(data.summary || null)
        if (Array.isArray(data.shops)) setShopsList(data.shops)
      }
    } catch {
      setError('Server bilan aloqa uzildi')
    } finally {
      setLoading(false)
    }
  }, [token, statusFilter, typeFilter, appliedQuery, shopFilter, userFilter])

  useEffect(() => {
    loadPayments()
  }, [loadPayments])

  const resetFilters = () => {
    setQuery('')
    setAppliedQuery('')
    setStatusFilter('all')
    setTypeFilter('all')
    setShopFilter('')
    setUserFilter('')
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-4">
        <div>
          <h2 className="text-xl font-bold tracking-tight text-[#0f172a]">
            Barcha mijozlar tranzaksiyalari
          </h2>
          <p className="mt-1 text-xs text-[#64748b]">
            Har bir do‘kon va foydalanuvchi to‘lovlarini, buyurtma ID, bank xabari va webhook holatini kuzating
          </p>
        </div>
        <button
          type="button"
          onClick={loadPayments}
          className="inline-flex items-center justify-center gap-1.5 rounded-lg border border-[#cbd5e1] bg-white px-4 py-2 text-xs font-semibold text-[#0f172a] hover:bg-[#f8fafc] transition whitespace-nowrap shrink-0"
        >
          <RefreshCw size={13} className={loading ? 'animate-spin' : ''} />
          <span>Yangilash</span>
        </button>
      </div>

      {/* Flat Hairline KPI Strip */}
      <div className="grid grid-cols-2 lg:grid-cols-5 border border-[#e2e8f0] rounded-xl bg-white divide-y lg:divide-y-0 lg:divide-x divide-[#e2e8f0]">
        <div className="p-4">
          <p className="text-xs text-[#64748b]">Topilgan to‘lovlar</p>
          <p className="mt-1 text-xl font-bold font-mono tabular-nums text-[#0f172a]">
            {summary ? summary.totalCount : '—'}
          </p>
        </div>
        <div className="p-4">
          <p className="text-xs text-[#64748b]">To‘langan hajm</p>
          <p className="mt-1 text-xl font-bold font-mono tabular-nums text-[#15803d]">
            {summary ? `${formatMoney(summary.totalVolume)}` : '—'}
            <span className="ml-1 text-xs font-sans font-normal text-[#64748b]">UZS</span>
          </p>
        </div>
        <div className="p-4">
          <p className="text-xs text-[#64748b]">Tasdiqlangan</p>
          <p className="mt-1 text-xl font-bold font-mono tabular-nums text-[#0f172a]">
            {summary ? summary.paidCount : '—'}
          </p>
        </div>
        <div className="p-4">
          <p className="text-xs text-[#64748b]">Kutilmoqda</p>
          <p className="mt-1 text-xl font-bold font-mono tabular-nums text-[#b45309]">
            {summary ? summary.pendingCount : '—'}
          </p>
        </div>
        <div className="p-4">
          <p className="text-xs text-[#64748b]">Webhook xatolari</p>
          <p className={`mt-1 text-xl font-bold font-mono tabular-nums ${summary?.failedWebhooksCount ? 'text-[#b91c1c]' : 'text-[#0f172a]'}`}>
            {summary ? summary.failedWebhooksCount : '—'}
          </p>
        </div>
      </div>

      {/* Filters Toolbar */}
      <div className="border border-[#e2e8f0] rounded-xl bg-white p-4 space-y-3">
        <div className="flex flex-col lg:flex-row gap-3">
          <form
            onSubmit={(e) => {
              e.preventDefault()
              setAppliedQuery(query)
            }}
            className="flex-1 flex gap-2"
          >
            <div className="relative flex-1">
              <Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-[#94a3b8]" />
              <input
                type="text"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="pay_..., orderId, Telegram ID, do‘kon, karta oxiri..."
                className="w-full rounded-lg border border-[#cbd5e1] bg-white pl-9 pr-3 py-2 text-xs text-[#0f172a] placeholder-[#94a3b8] focus:border-[#1769e0] focus:outline-none"
              />
            </div>
            <button
              type="submit"
              className="rounded-lg bg-[#0f172a] px-4 py-2 text-xs font-semibold text-white hover:bg-[#1e293b] transition whitespace-nowrap shrink-0"
            >
              Qidirish
            </button>
          </form>

          <select
            value={shopFilter}
            onChange={(e) => setShopFilter(e.target.value)}
            className="rounded-lg border border-[#cbd5e1] bg-white px-3 py-2 text-xs text-[#0f172a] focus:border-[#1769e0] focus:outline-none min-w-[180px]"
          >
            <option value="">Barcha do‘konlar</option>
            {shopsList.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name} ({s.userId})
              </option>
            ))}
          </select>

          <input
            type="text"
            value={userFilter}
            onChange={(e) => setUserFilter(e.target.value.trim())}
            placeholder="Telegram ID bo‘yicha"
            className="rounded-lg border border-[#cbd5e1] bg-white px-3 py-2 text-xs font-mono text-[#0f172a] placeholder-[#94a3b8] focus:border-[#1769e0] focus:outline-none w-full lg:w-[160px]"
          />
        </div>

        <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
          <div className="flex items-center gap-1 bg-[#f1f5f9] p-1 rounded-lg overflow-x-auto">
            {(
              [
                ['all', 'Barchasi'],
                ['paid', 'To‘langan'],
                ['pending', 'Kutilmoqda'],
                ['expired', 'Muddati o‘tgan'],
                ['rejected', 'Rad etilgan'],
              ] as const
            ).map(([val, label]) => (
              <button
                key={val}
                type="button"
                onClick={() => setStatusFilter(val)}
                className={`px-3 py-1.5 text-xs font-medium rounded-md transition whitespace-nowrap shrink-0 ${
                  statusFilter === val
                    ? 'bg-white text-[#0f172a] shadow-xs'
                    : 'text-[#64748b] hover:text-[#0f172a]'
                }`}
              >
                {label}
              </button>
            ))}
          </div>

          <div className="flex items-center gap-2">
            <div className="flex items-center gap-1 bg-[#f1f5f9] p-1 rounded-lg">
              {(
                [
                  ['all', 'Hammasi'],
                  ['real', 'Real'],
                  ['test', 'Test'],
                ] as const
              ).map(([val, label]) => (
                <button
                  key={val}
                  type="button"
                  onClick={() => setTypeFilter(val)}
                  className={`px-3 py-1.5 text-xs font-medium rounded-md transition whitespace-nowrap shrink-0 ${
                    typeFilter === val
                      ? 'bg-white text-[#0f172a] shadow-xs'
                      : 'text-[#64748b] hover:text-[#0f172a]'
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>

            {(appliedQuery || statusFilter !== 'all' || typeFilter !== 'all' || shopFilter || userFilter) && (
              <button
                type="button"
                onClick={resetFilters}
                className="text-xs font-medium text-[#1769e0] hover:underline whitespace-nowrap shrink-0"
              >
                Tozalash
              </button>
            )}
          </div>
        </div>
      </div>

      {/* Data Table */}
      <div className="border border-[#e2e8f0] rounded-xl bg-white overflow-hidden">
        {error ? (
          <div className="p-8 text-center">
            <AlertCircle size={24} className="mx-auto text-[#b91c1c] mb-2" />
            <p className="text-sm font-semibold text-[#0f172a]">{error}</p>
            <button
              type="button"
              onClick={loadPayments}
              className="mt-3 rounded-lg border border-[#cbd5e1] bg-white px-4 py-2 text-xs font-semibold text-[#0f172a] hover:bg-[#f8fafc]"
            >
              Qayta urinish
            </button>
          </div>
        ) : loading ? (
          <div className="divide-y divide-[#f1f5f9]">
            {[1, 2, 3, 4, 5].map((i) => (
              <div key={i} className="p-4 flex items-center justify-between gap-4 animate-pulse">
                <div className="h-4 w-40 rounded bg-[#e2e8f0]" />
                <div className="h-4 w-32 rounded bg-[#e2e8f0]" />
                <div className="h-4 w-24 rounded bg-[#e2e8f0]" />
                <div className="h-4 w-20 rounded bg-[#e2e8f0]" />
              </div>
            ))}
          </div>
        ) : rows.length === 0 ? (
          <div className="p-12 text-center">
            <CreditCard size={28} className="mx-auto text-[#94a3b8] mb-2" />
            <p className="text-sm font-semibold text-[#0f172a]">Tranzaksiyalar topilmadi</p>
            <p className="mt-1 text-xs text-[#64748b]">
              Qidiruv shartini o‘zgartiring yoki filtrlarni tozalang.
            </p>
            <button
              type="button"
              onClick={resetFilters}
              className="mt-4 rounded-lg border border-[#cbd5e1] bg-white px-4 py-2 text-xs font-semibold text-[#0f172a] hover:bg-[#f8fafc]"
            >
              Filtrlarni tozalash
            </button>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="bg-[#f8fafc] border-b border-[#e2e8f0] text-[#475569] font-semibold">
                <tr>
                  <th className="py-3 px-4">To‘lov / Buyurtma ID</th>
                  <th className="py-3 px-4">Do‘kon va egasi</th>
                  <th className="py-3 px-4 text-right">Summa</th>
                  <th className="py-3 px-4">Karta</th>
                  <th className="py-3 px-4">Holat</th>
                  <th className="py-3 px-4">Webhook</th>
                  <th className="py-3 px-4">Sana</th>
                  <th className="py-3 px-4 text-right">Amal</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#f1f5f9]">
                {rows.map((p) => {
                  const st = statusMeta(p.effectiveStatus)
                  return (
                    <tr
                      key={p.id}
                      onClick={() => setSelectedPaymentId(p.id)}
                      className="hover:bg-[#f8fafc] cursor-pointer transition-colors"
                    >
                      <td className="py-3 px-4">
                        <div className="font-mono font-semibold text-[#0f172a]">{p.id}</div>
                        <div className="text-[11px] text-[#64748b] font-mono">
                          {p.orderId ? p.orderId : 'Buyurtma ID yo‘q'}
                        </div>
                      </td>
                      <td className="py-3 px-4" onClick={(e) => e.stopPropagation()}>
                        <button
                          type="button"
                          onClick={() => p.shopId !== 'system_tariff' && onOpenShop(p.shopId)}
                          className={`font-semibold text-left ${p.shopId !== 'system_tariff' ? 'text-[#0f172a] hover:text-[#1769e0] hover:underline' : 'text-[#0f172a]'}`}
                        >
                          {p.shopName}
                        </button>
                        <div className="text-[11px] text-[#64748b]">
                          <button
                            type="button"
                            onClick={() => onOpenUser(p.shopOwnerId)}
                            className="font-mono hover:text-[#1769e0] hover:underline"
                          >
                            {p.shopOwnerId}
                          </button>
                          {p.userId && p.userId !== p.shopOwnerId && (
                            <>
                              <span aria-hidden="true"> · </span>
                              <span className="font-mono">Mijoz: {p.userId}</span>
                            </>
                          )}
                        </div>
                      </td>
                      <td className="py-3 px-4 text-right font-mono tabular-nums font-semibold text-[#0f172a] whitespace-nowrap">
                        {formatMoney(p.amount)} {p.currency}
                      </td>
                      <td className="py-3 px-4 font-mono text-[#334155] whitespace-nowrap">
                        {p.cardLast4 ? `*${p.cardLast4}` : '—'}
                        {p.isVirtualCard && (
                          <span className="text-[#64748b] font-sans"> · Virtual</span>
                        )}
                      </td>
                      <td className="py-3 px-4 whitespace-nowrap">
                        <span className={`font-semibold ${st.textClass}`}>{st.label}</span>
                        <span className="text-[#64748b]">
                          {' · '}
                          {p.isTest ? 'Test' : 'Real'}
                        </span>
                      </td>
                      <td className="py-3 px-4 whitespace-nowrap">
                        {p.lastWebhook ? (
                          <span
                            className={
                              p.lastWebhook.status === 'success'
                                ? 'text-[#15803d] font-medium'
                                : 'text-[#b91c1c] font-medium'
                            }
                            title={p.lastWebhook.response}
                          >
                            {p.lastWebhook.status === 'success' ? 'Yuborildi' : 'Xatolik'}
                          </span>
                        ) : p.shopWebhookUrl ? (
                          <span className="text-[#64748b]">Yuborilmagan</span>
                        ) : (
                          <span className="text-[#94a3b8]">Sozlanmagan</span>
                        )}
                      </td>
                      <td className="py-3 px-4 font-mono tabular-nums text-[11px] text-[#64748b] whitespace-nowrap">
                        {formatDate(p.createdAt)}
                      </td>
                      <td className="py-3 px-4 text-right whitespace-nowrap">
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation()
                            setSelectedPaymentId(p.id)
                          }}
                          className="inline-flex items-center gap-1 rounded-md border border-[#cbd5e1] bg-white px-2.5 py-1 text-[11px] font-semibold text-[#0f172a] hover:bg-[#f1f5f9]"
                        >
                          <Eye size={12} />
                          <span>Batafsil</span>
                        </button>
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {selectedPaymentId && (
        <AdminPaymentDetailDrawer
          paymentId={selectedPaymentId}
          token={token}
          showToast={showToast}
          onClose={() => setSelectedPaymentId(null)}
          onChanged={loadPayments}
          onOpenShop={(sid) => {
            setSelectedPaymentId(null)
            onOpenShop(sid)
          }}
          onOpenUser={(uid) => {
            setSelectedPaymentId(null)
            onOpenUser(uid)
          }}
        />
      )}
    </div>
  )
}

export interface AdminPaymentDetailDrawerProps {
  paymentId: string
  token: string
  showToast: (text: string, type?: 'success' | 'error') => void
  onClose: () => void
  onChanged?: () => void
  onOpenShop: (shopId: string) => void
  onOpenUser: (userId: string) => void
}

export function AdminPaymentDetailDrawer({
  paymentId,
  token,
  showToast,
  onClose,
  onChanged,
  onOpenShop,
  onOpenUser,
}: AdminPaymentDetailDrawerProps) {
  const [detail, setDetail] = useState<any>(null)
  const [loading, setLoading] = useState(true)
  const [busyAction, setBusyAction] = useState<string | null>(null)
  const [confirmMode, setConfirmMode] = useState(false)
  const [confirmNote, setConfirmNote] = useState('')
  const [confirmSendWebhook, setConfirmSendWebhook] = useState(true)
  const [rejectMode, setRejectMode] = useState(false)

  const loadDetail = useCallback(async () => {
    setLoading(true)
    try {
      const res = await fetch(
        `/api/admin/support?view=payment_detail&paymentId=${encodeURIComponent(paymentId)}`,
        { headers: buildAuthHeaders(token) }
      )
      const data = await res.json()
      if (res.ok && data.ok) {
        setDetail(data)
      } else {
        showToast(data.error || 'To‘lov tafsiloti yuklanmadi', 'error')
      }
    } catch {
      showToast('Server bilan aloqa uzildi', 'error')
    } finally {
      setLoading(false)
    }
  }, [paymentId, token, showToast])

  useEffect(() => {
    loadDetail()
  }, [loadDetail])

  const runAction = async (action: string, payload: Record<string, unknown> = {}) => {
    setBusyAction(action)
    try {
      const res = await fetch('/api/admin/support', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...buildAuthHeaders(token),
        },
        body: JSON.stringify({ action, paymentId, ...payload }),
      })
      const data = await res.json()
      if (res.ok && data.ok) {
        showToast(data.message || 'Bajarildi')
        setConfirmMode(false)
        setRejectMode(false)
        setConfirmNote('')
        await loadDetail()
        onChanged?.()
      } else {
        showToast(data.message || data.error || 'Amal bajarilmadi', 'error')
      }
    } catch {
      showToast('Server bilan aloqa uzildi', 'error')
    } finally {
      setBusyAction(null)
    }
  }

  const p = detail?.payment
  const shop = detail?.shop
  const st = statusMeta(p?.effectiveStatus)

  return (
    <div className="fixed inset-0 z-50 flex justify-end">
      <div onClick={onClose} className="fixed inset-0 bg-[#0f172a]/50 backdrop-blur-xs" />
      <div className="relative z-10 w-full max-w-xl bg-white h-full overflow-y-auto border-l border-[#e2e8f0] flex flex-col">
        <div className="sticky top-0 z-10 bg-white border-b border-[#e2e8f0] px-6 py-4 flex items-center justify-between gap-4">
          <div className="min-w-0">
            <p className="text-xs text-[#64748b]">Tranzaksiya tafsilotlari</p>
            <h3 className="text-base font-bold font-mono text-[#0f172a] truncate">{paymentId}</h3>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={loadDetail}
              className="rounded-lg border border-[#cbd5e1] p-2 text-[#475569] hover:bg-[#f8fafc]"
              title="Yangilash"
            >
              <RefreshCw size={14} className={loading ? 'animate-spin' : ''} />
            </button>
            <button
              type="button"
              onClick={onClose}
              className="rounded-lg border border-[#cbd5e1] p-2 text-[#475569] hover:bg-[#f8fafc]"
              title="Yopish"
            >
              <X size={14} />
            </button>
          </div>
        </div>

        <div className="p-6 space-y-6 flex-1">
          {loading && !detail ? (
            <div className="py-16 text-center text-xs text-[#64748b]">
              <Loader2 size={22} className="mx-auto animate-spin text-[#1769e0] mb-2" />
              Yuklanmoqda...
            </div>
          ) : p ? (
            <>
              {/* Headline Amount & Status */}
              <div className="pb-5 border-b border-[#e2e8f0] flex flex-wrap items-end justify-between gap-4">
                <div>
                  <p className="text-2xl font-bold font-mono tabular-nums text-[#0f172a]">
                    {formatMoney(p.amount)}{' '}
                    <span className="text-sm font-sans font-medium text-[#64748b]">{p.currency}</span>
                  </p>
                  <p className="mt-1 text-xs">
                    <span className={`font-semibold ${st.textClass}`}>{st.label}</span>
                    <span className="text-[#64748b]">
                      {' · '}
                      {p.isTest ? 'Test to‘lov' : 'Real to‘lov'}
                      {p.isVirtualCard ? ' · Virtual karta' : ''}
                    </span>
                  </p>
                </div>

                <div className="flex flex-wrap gap-2">
                  {isSafeExternalUrl(p.payUrl) && (
                    <a
                      href={p.payUrl}
                      target="_blank"
                      rel="noreferrer"
                      className="inline-flex items-center gap-1 rounded-lg border border-[#cbd5e1] bg-white px-3 py-1.5 text-xs font-semibold text-[#0f172a] hover:bg-[#f8fafc]"
                    >
                      <ExternalLink size={12} />
                      <span>To‘lov sahifasi</span>
                    </a>
                  )}
                  {isSafeExternalUrl(p.receiptPdfUrl) && (
                    <a
                      href={p.receiptPdfUrl}
                      target="_blank"
                      rel="noreferrer"
                      className="inline-flex items-center gap-1 rounded-lg border border-[#cbd5e1] bg-white px-3 py-1.5 text-xs font-semibold text-[#0f172a] hover:bg-[#f8fafc]"
                    >
                      <FileText size={12} />
                      <span>PDF chek</span>
                    </a>
                  )}
                </div>
              </div>

              {/* Quick Support Actions */}
              <div className="space-y-3">
                <h4 className="text-xs font-semibold text-[#0f172a]">Qo‘llab-quvvatlash amallari</h4>
                <div className="flex flex-wrap gap-2">
                  {p.effectiveStatus === 'pending' && (
                    <button
                      type="button"
                      disabled={busyAction !== null}
                      onClick={() => runAction('sync_userbot', { shopId: p.shopId, userId: shop?.userId || p.userId })}
                      className="inline-flex items-center gap-1.5 rounded-lg bg-[#1769e0] px-3.5 py-2 text-xs font-semibold text-white hover:bg-[#1254b7] disabled:opacity-60"
                    >
                      {busyAction === 'sync_userbot' ? <Loader2 size={13} className="animate-spin" /> : <RefreshCw size={13} />}
                      <span>Userbotni sinxronlash</span>
                    </button>
                  )}

                  {p.effectiveWebhookUrl && (
                    <button
                      type="button"
                      disabled={busyAction !== null}
                      onClick={() => runAction('resend_webhook', { webhookUrl: p.effectiveWebhookUrl })}
                      className="inline-flex items-center gap-1.5 rounded-lg border border-[#cbd5e1] bg-white px-3.5 py-2 text-xs font-semibold text-[#0f172a] hover:bg-[#f8fafc] disabled:opacity-60"
                    >
                      {busyAction === 'resend_webhook' ? <Loader2 size={13} className="animate-spin" /> : <Webhook size={13} />}
                      <span>Webhookni qayta yuborish</span>
                    </button>
                  )}

                  {p.effectiveStatus !== 'paid' && (
                    <>
                      <button
                        type="button"
                        disabled={busyAction !== null}
                        onClick={() => {
                          setConfirmMode((v) => !v)
                          setRejectMode(false)
                        }}
                        className="inline-flex items-center gap-1.5 rounded-lg border border-[#15803d] bg-white px-3.5 py-2 text-xs font-semibold text-[#15803d] hover:bg-[#f0fdf4] disabled:opacity-60"
                      >
                        <CheckCircle2 size={13} />
                        <span>Qo‘lda tasdiqlash</span>
                      </button>

                      <button
                        type="button"
                        disabled={busyAction !== null}
                        onClick={() => runAction('extend_payment', { minutes: 60 })}
                        className="inline-flex items-center gap-1.5 rounded-lg border border-[#cbd5e1] bg-white px-3.5 py-2 text-xs font-semibold text-[#0f172a] hover:bg-[#f8fafc] disabled:opacity-60"
                      >
                        <Clock size={13} />
                        <span>+1 soat uzaytirish</span>
                      </button>
                    </>
                  )}

                  {p.status === 'pending' && (
                    <button
                      type="button"
                      disabled={busyAction !== null}
                      onClick={() => {
                        setRejectMode((v) => !v)
                        setConfirmMode(false)
                      }}
                      className="inline-flex items-center gap-1.5 rounded-lg border border-[#fca5a5] bg-white px-3.5 py-2 text-xs font-semibold text-[#b91c1c] hover:bg-[#fef2f2] disabled:opacity-60"
                    >
                      <XCircle size={13} />
                      <span>Rad etish</span>
                    </button>
                  )}
                </div>

                {confirmMode && (
                  <div className="border border-[#bbf7d0] bg-[#f0fdf4] rounded-lg p-4 space-y-3">
                    <p className="text-xs font-semibold text-[#14532d]">
                      Diqqat: To‘lov bank hisobida haqiqatan tushganini tekshirgach tasdiqlang.
                    </p>
                    <input
                      type="text"
                      value={confirmNote}
                      onChange={(e) => setConfirmNote(e.target.value)}
                      placeholder="Izoh (masalan: HUMO cheki ko‘rildi, 17:38)"
                      className="w-full rounded-md border border-[#86efac] bg-white px-3 py-2 text-xs text-[#0f172a] focus:outline-none"
                    />
                    <label className="flex items-center gap-2 text-xs text-[#14532d]">
                      <input
                        type="checkbox"
                        checked={confirmSendWebhook}
                        onChange={(e) => setConfirmSendWebhook(e.target.checked)}
                      />
                      <span>Hamkor webhook manziliga payment.paid yuborilsin</span>
                    </label>
                    <div className="flex gap-2">
                      <button
                        type="button"
                        disabled={busyAction !== null}
                        onClick={() =>
                          runAction('manual_confirm_payment', {
                            note: confirmNote,
                            sendWebhook: confirmSendWebhook,
                          })
                        }
                        className="rounded-md bg-[#15803d] px-4 py-1.5 text-xs font-semibold text-white hover:bg-[#166534] disabled:opacity-60"
                      >
                        {busyAction === 'manual_confirm_payment' ? 'Tasdiqlanmoqda...' : 'Ha, tasdiqlash'}
                      </button>
                      <button
                        type="button"
                        onClick={() => setConfirmMode(false)}
                        className="rounded-md border border-[#cbd5e1] bg-white px-3 py-1.5 text-xs font-medium text-[#475569]"
                      >
                        Bekor qilish
                      </button>
                    </div>
                  </div>
                )}

                {rejectMode && (
                  <div className="border border-[#fecaca] bg-[#fef2f2] rounded-lg p-4 space-y-2">
                    <p className="text-xs font-semibold text-[#7f1d1d]">
                      Ushbu kutilayotgan to‘lovni rad etmoqchimisiz?
                    </p>
                    <div className="flex gap-2">
                      <button
                        type="button"
                        disabled={busyAction !== null}
                        onClick={() => runAction('reject_payment')}
                        className="rounded-md bg-[#b91c1c] px-4 py-1.5 text-xs font-semibold text-white hover:bg-[#991b1b]"
                      >
                        Ha, rad etish
                      </button>
                      <button
                        type="button"
                        onClick={() => setRejectMode(false)}
                        className="rounded-md border border-[#cbd5e1] bg-white px-3 py-1.5 text-xs font-medium text-[#475569]"
                      >
                        Bekor qilish
                      </button>
                    </div>
                  </div>
                )}
              </div>

              {/* Key Metadata Grid */}
              <div className="border-t border-[#e2e8f0] pt-5 grid grid-cols-1 sm:grid-cols-2 gap-x-6 gap-y-3 text-xs">
                <div>
                  <span className="text-[#64748b] block">Buyurtma ID (orderId)</span>
                  <div className="flex items-center gap-1.5 mt-0.5">
                    <span className="font-mono font-semibold text-[#0f172a]">{p.orderId || '—'}</span>
                    {p.orderId && (
                      <button
                        type="button"
                        onClick={() => {
                          navigator.clipboard.writeText(String(p.orderId))
                          showToast('Buyurtma ID nusxalandi')
                        }}
                        className="text-[#94a3b8] hover:text-[#0f172a]"
                      >
                        <Copy size={12} />
                      </button>
                    )}
                  </div>
                </div>

                <div>
                  <span className="text-[#64748b] block">Do‘kon</span>
                  {shop ? (
                    <button
                      type="button"
                      onClick={() => onOpenShop(shop.id)}
                      className="mt-0.5 font-semibold text-[#1769e0] hover:underline"
                    >
                      {shop.name}
                    </button>
                  ) : (
                    <span className="mt-0.5 font-mono text-[#0f172a]">{p.shopId}</span>
                  )}
                </div>

                <div>
                  <span className="text-[#64748b] block">Mijoz Telegram ID</span>
                  <button
                    type="button"
                    onClick={() => onOpenUser(p.userId)}
                    className="mt-0.5 font-mono font-semibold text-[#1769e0] hover:underline"
                  >
                    {p.userId}
                  </button>
                </div>

                <div>
                  <span className="text-[#64748b] block">Biriktirilgan karta</span>
                  <span className="mt-0.5 font-mono text-[#0f172a] block">
                    {formatCardDisplay(p.cardNumber, p.cardLast4)}
                  </span>
                  <span className="text-[11px] text-[#64748b]">
                    {p.accountOwner || shop?.accountOwner || '—'} · {p.cardBank || 'HUMOCARD'}
                  </span>
                </div>

                <div>
                  <span className="text-[#64748b] block">Yaratilgan vaqt</span>
                  <span className="mt-0.5 font-mono tabular-nums text-[#0f172a] block">
                    {formatDate(p.createdAt)}
                  </span>
                </div>

                <div>
                  <span className="text-[#64748b] block">Tasdiqlangan vaqt</span>
                  <span className="mt-0.5 font-mono tabular-nums text-[#0f172a] block">
                    {formatDate(p.matchedAt)}
                  </span>
                </div>

                <div>
                  <span className="text-[#64748b] block">Muddati tugashi</span>
                  <span className="mt-0.5 font-mono tabular-nums text-[#0f172a] block">
                    {formatDate(p.expiresAt)}
                  </span>
                </div>

                <div>
                  <span className="text-[#64748b] block">Webhook URL</span>
                  <span className="mt-0.5 font-mono text-[11px] text-[#0f172a] break-all block">
                    {p.effectiveWebhookUrl || 'O‘rnatilmagan'}
                  </span>
                </div>
              </div>

              {/* Raw Bank Message */}
              <div className="border-t border-[#e2e8f0] pt-5 space-y-2">
                <h4 className="text-xs font-semibold text-[#0f172a]">Bank xabari / Izoh</h4>
                <pre className="rounded-lg border border-[#e2e8f0] bg-[#f8fafc] p-3 text-xs font-mono text-[#334155] whitespace-pre-wrap break-words">
                  {p.sourceMessage || 'Ma’lumot yo‘q'}
                </pre>
              </div>

              {/* Webhook Delivery Logs */}
              <div className="border-t border-[#e2e8f0] pt-5 space-y-2">
                <h4 className="text-xs font-semibold text-[#0f172a]">
                  Webhook yetkazish tarixi ({detail?.deliveryLogs?.length || 0})
                </h4>
                {!detail?.deliveryLogs?.length ? (
                  <p className="text-xs text-[#64748b]">Hali webhook yuborilmagan.</p>
                ) : (
                  <div className="divide-y divide-[#f1f5f9] border border-[#e2e8f0] rounded-lg">
                    {detail.deliveryLogs.map((log: any) => (
                      <div key={log.id} className="p-3 text-xs space-y-1">
                        <div className="flex items-center justify-between gap-2">
                          <span className={log.status === 'success' ? 'font-semibold text-[#15803d]' : 'font-semibold text-[#b91c1c]'}>
                            {log.target} · {log.status === 'success' ? 'Muvaffaqiyatli' : 'Xatolik'}
                          </span>
                          <span className="font-mono tabular-nums text-[11px] text-[#64748b]">
                            {formatDate(log.createdAt)}
                          </span>
                        </div>
                        <p className="font-mono text-[11px] text-[#334155] break-all">
                          {log.response || '—'}
                        </p>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              {/* Audit Logs */}
              {detail?.auditLogs?.length > 0 && (
                <div className="border-t border-[#e2e8f0] pt-5 space-y-2">
                  <h4 className="text-xs font-semibold text-[#0f172a]">
                    Tizim va admin harakatlari
                  </h4>
                  <div className="divide-y divide-[#f1f5f9] border border-[#e2e8f0] rounded-lg">
                    {detail.auditLogs.map((a: any) => (
                      <div key={a.id} className="p-3 text-xs">
                        <div className="flex items-center justify-between gap-2">
                          <span className="font-semibold text-[#0f172a]">{a.action}</span>
                          <span className="font-mono tabular-nums text-[11px] text-[#64748b]">
                            {formatDate(a.createdAt)}
                          </span>
                        </div>
                        <p className="text-[11px] text-[#64748b] font-mono mt-0.5 break-all">
                          Ijrochi: {a.userId} · {a.details || ''}
                        </p>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </>
          ) : null}
        </div>
      </div>
    </div>
  )
}

export interface AdminShopInspectorModalProps {
  shopId: string
  token: string
  showToast: (text: string, type?: 'success' | 'error') => void
  onClose: () => void
  onChanged?: () => void
  onOpenUser: (userId: string) => void
  onViewAllShopPayments: (shopId: string) => void
}

export function AdminShopInspectorModal({
  shopId,
  token,
  showToast,
  onClose,
  onChanged,
  onOpenUser,
  onViewAllShopPayments,
}: AdminShopInspectorModalProps) {
  const [data, setData] = useState<any>(null)
  const [loading, setLoading] = useState(true)
  const [activeSection, setActiveSection] = useState<'overview' | 'payments' | 'webhooks' | 'settings'>('overview')
  const [form, setForm] = useState<any>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [selectedPaymentId, setSelectedPaymentId] = useState<string | null>(null)

  const loadShop = useCallback(async () => {
    setLoading(true)
    try {
      const res = await fetch(
        `/api/admin/support?view=shop_detail&shopId=${encodeURIComponent(shopId)}`,
        { headers: buildAuthHeaders(token) }
      )
      const json = await res.json()
      if (res.ok && json.ok) {
        setData(json)
        setForm({
          name: json.shop.name || '',
          description: json.shop.description || '',
          cardNumber: json.shop.cardNumber || '',
          accountOwner: json.shop.accountOwner || '',
          cardBank: json.shop.cardBank || 'HUMOCARD',
          webhookUrl: json.shop.webhookUrl || '',
          returnUrl: json.shop.returnUrl || '',
          telegramChannelId: json.shop.telegramChannelId || '',
          logoUrl: json.shop.logoUrl || '',
          approved: Boolean(json.shop.approved),
          tier: json.shop.tier === 'premium' ? 'premium' : 'free',
        })
      } else {
        showToast(json.error || 'Do‘kon ma’lumotlarini yuklab bo‘lmadi', 'error')
      }
    } catch {
      showToast('Server bilan aloqa uzildi', 'error')
    } finally {
      setLoading(false)
    }
  }, [shopId, token, showToast])

  useEffect(() => {
    loadShop()
  }, [loadShop])

  const runAction = async (action: string, payload: Record<string, unknown> = {}) => {
    setBusy(action)
    try {
      const res = await fetch('/api/admin/support', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...buildAuthHeaders(token),
        },
        body: JSON.stringify({ action, shopId, ...payload }),
      })
      const json = await res.json()
      if (res.ok && json.ok) {
        showToast(json.message || 'Saqlandi')
        await loadShop()
        onChanged?.()
      } else {
        showToast(json.message || json.error || 'Xatolik yuz berdi', 'error')
      }
    } catch {
      showToast('Server bilan aloqa uzildi', 'error')
    } finally {
      setBusy(null)
    }
  }

  const shop = data?.shop
  const primaryUserbot = data?.userbots?.[0]
  const ubMeta = userbotStatusMeta(
    primaryUserbot?.status || (shop?.hasUserbotSession ? 'legacy' : 'none')
  )

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
      <div onClick={onClose} className="fixed inset-0 bg-[#0f172a]/55 backdrop-blur-xs" />
      <div className="relative z-10 w-full max-w-4xl max-h-[90vh] bg-white rounded-xl border border-[#e2e8f0] flex flex-col overflow-hidden">
        {/* Header */}
        <div className="px-6 py-4 border-b border-[#e2e8f0] flex items-center justify-between gap-4">
          <div className="min-w-0">
            <h3 className="text-base font-bold text-[#0f172a] truncate">
              {shop ? shop.name : 'Do‘kon tafsilotlari'}
            </h3>
            {shop && (
              <p className="text-xs text-[#64748b] truncate">
                <span className="font-mono">{shop.id}</span>
                <span aria-hidden="true"> · </span>
                <button
                  type="button"
                  onClick={() => onOpenUser(shop.userId)}
                  className="font-mono text-[#1769e0] hover:underline"
                >
                  Egasi: {shop.userId}
                </button>
                <span aria-hidden="true"> · </span>
                <span className={shop.approved ? 'text-[#15803d] font-medium' : 'text-[#b45309] font-medium'}>
                  {shop.approved ? 'Tasdiqlangan' : 'Kutilmoqda'}
                </span>
                <span aria-hidden="true"> · </span>
                <span>{shop.tier === 'premium' ? 'Premium' : 'Bepul'}</span>
              </p>
            )}
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={loadShop}
              className="rounded-lg border border-[#cbd5e1] p-2 text-[#475569] hover:bg-[#f8fafc]"
              title="Yangilash"
            >
              <RefreshCw size={14} className={loading ? 'animate-spin' : ''} />
            </button>
            <button
              type="button"
              onClick={onClose}
              className="rounded-lg border border-[#cbd5e1] p-2 text-[#475569] hover:bg-[#f8fafc]"
              title="Yopish"
            >
              <X size={14} />
            </button>
          </div>
        </div>

        {/* Section Tabs */}
        <div className="px-6 py-2.5 bg-[#f8fafc] border-b border-[#e2e8f0] flex items-center gap-1 overflow-x-auto">
          {(
            [
              ['overview', 'Holat va kartalar'],
              ['payments', `Tranzaksiyalar (${data?.payments?.length || 0})`],
              ['webhooks', `Webhook loglari (${data?.webhookLogs?.length || 0})`],
              ['settings', 'Sozlamalarni tahrirlash'],
            ] as const
          ).map(([id, label]) => (
            <button
              key={id}
              type="button"
              onClick={() => setActiveSection(id)}
              className={`px-3 py-1.5 text-xs font-semibold rounded-md transition whitespace-nowrap shrink-0 ${
                activeSection === id
                  ? 'bg-white text-[#0f172a] border border-[#e2e8f0]'
                  : 'text-[#64748b] hover:text-[#0f172a]'
              }`}
            >
              {label}
            </button>
          ))}
        </div>

        {/* Content */}
        <div className="p-6 overflow-y-auto flex-1 space-y-6">
          {loading && !data ? (
            <div className="py-16 text-center text-xs text-[#64748b]">
              <Loader2 size={22} className="mx-auto animate-spin text-[#1769e0] mb-2" />
              Do‘kon ma’lumotlari yuklanmoqda...
            </div>
          ) : shop ? (
            <>
              {activeSection === 'overview' && (
                <div className="space-y-6">
                  {/* Flat Metrics Strip */}
                  <div className="grid grid-cols-2 sm:grid-cols-4 border border-[#e2e8f0] rounded-xl divide-y sm:divide-y-0 sm:divide-x divide-[#e2e8f0]">
                    <div className="p-4">
                      <p className="text-xs text-[#64748b]">To‘langan hajm</p>
                      <p className="mt-1 text-lg font-bold font-mono tabular-nums text-[#15803d]">
                        {formatMoney(data.stats.totalVolume)}
                      </p>
                    </div>
                    <div className="p-4">
                      <p className="text-xs text-[#64748b]">To‘langan / Jami</p>
                      <p className="mt-1 text-lg font-bold font-mono tabular-nums text-[#0f172a]">
                        {data.stats.paidPayments} / {data.stats.totalPayments}
                      </p>
                    </div>
                    <div className="p-4">
                      <p className="text-xs text-[#64748b]">Kutilmoqda</p>
                      <p className="mt-1 text-lg font-bold font-mono tabular-nums text-[#b45309]">
                        {data.stats.pendingPayments}
                      </p>
                    </div>
                    <div className="p-4">
                      <p className="text-xs text-[#64748b]">Webhook xatolari</p>
                      <p className={`mt-1 text-lg font-bold font-mono tabular-nums ${data.stats.failedWebhooks ? 'text-[#b91c1c]' : 'text-[#0f172a]'}`}>
                        {data.stats.failedWebhooks}
                      </p>
                    </div>
                  </div>

                  {/* Quick Support Actions */}
                  <div className="flex flex-wrap gap-2">
                    <button
                      type="button"
                      disabled={busy !== null}
                      onClick={() => runAction('sync_userbot', { userId: shop.userId })}
                      className="inline-flex items-center gap-1.5 rounded-lg bg-[#1769e0] px-4 py-2 text-xs font-semibold text-white hover:bg-[#1254b7] disabled:opacity-60"
                    >
                      {busy === 'sync_userbot' ? <Loader2 size={13} className="animate-spin" /> : <RefreshCw size={13} />}
                      <span>Userbotni sinxronlash</span>
                    </button>
                    {shop.webhookUrl && (
                      <button
                        type="button"
                        disabled={busy !== null}
                        onClick={() => runAction('test_webhook', { webhookUrl: shop.webhookUrl })}
                        className="inline-flex items-center gap-1.5 rounded-lg border border-[#cbd5e1] bg-white px-4 py-2 text-xs font-semibold text-[#0f172a] hover:bg-[#f8fafc] disabled:opacity-60"
                      >
                        {busy === 'test_webhook' ? <Loader2 size={13} className="animate-spin" /> : <Webhook size={13} />}
                        <span>Webhookni sinash</span>
                      </button>
                    )}
                    {shop.cardsCount > 1 && (
                      <button
                        type="button"
                        disabled={busy !== null}
                        onClick={() => runAction('reset_card_rotation')}
                        className="inline-flex items-center gap-1.5 rounded-lg border border-[#cbd5e1] bg-white px-4 py-2 text-xs font-semibold text-[#0f172a] hover:bg-[#f8fafc] disabled:opacity-60"
                      >
                        <RotateCcw size={13} />
                        <span>Karta navbatini 1 ga qaytarish</span>
                      </button>
                    )}
                    <button
                      type="button"
                      disabled={busy !== null}
                      onClick={() => runAction('update_shop_settings', { approved: !shop.approved })}
                      className={`inline-flex items-center gap-1.5 rounded-lg border px-4 py-2 text-xs font-semibold ${
                        shop.approved
                          ? 'border-[#fca5a5] text-[#b91c1c] hover:bg-[#fef2f2]'
                          : 'border-[#15803d] text-[#15803d] hover:bg-[#f0fdf4]'
                      }`}
                    >
                      <ShieldCheck size={13} />
                      <span>{shop.approved ? 'Do‘konni to‘xtatish' : 'Do‘konni tasdiqlash'}</span>
                    </button>
                  </div>

                  {/* Connection Health */}
                  <div className="border-t border-[#e2e8f0] pt-5 grid grid-cols-1 md:grid-cols-2 gap-6 text-xs">
                    <div className="space-y-2">
                      <h4 className="font-semibold text-[#0f172a] flex items-center gap-1.5">
                        <Activity size={14} className="text-[#475569]" />
                        <span>Monitoring (Userbot / Business Bot)</span>
                      </h4>
                      <div className="border border-[#e2e8f0] rounded-lg p-3.5 space-y-1.5">
                        <div className="flex justify-between gap-2">
                          <span className="text-[#64748b]">Userbot holati</span>
                          <span className={`font-semibold ${ubMeta.textClass}`}>{ubMeta.label}</span>
                        </div>
                        <div className="flex justify-between gap-2">
                          <span className="text-[#64748b]">Oxirgi faollik</span>
                          <span className="font-mono tabular-nums text-[#0f172a]">
                            {formatDate(primaryUserbot?.lastEventAt)}
                          </span>
                        </div>
                        <div className="flex justify-between gap-2">
                          <span className="text-[#64748b]">Telegram Business Bot</span>
                          <span className="text-[#0f172a]">
                            {data.businessBots?.some((b: any) => b.isEnabled) ? 'Faol' : 'Ulanmagan'}
                          </span>
                        </div>
                        {primaryUserbot?.error && (
                          <p className="pt-2 border-t border-[#f1f5f9] text-[11px] font-mono text-[#b91c1c] break-words">
                            Oxirgi xato: {primaryUserbot.error}
                          </p>
                        )}
                      </div>
                    </div>

                    <div className="space-y-2">
                      <h4 className="font-semibold text-[#0f172a] flex items-center gap-1.5">
                        <Key size={14} className="text-[#475569]" />
                        <span>API kalitlar ({data.apiKeys?.length || 0})</span>
                      </h4>
                      {!data.apiKeys?.length ? (
                        <div className="border border-[#e2e8f0] rounded-lg p-3.5 text-[#64748b]">
                          API kalit yaratilmagan.
                        </div>
                      ) : (
                        <div className="border border-[#e2e8f0] rounded-lg divide-y divide-[#f1f5f9]">
                          {data.apiKeys.map((k: any) => (
                            <div key={k.id} className="p-3 flex items-center justify-between gap-2">
                              <span className="font-mono text-[#0f172a]">{k.keyPreview}</span>
                              <span className="text-[11px] text-[#64748b]">
                                {k.active ? 'Faol' : 'O‘chirilgan'} · {k.lastUsedAt ? formatDate(k.lastUsedAt) : 'Ishlatilmagan'}
                              </span>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  </div>

                  {/* Assigned Cards */}
                  <div className="border-t border-[#e2e8f0] pt-5 space-y-2">
                    <div className="flex items-center justify-between gap-2">
                      <h4 className="text-xs font-semibold text-[#0f172a] flex items-center gap-1.5">
                        <CreditCard size={14} className="text-[#475569]" />
                        <span>Biriktirilgan kartalar ({shop.cards?.length || 0} ta)</span>
                      </h4>
                      <span className="text-[11px] text-[#64748b] font-mono tabular-nums">
                        Navbat indeksi: {(shop.cardRotationIndex || 0) % Math.max(1, shop.cardsCount || 1) + 1} / {shop.cardsCount || 1}
                      </span>
                    </div>
                    <div className="border border-[#e2e8f0] rounded-lg divide-y divide-[#f1f5f9]">
                      {(shop.cards || []).map((c: any, idx: number) => (
                        <div key={c.id || idx} className="p-3 flex flex-wrap items-center justify-between gap-2 text-xs">
                          <div>
                            <span className="font-mono font-semibold text-[#0f172a]">
                              {idx + 1}. {formatCardDisplay(c.cardNumber, c.cardLast4)}
                            </span>
                            <span className="text-[#64748b]">
                              {' · '}
                              {c.cardBank || 'HUMOCARD'}
                              {c.isVirtual ? ' · Virtual' : ''}
                            </span>
                          </div>
                          <span className="text-[#475569]">{c.accountOwner || '—'}</span>
                        </div>
                      ))}
                    </div>
                  </div>
                </div>
              )}

              {activeSection === 'payments' && (
                <div className="space-y-3">
                  <div className="flex items-center justify-between">
                    <p className="text-xs text-[#64748b]">
                      So‘nggi {data.payments?.length || 0} ta to‘lov
                    </p>
                    <button
                      type="button"
                      onClick={() => onViewAllShopPayments(shop.id)}
                      className="text-xs font-semibold text-[#1769e0] hover:underline"
                    >
                      To‘liq ro‘yxatda ochish →
                    </button>
                  </div>
                  {!data.payments?.length ? (
                    <p className="py-8 text-center text-xs text-[#64748b]">
                      Ushbu do‘konda hali tranzaksiyalar yo‘q.
                    </p>
                  ) : (
                    <div className="overflow-x-auto border border-[#e2e8f0] rounded-lg">
                      <table className="w-full text-left text-xs">
                        <thead className="bg-[#f8fafc] border-b border-[#e2e8f0] text-[#475569] font-semibold">
                          <tr>
                            <th className="p-3">To‘lov / Buyurtma</th>
                            <th className="p-3 text-right">Summa</th>
                            <th className="p-3">Karta</th>
                            <th className="p-3">Holat</th>
                            <th className="p-3">Webhook</th>
                            <th className="p-3">Sana</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-[#f1f5f9]">
                          {data.payments.map((p: any) => {
                            const st = statusMeta(p.effectiveStatus)
                            return (
                              <tr
                                key={p.id}
                                onClick={() => setSelectedPaymentId(p.id)}
                                className="hover:bg-[#f8fafc] cursor-pointer"
                              >
                                <td className="p-3">
                                  <div className="font-mono font-semibold text-[#0f172a]">{p.id}</div>
                                  <div className="font-mono text-[11px] text-[#64748b]">
                                    {p.orderId || '—'}
                                  </div>
                                </td>
                                <td className="p-3 text-right font-mono tabular-nums font-semibold text-[#0f172a] whitespace-nowrap">
                                  {formatMoney(p.amount)} UZS
                                </td>
                                <td className="p-3 font-mono text-[#334155]">
                                  {p.cardLast4 ? `*${p.cardLast4}` : '—'}
                                </td>
                                <td className="p-3 whitespace-nowrap">
                                  <span className={`font-semibold ${st.textClass}`}>{st.label}</span>
                                  <span className="text-[#64748b]"> · {p.isTest ? 'Test' : 'Real'}</span>
                                </td>
                                <td className="p-3 whitespace-nowrap">
                                  {p.lastWebhook ? (
                                    <span className={p.lastWebhook.status === 'success' ? 'text-[#15803d]' : 'text-[#b91c1c]'}>
                                      {p.lastWebhook.status === 'success' ? 'Yuborildi' : 'Xatolik'}
                                    </span>
                                  ) : (
                                    <span className="text-[#94a3b8]">—</span>
                                  )}
                                </td>
                                <td className="p-3 font-mono tabular-nums text-[11px] text-[#64748b] whitespace-nowrap">
                                  {formatDate(p.createdAt)}
                                </td>
                              </tr>
                            )
                          })}
                        </tbody>
                      </table>
                    </div>
                  )}
                </div>
              )}

              {activeSection === 'webhooks' && (
                <div className="space-y-4">
                  <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                    <span className="font-mono text-[#334155] break-all">
                      Manzil: {shop.webhookUrl || 'O‘rnatilmagan'}
                    </span>
                    {shop.webhookUrl && (
                      <button
                        type="button"
                        disabled={busy !== null}
                        onClick={() => runAction('test_webhook', { webhookUrl: shop.webhookUrl })}
                        className="rounded-lg border border-[#cbd5e1] bg-white px-3 py-1.5 text-xs font-semibold text-[#0f172a] hover:bg-[#f8fafc]"
                      >
                        Sinov webhook yuborish
                      </button>
                    )}
                  </div>
                  {!data.webhookLogs?.length ? (
                    <p className="py-8 text-center text-xs text-[#64748b]">
                      Webhook yetkazish loglari hali mavjud emas.
                    </p>
                  ) : (
                    <div className="divide-y divide-[#f1f5f9] border border-[#e2e8f0] rounded-lg">
                      {data.webhookLogs.map((l: any) => (
                        <div key={l.id} className="p-3 text-xs space-y-1">
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div className="flex items-center gap-2">
                              <span className={l.status === 'success' ? 'font-semibold text-[#15803d]' : 'font-semibold text-[#b91c1c]'}>
                                {l.status === 'success' ? 'Muvaffaqiyatli' : 'Xatolik'}
                              </span>
                              <button
                                type="button"
                                onClick={() => setSelectedPaymentId(l.paymentId)}
                                className="font-mono text-[#1769e0] hover:underline"
                              >
                                {l.paymentId}
                              </button>
                            </div>
                            <span className="font-mono tabular-nums text-[11px] text-[#64748b]">
                              {formatDate(l.createdAt)}
                            </span>
                          </div>
                          <p className="font-mono text-[11px] text-[#334155] break-all">
                            {l.response || '—'}
                          </p>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}

              {activeSection === 'settings' && form && (
                <form
                  onSubmit={(e) => {
                    e.preventDefault()
                    runAction('update_shop_settings', form)
                  }}
                  className="space-y-4"
                >
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                    <div>
                      <label className="text-xs font-medium text-[#475569] block mb-1">Do‘kon nomi</label>
                      <input
                        type="text"
                        value={form.name}
                        onChange={(e) => setForm({ ...form, name: e.target.value })}
                        className="w-full rounded-lg border border-[#cbd5e1] px-3 py-2 text-xs text-[#0f172a]"
                      />
                    </div>
                    <div>
                      <label className="text-xs font-medium text-[#475569] block mb-1">Hisob egasi</label>
                      <input
                        type="text"
                        value={form.accountOwner}
                        onChange={(e) => setForm({ ...form, accountOwner: e.target.value })}
                        className="w-full rounded-lg border border-[#cbd5e1] px-3 py-2 text-xs text-[#0f172a]"
                      />
                    </div>
                    <div>
                      <label className="text-xs font-medium text-[#475569] block mb-1">Asosiy karta raqami</label>
                      <input
                        type="text"
                        value={form.cardNumber}
                        onChange={(e) => setForm({ ...form, cardNumber: e.target.value })}
                        className="w-full rounded-lg border border-[#cbd5e1] px-3 py-2 text-xs font-mono text-[#0f172a]"
                      />
                    </div>
                    <div>
                      <label className="text-xs font-medium text-[#475569] block mb-1">Bank / Tizim</label>
                      <input
                        type="text"
                        value={form.cardBank}
                        onChange={(e) => setForm({ ...form, cardBank: e.target.value })}
                        className="w-full rounded-lg border border-[#cbd5e1] px-3 py-2 text-xs text-[#0f172a]"
                      />
                    </div>
                    <div className="sm:col-span-2">
                      <label className="text-xs font-medium text-[#475569] block mb-1">Webhook URL</label>
                      <input
                        type="text"
                        value={form.webhookUrl}
                        onChange={(e) => setForm({ ...form, webhookUrl: e.target.value })}
                        placeholder="https://example.com/api/paygo/webhook"
                        className="w-full rounded-lg border border-[#cbd5e1] px-3 py-2 text-xs font-mono text-[#0f172a]"
                      />
                    </div>
                    <div className="sm:col-span-2">
                      <label className="text-xs font-medium text-[#475569] block mb-1">Return URL (to‘lovdan keyin qaytish)</label>
                      <input
                        type="text"
                        value={form.returnUrl}
                        onChange={(e) => setForm({ ...form, returnUrl: e.target.value })}
                        placeholder="https://example.com"
                        className="w-full rounded-lg border border-[#cbd5e1] px-3 py-2 text-xs font-mono text-[#0f172a]"
                      />
                    </div>
                    <div>
                      <label className="text-xs font-medium text-[#475569] block mb-1">Telegram kanal ID</label>
                      <input
                        type="text"
                        value={form.telegramChannelId}
                        onChange={(e) => setForm({ ...form, telegramChannelId: e.target.value })}
                        className="w-full rounded-lg border border-[#cbd5e1] px-3 py-2 text-xs font-mono text-[#0f172a]"
                      />
                    </div>
                    <div>
                      <label className="text-xs font-medium text-[#475569] block mb-1">Tarif</label>
                      <select
                        value={form.tier}
                        onChange={(e) => setForm({ ...form, tier: e.target.value })}
                        className="w-full rounded-lg border border-[#cbd5e1] px-3 py-2 text-xs text-[#0f172a] bg-white"
                      >
                        <option value="free">Oddiy (Bepul)</option>
                        <option value="premium">Premium VIP</option>
                      </select>
                    </div>
                    <div className="sm:col-span-2">
                      <label className="text-xs font-medium text-[#475569] block mb-1">Logo URL</label>
                      <input
                        type="text"
                        value={form.logoUrl}
                        onChange={(e) => setForm({ ...form, logoUrl: e.target.value })}
                        className="w-full rounded-lg border border-[#cbd5e1] px-3 py-2 text-xs font-mono text-[#0f172a]"
                      />
                    </div>
                    <div className="sm:col-span-2">
                      <label className="text-xs font-medium text-[#475569] block mb-1">Tavsif</label>
                      <input
                        type="text"
                        value={form.description}
                        onChange={(e) => setForm({ ...form, description: e.target.value })}
                        className="w-full rounded-lg border border-[#cbd5e1] px-3 py-2 text-xs text-[#0f172a]"
                      />
                    </div>
                    <div className="sm:col-span-2">
                      <label className="inline-flex items-center gap-2 text-xs font-medium text-[#0f172a]">
                        <input
                          type="checkbox"
                          checked={Boolean(form.approved)}
                          onChange={(e) => setForm({ ...form, approved: e.target.checked })}
                        />
                        <span>Do‘kon tasdiqlangan (faol)</span>
                      </label>
                    </div>
                  </div>
                  <div className="flex justify-end gap-2 pt-3 border-t border-[#e2e8f0]">
                    <button
                      type="button"
                      onClick={() => setActiveSection('overview')}
                      className="rounded-lg border border-[#cbd5e1] bg-white px-4 py-2 text-xs font-semibold text-[#475569]"
                    >
                      Bekor qilish
                    </button>
                    <button
                      type="submit"
                      disabled={busy === 'update_shop_settings'}
                      className="inline-flex items-center gap-1.5 rounded-lg bg-[#1769e0] px-5 py-2 text-xs font-semibold text-white hover:bg-[#1254b7] disabled:opacity-60"
                    >
                      <Check size={13} />
                      <span>{busy === 'update_shop_settings' ? 'Saqlanmoqda...' : 'Saqlash'}</span>
                    </button>
                  </div>
                </form>
              )}
            </>
          ) : null}
        </div>
      </div>

      {selectedPaymentId && (
        <AdminPaymentDetailDrawer
          paymentId={selectedPaymentId}
          token={token}
          showToast={showToast}
          onClose={() => setSelectedPaymentId(null)}
          onChanged={() => {
            loadShop()
            onChanged?.()
          }}
          onOpenShop={() => setSelectedPaymentId(null)}
          onOpenUser={(uid) => {
            setSelectedPaymentId(null)
            onOpenUser(uid)
          }}
        />
      )}
    </div>
  )
}

export interface AdminUserInspectorModalProps {
  userId: string
  token: string
  showToast: (text: string, type?: 'success' | 'error') => void
  onClose: () => void
  onChanged?: () => void
  onOpenShop: (shopId: string) => void
  onViewAllUserPayments: (userId: string) => void
}

export function AdminUserInspectorModal({
  userId,
  token,
  showToast,
  onClose,
  onChanged,
  onOpenShop,
  onViewAllUserPayments,
}: AdminUserInspectorModalProps) {
  const [data, setData] = useState<any>(null)
  const [loading, setLoading] = useState(true)
  const [dmText, setDmText] = useState('')
  const [busy, setBusy] = useState<string | null>(null)
  const [selectedPaymentId, setSelectedPaymentId] = useState<string | null>(null)

  const loadUser = useCallback(async () => {
    setLoading(true)
    try {
      const res = await fetch(
        `/api/admin/support?view=user_detail&userId=${encodeURIComponent(userId)}`,
        { headers: buildAuthHeaders(token) }
      )
      const json = await res.json()
      if (res.ok && json.ok) {
        setData(json)
      } else {
        showToast(json.error || 'Foydalanuvchi ma’lumotlari yuklanmadi', 'error')
      }
    } catch {
      showToast('Server bilan aloqa uzildi', 'error')
    } finally {
      setLoading(false)
    }
  }, [userId, token, showToast])

  useEffect(() => {
    loadUser()
  }, [loadUser])

  const sendDm = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!dmText.trim()) return
    setBusy('dm')
    try {
      const res = await fetch('/api/admin/support', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...buildAuthHeaders(token),
        },
        body: JSON.stringify({
          action: 'send_user_message',
          telegramId: userId,
          text: dmText.trim(),
        }),
      })
      const json = await res.json()
      if (res.ok && json.ok) {
        showToast(json.message || 'Xabar yuborildi')
        setDmText('')
      } else {
        showToast(json.error || 'Xabar yuborilmadi', 'error')
      }
    } catch {
      showToast('Server bilan aloqa uzildi', 'error')
    } finally {
      setBusy(null)
    }
  }

  const syncUserbot = async () => {
    setBusy('sync')
    try {
      const res = await fetch('/api/admin/support', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...buildAuthHeaders(token),
        },
        body: JSON.stringify({ action: 'sync_userbot', userId }),
      })
      const json = await res.json()
      if (res.ok && json.ok) {
        showToast(json.message || 'Sinxronlandi')
        await loadUser()
        onChanged?.()
      } else {
        showToast(json.error || 'Sinxronlashda xato', 'error')
      }
    } catch {
      showToast('Server bilan aloqa uzildi', 'error')
    } finally {
      setBusy(null)
    }
  }

  const user = data?.user
  const isPrem =
    user?.tier === 'premium' &&
    user?.premiumEndsAt &&
    new Date(user.premiumEndsAt).getTime() > Date.now()
  const primaryUb = data?.userbots?.[0]
  const ubMeta = userbotStatusMeta(primaryUb?.status)

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
      <div onClick={onClose} className="fixed inset-0 bg-[#0f172a]/55 backdrop-blur-xs" />
      <div className="relative z-10 w-full max-w-4xl max-h-[90vh] bg-white rounded-xl border border-[#e2e8f0] flex flex-col overflow-hidden">
        <div className="px-6 py-4 border-b border-[#e2e8f0] flex items-center justify-between gap-4">
          <div className="min-w-0">
            <h3 className="text-base font-bold text-[#0f172a] flex items-center gap-2">
              <User size={16} className="text-[#475569]" />
              <span className="font-mono">{userId}</span>
            </h3>
            <p className="text-xs text-[#64748b] mt-0.5">
              <span>{isPrem ? `Premium (${formatDate(user?.premiumEndsAt)} gacha)` : 'Oddiy (Bepul)'}</span>
              {data?.role && data.role !== 'user' && (
                <>
                  <span aria-hidden="true"> · </span>
                  <span className="font-semibold text-[#1769e0]">{data.role}</span>
                </>
              )}
              <span aria-hidden="true"> · </span>
              <span>Referallar: {user?.referralCount || 0}</span>
            </p>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            {/^\d+$/.test(userId) && (
              <a
                href={`tg://user?id=${userId}`}
                target="_blank"
                rel="noreferrer"
                className="inline-flex items-center gap-1 rounded-lg border border-[#cbd5e1] bg-white px-3 py-1.5 text-xs font-semibold text-[#0f172a] hover:bg-[#f8fafc]"
              >
                <ExternalLink size={12} />
                <span>Telegram</span>
              </a>
            )}
            <button
              type="button"
              onClick={onClose}
              className="rounded-lg border border-[#cbd5e1] p-2 text-[#475569] hover:bg-[#f8fafc]"
            >
              <X size={14} />
            </button>
          </div>
        </div>

        <div className="p-6 overflow-y-auto flex-1 space-y-6">
          {loading && !data ? (
            <div className="py-16 text-center text-xs text-[#64748b]">
              <Loader2 size={22} className="mx-auto animate-spin text-[#1769e0] mb-2" />
              Yuklanmoqda...
            </div>
          ) : data ? (
            <>
              {/* Stats Strip */}
              <div className="grid grid-cols-2 sm:grid-cols-4 border border-[#e2e8f0] rounded-xl divide-y sm:divide-y-0 sm:divide-x divide-[#e2e8f0]">
                <div className="p-4">
                  <p className="text-xs text-[#64748b]">Do‘konlar</p>
                  <p className="mt-1 text-lg font-bold font-mono tabular-nums text-[#0f172a]">
                    {data.stats.shopsCount}
                  </p>
                </div>
                <div className="p-4">
                  <p className="text-xs text-[#64748b]">To‘langan hajm</p>
                  <p className="mt-1 text-lg font-bold font-mono tabular-nums text-[#15803d]">
                    {formatMoney(data.stats.totalVolume)}
                  </p>
                </div>
                <div className="p-4">
                  <p className="text-xs text-[#64748b]">To‘langan / Jami</p>
                  <p className="mt-1 text-lg font-bold font-mono tabular-nums text-[#0f172a]">
                    {data.stats.paidPayments} / {data.stats.totalPayments}
                  </p>
                </div>
                <div className="p-4">
                  <p className="text-xs text-[#64748b]">Userbot</p>
                  <p className={`mt-1 text-sm font-bold ${ubMeta.textClass}`}>
                    {ubMeta.label}
                  </p>
                  {primaryUb?.error && (
                    <p className="text-[11px] font-mono text-[#b91c1c] truncate" title={primaryUb.error}>
                      {primaryUb.error}
                    </p>
                  )}
                </div>
              </div>

              {/* Support DM Form */}
              <div className="border-t border-[#e2e8f0] pt-5 space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h4 className="text-xs font-semibold text-[#0f172a]">Mijozga bot orqali xabar yuborish</h4>
                  <button
                    type="button"
                    disabled={busy !== null}
                    onClick={syncUserbot}
                    className="inline-flex items-center gap-1 rounded-md border border-[#cbd5e1] bg-white px-2.5 py-1 text-[11px] font-semibold text-[#0f172a] hover:bg-[#f8fafc]"
                  >
                    <RefreshCw size={11} className={busy === 'sync' ? 'animate-spin' : ''} />
                    <span>Userbotni sinxronlash</span>
                  </button>
                </div>
                <form onSubmit={sendDm} className="flex gap-2">
                  <input
                    type="text"
                    value={dmText}
                    onChange={(e) => setDmText(e.target.value)}
                    placeholder="Masalan: Assalomu alaykum! Userbot ulanishingiz uzilib qolibdi, qayta ulab qo‘yishingiz mumkin."
                    className="flex-1 rounded-lg border border-[#cbd5e1] px-3 py-2 text-xs text-[#0f172a] focus:border-[#1769e0] focus:outline-none"
                  />
                  <button
                    type="submit"
                    disabled={busy === 'dm' || !dmText.trim()}
                    className="inline-flex items-center gap-1.5 rounded-lg bg-[#0f172a] px-4 py-2 text-xs font-semibold text-white hover:bg-[#1e293b] disabled:opacity-50 whitespace-nowrap shrink-0"
                  >
                    <Send size={13} />
                    <span>Yuborish</span>
                  </button>
                </form>
              </div>

              {/* User Shops */}
              <div className="border-t border-[#e2e8f0] pt-5 space-y-2">
                <h4 className="text-xs font-semibold text-[#0f172a] flex items-center gap-1.5">
                  <Store size={14} className="text-[#475569]" />
                  <span>Do‘konlari ({data.shops?.length || 0})</span>
                </h4>
                {!data.shops?.length ? (
                  <p className="text-xs text-[#64748b]">Do‘kon yaratmagan.</p>
                ) : (
                  <div className="border border-[#e2e8f0] rounded-lg divide-y divide-[#f1f5f9]">
                    {data.shops.map((s: any) => (
                      <div key={s.id} className="p-3 flex flex-wrap items-center justify-between gap-3 text-xs">
                        <div className="min-w-0">
                          <button
                            type="button"
                            onClick={() => onOpenShop(s.id)}
                            className="font-semibold text-[#0f172a] hover:text-[#1769e0] hover:underline"
                          >
                            {s.name}
                          </button>
                          <p className="text-[11px] text-[#64748b]">
                            <span className={s.approved ? 'text-[#15803d]' : 'text-[#b45309]'}>
                              {s.approved ? 'Tasdiqlangan' : 'Kutilmoqda'}
                            </span>
                            {' · '}
                            {s.cardsCount} ta karta
                            {' · '}
                            {s.paidCount}/{s.paymentsCount} to‘lov
                            {' · '}
                            <span className="font-mono tabular-nums">{formatMoney(s.volume)} UZS</span>
                          </p>
                        </div>
                        <button
                          type="button"
                          onClick={() => onOpenShop(s.id)}
                          className="rounded-md border border-[#cbd5e1] bg-white px-3 py-1 text-[11px] font-semibold text-[#0f172a] hover:bg-[#f8fafc]"
                        >
                          Batafsil
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              {/* User Transactions */}
              <div className="border-t border-[#e2e8f0] pt-5 space-y-2">
                <div className="flex items-center justify-between">
                  <h4 className="text-xs font-semibold text-[#0f172a]">
                    So‘nggi tranzaksiyalari ({data.payments?.length || 0})
                  </h4>
                  <button
                    type="button"
                    onClick={() => onViewAllUserPayments(userId)}
                    className="text-xs font-semibold text-[#1769e0] hover:underline"
                  >
                    Barchasini ochish →
                  </button>
                </div>
                {!data.payments?.length ? (
                  <p className="text-xs text-[#64748b]">Tranzaksiyalar hali yo‘q.</p>
                ) : (
                  <div className="overflow-x-auto border border-[#e2e8f0] rounded-lg">
                    <table className="w-full text-left text-xs">
                      <thead className="bg-[#f8fafc] border-b border-[#e2e8f0] text-[#475569] font-semibold">
                        <tr>
                          <th className="p-3">ID / Buyurtma</th>
                          <th className="p-3">Do‘kon</th>
                          <th className="p-3 text-right">Summa</th>
                          <th className="p-3">Holat</th>
                          <th className="p-3">Webhook</th>
                          <th className="p-3">Sana</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-[#f1f5f9]">
                        {data.payments.slice(0, 20).map((p: any) => {
                          const st = statusMeta(p.effectiveStatus)
                          return (
                            <tr
                              key={p.id}
                              onClick={() => setSelectedPaymentId(p.id)}
                              className="hover:bg-[#f8fafc] cursor-pointer"
                            >
                              <td className="p-3">
                                <div className="font-mono font-semibold text-[#0f172a]">{p.id}</div>
                                <div className="font-mono text-[11px] text-[#64748b]">{p.orderId || '—'}</div>
                              </td>
                              <td className="p-3 text-[#334155]">{p.shopName}</td>
                              <td className="p-3 text-right font-mono tabular-nums font-semibold text-[#0f172a] whitespace-nowrap">
                                {formatMoney(p.amount)} UZS
                              </td>
                              <td className="p-3 whitespace-nowrap">
                                <span className={`font-semibold ${st.textClass}`}>{st.label}</span>
                                <span className="text-[#64748b]"> · {p.isTest ? 'Test' : 'Real'}</span>
                              </td>
                              <td className="p-3 whitespace-nowrap">
                                {p.lastWebhook ? (
                                  <span className={p.lastWebhook.status === 'success' ? 'text-[#15803d]' : 'text-[#b91c1c]'}>
                                    {p.lastWebhook.status === 'success' ? 'Yuborildi' : 'Xatolik'}
                                  </span>
                                ) : (
                                  <span className="text-[#94a3b8]">—</span>
                                )}
                              </td>
                              <td className="p-3 font-mono tabular-nums text-[11px] text-[#64748b] whitespace-nowrap">
                                {formatDate(p.createdAt)}
                              </td>
                            </tr>
                          )
                        })}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            </>
          ) : null}
        </div>
      </div>

      {selectedPaymentId && (
        <AdminPaymentDetailDrawer
          paymentId={selectedPaymentId}
          token={token}
          showToast={showToast}
          onClose={() => setSelectedPaymentId(null)}
          onChanged={() => {
            loadUser()
            onChanged?.()
          }}
          onOpenShop={(sid) => {
            setSelectedPaymentId(null)
            onOpenShop(sid)
          }}
          onOpenUser={() => setSelectedPaymentId(null)}
        />
      )}
    </div>
  )
}
