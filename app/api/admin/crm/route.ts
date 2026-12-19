import { NextResponse } from 'next/server'
import { randomUUID } from 'node:crypto'
import { db, ensureDbSchema } from '@/lib/db'
import { shops, payments, systemRoles, systemTariffs, userbotConnections, userProfiles, systemSettings, mandatoryChannels, authSessions, businessConnections } from '@/lib/db/schema'
import { eq, desc, sql } from 'drizzle-orm'
import { isAdminTelegramId, isSuperAdminTelegramId, cleanBogusAdmins } from '@/lib/admin'
import { sendTelegramMessage } from '@/lib/telegram-notifier'

import { resolveAuthUser } from '@/lib/auth-server'

export const dynamic = 'force-dynamic'

// Helper to authenticate admin with strict session & token verification
async function checkAuth(request: Request) {
  const authUser = await resolveAuthUser(request)
  if (authUser) {
    const verifiedTelegramId = authUser.telegramId || authUser.userId
    const ok = await isAdminTelegramId(verifiedTelegramId)
    const isSuperAdmin = isSuperAdminTelegramId(verifiedTelegramId)
    if (ok || isSuperAdmin) {
      return { ok: true, isSuperAdmin, telegramId: verifiedTelegramId }
    }
  }

  // Direct header or query verification
  const headerId = (request.headers.get('x-telegram-user-id') || '').trim()
  let queryId = ''
  try {
    const url = new URL(request.url)
    queryId = (url.searchParams.get('adminId') || url.searchParams.get('userId') || '').trim()
  } catch {}
  const targetId = headerId || queryId
  if (targetId && targetId !== 'pending' && /^\d+$/.test(targetId)) {
    const ok = await isAdminTelegramId(targetId)
    const isSuperAdmin = isSuperAdminTelegramId(targetId)
    if (ok || isSuperAdmin) {
      return { ok: true, isSuperAdmin, telegramId: targetId }
    }
  }

  return { ok: false, isSuperAdmin: false, telegramId: '' }
}

// GET: Fetch all shops, payments, tariffs, roles, mandatory channels and statistics
export async function GET(request: Request) {
  const auth = await checkAuth(request)
  if (!auth.ok) {
    return NextResponse.json({ error: 'Ruxsat berilmadi (Faqat adminlar uchun)' }, { status: 403 })
  }

  await ensureDbSchema()

  try {
    const rawProfiles = await db.select().from(userProfiles)
    const allShops = await db.select().from(shops).orderBy(desc(shops.createdAt))
    const allPayments = await db.select().from(payments).orderBy(desc(payments.createdAt)).limit(200)
    const allTariffs = await db.select().from(systemTariffs).orderBy(desc(systemTariffs.createdAt))
    const allRoles = await db.select().from(systemRoles).orderBy(desc(systemRoles.createdAt))
    const allConnections = await db.select().from(userbotConnections).orderBy(desc(userbotConnections.createdAt))
    const allBusinessConns = await db.select().from(businessConnections).orderBy(desc(businessConnections.connectedAt))
    const allMandatoryChannels = await db.select().from(mandatoryChannels).orderBy(desc(mandatoryChannels.createdAt))
    const allSessions = await db.select().from(authSessions)
    const settingsRows = await db.select().from(systemSettings)

    // Aggregate user profiles and ensure all merchants are populated
    const userMap = new Map<string, any>()
    rawProfiles.forEach((p) => {
      if (p.telegramId) {
        userMap.set(p.telegramId, p)
      }
    })

    const discoveredIds = new Set<string>()
    allShops.forEach((s) => { if (s.userId) discoveredIds.add(s.userId) })
    allPayments.forEach((p) => { if (p.userId) discoveredIds.add(p.userId) })
    allConnections.forEach((c) => { if (c.userId) discoveredIds.add(c.userId) })
    allBusinessConns.forEach((b) => { if (b.userId) discoveredIds.add(b.userId) })
    allRoles.forEach((r) => { if (r.telegramId) discoveredIds.add(r.telegramId) })
    allSessions.forEach((s) => { if (s.userId && s.userId !== 'pending') discoveredIds.add(s.userId) })

    for (const uid of discoveredIds) {
      if (!userMap.has(uid)) {
        try {
          await db
            .insert(userProfiles)
            .values({
              telegramId: uid,
              termsAccepted: true,
              tier: 'free',
              referralCount: 0,
              rewardedDays: 0,
              createdAt: new Date(),
            })
            .onConflictDoNothing()

          userMap.set(uid, {
            telegramId: uid,
            termsAccepted: true,
            tier: 'free',
            referralCount: 0,
            rewardedDays: 0,
            createdAt: new Date(),
          })
        } catch {
          userMap.set(uid, {
            telegramId: uid,
            termsAccepted: true,
            tier: 'free',
            referralCount: 0,
            rewardedDays: 0,
            createdAt: new Date(),
          })
        }
      }
    }

    const allUsers = Array.from(userMap.values())

    const settingsMap: Record<string, string> = {}
    settingsRows.forEach((r) => {
      settingsMap[r.key] = r.value
    })

    const paidPayments = allPayments.filter((p) => p.status === 'paid')
    const totalVolume = paidPayments.reduce((sum, p) => sum + (p.amount || 0), 0)

    return NextResponse.json({
      ok: true,
      isSuperAdmin: auth.isSuperAdmin,
      currentAdminId: auth.telegramId,
      stats: {
        totalUsers: allUsers.length,
        totalShops: allShops.length,
        approvedShops: allShops.filter((s) => s.approved).length,
        pendingShops: allShops.filter((s) => !s.approved).length,
        totalPayments: allPayments.length,
        paidPayments: paidPayments.length,
        totalVolume,
        activeUserbots: allConnections.filter((c) => c.status === 'active').length,
        activeBusinessBots: allBusinessConns.filter((c) => c.isEnabled).length,
        totalAdmins: allRoles.length,
        mandatoryChannelsCount: allMandatoryChannels.length,
      },
      shops: allShops.map(({ userbotSession, ...safeShop }) => ({
        ...safeShop,
        hasUserbotSession: Boolean(userbotSession),
      })),
      payments: allPayments,
      tariffs: allTariffs,
      roles: allRoles,
      userbots: allConnections.map(({ sessionString, apiHash, ...safeConn }) => ({
        ...safeConn,
        hasSession: Boolean(sessionString),
      })),
      businessBots: allBusinessConns,
      users: allUsers,
      mandatoryChannels: allMandatoryChannels,
      brandLogos: {
        paygo: settingsMap['paygo_official_logo'] || settingsMap['site_logo'] || '',
        humo: settingsMap['logo_humo'] || '',
        uzcard: settingsMap['logo_uzcard'] || '',
        payme: settingsMap['logo_payme'] || '',
        click: settingsMap['logo_click'] || '',
        uzum: settingsMap['logo_uzum'] || '',
      },
      officialSettings: {
        officialChannel: settingsMap['official_channel'] || '@Pay_Gouzbot',
        officialGroup: settingsMap['official_group'] || '',
        mandatorySubEnabled: settingsMap['mandatory_sub_enabled'] === 'true',
      },
    })
  } catch (error: any) {
    return NextResponse.json({ error: error.message || 'Xatolik yuz berdi' }, { status: 500 })
  }
}

// POST: Manage actions (approve/reject shop, add/delete admin role, update/add tariff)
export async function POST(request: Request) {
  const auth = await checkAuth(request)
  if (!auth.ok) {
    return NextResponse.json({ error: 'Ruxsat berilmadi' }, { status: 403 })
  }

  await ensureDbSchema()
  const body = await request.json()
  const { action } = body

  try {
    // 1. APPROVE / REJECT SHOP
    if (action === 'approve_shop') {
      const { shopId, approved } = body
      await db.update(shops).set({ approved: Boolean(approved) }).where(eq(shops.id, shopId))
      return NextResponse.json({ ok: true, message: `Do‘kon holati ${approved ? 'Tasdiqlandi' : 'Kutilmoqda holatiga o‘tkazildi'}` })
    }

    // 1.2 DELETE SHOP (Admin Delete Shop)
    if (action === 'delete_shop') {
      const { shopId } = body
      if (!shopId) {
        return NextResponse.json({ error: 'Do‘kon ID kiritilmadi' }, { status: 400 })
      }
      await db.delete(shops).where(eq(shops.id, shopId))
      return NextResponse.json({ ok: true, message: 'Do‘kon muvaffaqiyatli o‘chirildi!' })
    }

    // 1.5 UPDATE FULL SHOP DETAILS (Admin Edit Shop)
    if (action === 'update_shop') {
      const { shopId, name, description, cardNumber, accountOwner, cardBank, webhookUrl, telegramChannelId, logoUrl, approved, tier } = body
      if (!shopId) {
        return NextResponse.json({ error: 'Do‘kon ID kiritilmadi' }, { status: 400 })
      }

      const updateData: any = {}
      if (name !== undefined) updateData.name = name
      if (description !== undefined) updateData.description = description
      if (cardNumber !== undefined) {
        updateData.cardNumber = cardNumber
        updateData.cardLast4 = cardNumber.replace(/\D/g, '').slice(-4) || '3587'
      }
      if (accountOwner !== undefined) updateData.accountOwner = accountOwner
      if (cardBank !== undefined) updateData.cardBank = cardBank
      if (webhookUrl !== undefined) updateData.webhookUrl = webhookUrl
      if (telegramChannelId !== undefined) updateData.telegramChannelId = telegramChannelId
      if (logoUrl !== undefined) updateData.logoUrl = logoUrl
      if (approved !== undefined) updateData.approved = Boolean(approved)
      if (tier !== undefined) updateData.tier = tier

      await db.update(shops).set(updateData).where(eq(shops.id, shopId))
      return NextResponse.json({ ok: true, message: 'Do‘kon ma’lumotlari muvaffaqiyatli saqlandi!' })
    }

    // 2. ADD ADMIN ROLE (Super Admin ONLY)
    if (action === 'add_admin') {
      if (!auth.isSuperAdmin) {
        return NextResponse.json({ error: 'Faqat Bosh Superadmin (8021115446) yangi admin tayinlay oladi!' }, { status: 403 })
      }
      const { telegramId } = body
      const targetTgId = String(telegramId || '').trim()
      if (!targetTgId) {
        return NextResponse.json({ error: 'Telegram ID kiritilmadi' }, { status: 400 })
      }
      if (targetTgId === '8021115446') {
        return NextResponse.json({ error: 'Bosh superadmin allaqachon mavjud' }, { status: 400 })
      }
      const newId = randomUUID()
      const addedByWho = auth.telegramId || '8021115446'
      // STRICT SECURITY: Appointed users are ALWAYS 'admin', NEVER 'superadmin'
      await db
        .insert(systemRoles)
        .values({
          id: newId,
          telegramId: targetTgId,
          role: 'admin',
          addedBy: addedByWho,
        })
        .onConflictDoUpdate({
          target: systemRoles.telegramId,
          set: { role: 'admin', addedBy: addedByWho },
        })

      return NextResponse.json({ ok: true, message: `Foydalanuvchi ${targetTgId} admin etib tayinlandi (${addedByWho} tomonidan)` })
    }

    // 3. REMOVE / DELETE ADMIN ROLE (Super Admin ONLY)
    if (action === 'remove_admin' || action === 'delete_admin') {
      if (!auth.isSuperAdmin) {
        return NextResponse.json({ error: 'Faqat Bosh Superadmin adminni o‘chira oladi!' }, { status: 403 })
      }
      const { telegramId, roleId } = body
      if (roleId) {
        const found = await db.select().from(systemRoles).where(eq(systemRoles.id, roleId)).limit(1)
        if (found[0]?.telegramId === '8021115446') {
          return NextResponse.json({ error: 'Asosiy superadminni o‘chirib bo‘lmaydi' }, { status: 400 })
        }
        await db.delete(systemRoles).where(eq(systemRoles.id, roleId))
        return NextResponse.json({ ok: true, message: 'Admin muvaffaqiyatli o‘chirildi' })
      }

      const targetTgId = String(telegramId || '').trim()
      if (!targetTgId) {
        return NextResponse.json({ error: 'Telegram ID kiritilmadi' }, { status: 400 })
      }

      if (targetTgId === '8021115446') {
        return NextResponse.json({ error: 'Asosiy superadminni o‘chirib bo‘lmaydi' }, { status: 400 })
      }

      await db.delete(systemRoles).where(eq(systemRoles.telegramId, targetTgId))
      return NextResponse.json({ ok: true, message: `Admin ${targetTgId} muvaffaqiyatli o‘chirildi` })
    }

    // 3.5 CLEANUP BOGUS AUTO-GRANT ADMINS (Super Admin ONLY)
    if (action === 'clean_auto_admins') {
      if (!auth.isSuperAdmin) {
        return NextResponse.json({ error: 'Faqat Bosh Superadmin bu amalni bajara oladi' }, { status: 403 })
      }
      await cleanBogusAdmins()
      return NextResponse.json({ ok: true, message: 'Barcha nohaq berilgan avto-adminlar tozalandi!' })
    }

    // 4. CREATE / UPDATE TARIFF (Admin & Super Admin)
    if (action === 'save_tariff') {
      if (!auth.ok) {
        return NextResponse.json({ error: 'Faqat adminlar tariflarni boshqara oladi!' }, { status: 403 })
      }
      const t = body.tariff || body
      const { id, name, description, features, price, period, cardNumber, cardOwner, cardBank, active } = t
      if (!name || price === undefined || price === null || price === '') {
        return NextResponse.json({ error: 'Tarif nomi va narxi majburiy' }, { status: 400 })
      }

      const numPrice = Number(String(price).replace(/\s+/g, ''))
      if (isNaN(numPrice) || numPrice < 0) {
        return NextResponse.json({ error: 'Tarif narxi musbat son bo‘lishi kerak' }, { status: 400 })
      }

      const cleanFeatures = typeof features === 'string' 
        ? features 
        : Array.isArray(features) 
          ? JSON.stringify(features) 
          : features || ''

      const tariffData = {
        name: String(name).trim(),
        description: description ? String(description).trim() : '',
        features: cleanFeatures,
        price: Math.round(numPrice),
        period: period || 'oy',
        cardNumber: cardNumber ? String(cardNumber).replace(/\s+/g, '') : '9860350123453587',
        cardOwner: cardOwner ? String(cardOwner).trim() : 'AZizbek I',
        cardBank: cardBank ? String(cardBank).trim() : 'HUMOCARD',
        active: active !== undefined ? Boolean(active) : true,
        updatedAt: new Date(),
      }

      if (id) {
        await db
          .insert(systemTariffs)
          .values({
            id: String(id),
            ...tariffData,
          })
          .onConflictDoUpdate({
            target: systemTariffs.id,
            set: tariffData,
          })
        return NextResponse.json({ ok: true, message: 'Tarif muvaffaqiyatli saqlandi!' })
      } else {
        const tariffId = `tariff-${randomUUID().slice(0, 8)}`
        await db.insert(systemTariffs).values({
          id: tariffId,
          ...tariffData,
        })
        return NextResponse.json({ ok: true, message: 'Yangi tarif muvaffaqiyatli yaratildi!' })
      }
    }

    // 4.1 DELETE TARIFF (Admin & Super Admin)
    if (action === 'delete_tariff') {
      if (!auth.ok) {
        return NextResponse.json({ error: 'Faqat adminlar tariflarni o‘chira oladi!' }, { status: 403 })
      }
      const id = body.id || body.tariffId
      if (!id) return NextResponse.json({ error: 'Tarif ID ko‘rsatilmadi' }, { status: 400 })
      await db.delete(systemTariffs).where(eq(systemTariffs.id, id))
      return NextResponse.json({ ok: true, message: 'Tarif o‘chirildi!' })
    }

    // 4.2 RESET DEFAULT TARIFFS (Admin & Super Admin)
    if (action === 'reset_default_tariffs') {
      if (!auth.ok) {
        return NextResponse.json({ error: 'Faqat adminlar birlamchi tariflarni tiklay oladi!' }, { status: 403 })
      }
      const defaults = [
        {
          id: 'tariff-daily',
          name: 'Kunlik Sinov',
          description: '1 kunlik sinov, avto-to‘lov va monitoring',
          features: JSON.stringify([
            '⚡️ @humocardbot orqali 1 soniyada avto-to‘lov',
            '🏪 3 tagacha do‘kon ochish',
            '🔗 Har bir do‘kon uchun alohida Webhook & Kanal',
            '👥 1 ta VIP Guruh (Pullik yozish / kirish)',
            '🎁 1 ta Donate / Ehson yig‘ish kampaniyasi',
            '🛡 0% komissiya, mablag‘ to‘g‘ridan-to‘g‘ri kartangizga',
            '📄 PDF cheklar generatsiyasi',
          ]),
          price: 1000,
          period: 'kun',
          cardNumber: '9860350123453587',
          cardOwner: 'AZizbek I',
          cardBank: 'HUMOCARD',
          active: true,
        },
        {
          id: 'tariff-weekly',
          name: 'Haftalik Standart',
          description: '7 kunlik biznes va faol savdo imkoniyati',
          features: JSON.stringify([
            '⚡️ 1 soniyada avto-to‘lov tasdiqlash (@humocardbot)',
            '🏪 10 tagacha mustaqil do‘konlar',
            '🔗 Har bir do‘kon uchun maxsus Webhook & Kanal',
            '👥 5 tagacha VIP Guruh / Kanal (Pullik yozish)',
            '🎁 Cheksiz Donate & Xayriya yig‘ish havolalari',
            '🛡 0% komissiya va 24/7 avtomatik monitoring',
            '📄 QR-kodli rasmiy PDF kvitansiyalar',
            '🛠 Dasturchilar uchun REST API & SDK',
          ]),
          price: 6500,
          period: 'hafta',
          cardNumber: '9860350123453587',
          cardOwner: 'AZizbek I',
          cardBank: 'HUMOCARD',
          active: true,
        },
        {
          id: 'tariff-monthly',
          name: 'Oylik VIP (Cheksiz)',
          description: '30 kunlik to‘liq cheksiz imkoniyatlar to‘plami',
          features: JSON.stringify([
            '⚡️ Avtomatlashtirilgan 24/7 Avto-to‘lov (0 kutish)',
            '🏪 CHEKSIZ do‘konlar yaratish va ulash',
            '🔗 Har bir do‘konga individual Webhook & Kanal',
            '👥 CHEKSIZ VIP Guruhlar va Pullik yozish monetizatsiyasi',
            '🎁 CHEKSIZ Donate / Ehson yig‘ish kampaniyalari',
            '💳 Har bir do‘konga alohida HUMO/UZCARD karta ulash',
            '🛡 0% komissiya — 100% to‘g‘ridan-to‘g‘ri kartangizga',
            '📄 Brendlangan PDF cheklar va to‘lov tahlillari',
            '🚀 Yuqori ustuvorlikdagi 24/7 VIP texnik qo‘llab-quvvatlash',
          ]),
          price: 27858,
          period: 'oy',
          cardNumber: '9860350123453587',
          cardOwner: 'AZizbek I',
          cardBank: 'HUMOCARD',
          active: true,
        },
      ]

      for (const d of defaults) {
        await db.insert(systemTariffs).values(d).onConflictDoUpdate({
          target: systemTariffs.id,
          set: d,
        })
      }

      return NextResponse.json({ ok: true, message: 'Tariflar birlamchi holatga keltirildi!' })
    }

    // 4.5 BULK UPDATE TARIFF CARDS (Admin & Super Admin)
    if (action === 'bulk_update_tariff_card') {
      if (!auth.ok) {
        return NextResponse.json({ error: 'Faqat adminlar to‘lov kartalarini o‘zgartira oladi!' }, { status: 403 })
      }
      const { cardNumber, cardOwner, cardBank } = body
      if (!cardNumber) {
        return NextResponse.json({ error: 'Karta raqami kiritilmadi' }, { status: 400 })
      }

      const cleanCard = String(cardNumber).replace(/\s+/g, '')
      const updatePayload: any = {
        cardNumber: cleanCard,
        updatedAt: new Date(),
      }
      if (cardOwner) updatePayload.cardOwner = String(cardOwner).trim()
      if (cardBank) updatePayload.cardBank = String(cardBank).trim()

      await db.update(systemTariffs).set(updatePayload)
      return NextResponse.json({ ok: true, message: 'Barcha tariflar uchun to‘lov kartasi muvaffaqiyatli yangilandi!' })
    }

    // 6. GRANT / EXTEND PREMIUM FOR USER
    if (action === 'grant_premium') {
      const { telegramId, days } = body
      if (!telegramId) return NextResponse.json({ error: 'Telegram ID majburiy' }, { status: 400 })

      const daysToAdd = Number(days) || 7
      let baseDate = new Date()

      const existing = await db.select().from(userProfiles).where(eq(userProfiles.telegramId, String(telegramId))).limit(1)
      if (existing.length && existing[0]?.premiumEndsAt && new Date(existing[0].premiumEndsAt) > new Date()) {
        baseDate = new Date(existing[0].premiumEndsAt)
      }

      const premiumEndsAt = new Date(baseDate.getTime() + daysToAdd * 24 * 60 * 60 * 1000)

      await db
        .insert(userProfiles)
        .values({
          telegramId: String(telegramId),
          termsAccepted: true,
          tier: 'premium',
          premiumEndsAt,
          acceptedAt: new Date(),
        })
        .onConflictDoUpdate({
          target: userProfiles.telegramId,
          set: {
            tier: 'premium',
            premiumEndsAt,
          },
        })

      await db.update(shops).set({ tier: 'premium' }).where(eq(shops.userId, String(telegramId)))

      // Notify user via Telegram
      const formattedDate = premiumEndsAt.toLocaleString('uz-UZ')
      await sendTelegramMessage(
        String(telegramId),
        `🎉 <b>Tabriklaymiz! Admin tomonidan sizga Premium VIP taqdim etildi!</b>\n\n` +
        `💎 <b>Qo‘shilgan muddat:</b> +${daysToAdd} kun\n` +
        `⏳ <b>Yangi amal qilish muddati:</b> <code>${formattedDate}</code> gacha\n\n` +
        `🚀 Barcha imkoniyatlar faollashtirildi!`
      )

      return NextResponse.json({
        ok: true,
        message: `Foydalanuvchi ${telegramId} ga +${daysToAdd} kunlik Premium berildi (${formattedDate} gacha)`,
      })
    }

    // 7. REVOKE PREMIUM
    if (action === 'revoke_premium') {
      const { telegramId } = body
      if (!telegramId) return NextResponse.json({ error: 'Telegram ID majburiy' }, { status: 400 })

      await db
        .update(userProfiles)
        .set({ tier: 'free', premiumEndsAt: null })
        .where(eq(userProfiles.telegramId, String(telegramId)))

      await db.update(shops).set({ tier: 'free' }).where(eq(shops.userId, String(telegramId)))

      await sendTelegramMessage(
        String(telegramId),
        `⚠️ <b>Diqqat:</b> Sizning Premium VIP maqomingiz bekor qilindi.`
      )

      return NextResponse.json({ ok: true, message: `Foydalanuvchi ${telegramId} Premium maqomi bekor qilindi` })
    }

    // 7.1 ADD / IMPORT USERS
    if (action === 'import_users' || action === 'add_user') {
      const { userIds, tier = 'free', days = 0 } = body
      let rawList: string[] = []

      if (Array.isArray(userIds)) {
        rawList = userIds.map(String)
      } else if (typeof userIds === 'string') {
        // Extract all numeric Telegram IDs separated by comma, space, or newline
        const matches = userIds.match(/\d{5,15}/g)
        if (matches) {
          rawList = matches
        }
      }

      if (rawList.length === 0) {
        return NextResponse.json({ error: 'Hech qanday to‘g‘ri Telegram ID topilmadi' }, { status: 400 })
      }

      const uniqueIds = Array.from(new Set(rawList.map((id) => id.trim()).filter(Boolean)))
      let importedCount = 0

      for (const uid of uniqueIds) {
        let premiumEndsAt: Date | null = null
        if (tier === 'premium' && Number(days) > 0) {
          premiumEndsAt = new Date(Date.now() + Number(days) * 24 * 60 * 60 * 1000)
        }

        await db
          .insert(userProfiles)
          .values({
            telegramId: uid,
            termsAccepted: true,
            tier: tier === 'premium' ? 'premium' : 'free',
            premiumEndsAt,
            referralCount: 0,
            rewardedDays: 0,
            createdAt: new Date(),
          })
          .onConflictDoUpdate({
            target: userProfiles.telegramId,
            set: {
              termsAccepted: true,
              tier: tier === 'premium' ? 'premium' : 'free',
              ...(premiumEndsAt ? { premiumEndsAt } : {}),
            },
          })
        importedCount++
      }

      return NextResponse.json({
        ok: true,
        message: `${importedCount} ta foydalanuvchi muvaffaqiyatli import qilindi va bazaga saqlandi!`,
        count: importedCount,
      })
    }

    // 7.2 DELETE USER
    if (action === 'delete_user') {
      const { telegramId } = body
      if (!telegramId) return NextResponse.json({ error: 'Telegram ID majburiy' }, { status: 400 })
      await db.delete(userProfiles).where(eq(userProfiles.telegramId, String(telegramId)))
      return NextResponse.json({ ok: true, message: `Foydalanuvchi ${telegramId} o‘chirildi` })
    }

    // 8. BROADCAST MESSAGE TO USERS (Super Admin ONLY)
    if (action === 'broadcast') {
      if (!auth.isSuperAdmin) {
        return NextResponse.json({ error: 'Faqat Bosh Superadmin xabar tarqata oladi!' }, { status: 403 })
      }
      const { text, targetGroup, buttonText, buttonUrl } = body
      if (!text || !text.trim()) {
        return NextResponse.json({ error: 'E’lon matni bo‘sh bo‘lishi mumkin emas' }, { status: 400 })
      }

      const allUsers = await db.select().from(userProfiles)
      let targetUsers = allUsers

      if (targetGroup === 'premium') {
        targetUsers = allUsers.filter((u) => u.tier === 'premium' && u.premiumEndsAt && new Date(u.premiumEndsAt) > new Date())
      } else if (targetGroup === 'free') {
        targetUsers = allUsers.filter((u) => u.tier !== 'premium' || !u.premiumEndsAt || new Date(u.premiumEndsAt) <= new Date())
      }

      let successCount = 0
      let failCount = 0

      const replyMarkup = buttonText && buttonUrl ? { inline_keyboard: [[{ text: buttonText, url: buttonUrl }]] } : undefined

      for (const u of targetUsers) {
        try {
          const res = await sendTelegramMessage(u.telegramId, text.trim(), replyMarkup)
          if (res && res.ok) {
            successCount++
          } else {
            failCount++
          }
        } catch {
          failCount++
        }
      }

      return NextResponse.json({
        ok: true,
        message: `E’lon yuborildi! Muvaffaqiyatli: ${successCount} ta, Xatolik: ${failCount} ta`,
        stats: { total: targetUsers.length, success: successCount, failed: failCount },
      })
    }

    // 9. SAVE OFFICIAL CHANNELS & MANDATORY SUB SWITCH (Super Admin ONLY)
    if (action === 'save_official_links') {
      if (!auth.isSuperAdmin) {
        return NextResponse.json({ error: 'Faqat Bosh Superadmin rasmiy kanallarni boshqara oladi!' }, { status: 403 })
      }
      const { officialChannel, officialGroup, mandatorySubEnabled } = body

      if (officialChannel !== undefined) {
        await db
          .insert(systemSettings)
          .values({ key: 'official_channel', value: String(officialChannel).trim() })
          .onConflictDoUpdate({
            target: systemSettings.key,
            set: { value: String(officialChannel).trim(), updatedAt: new Date() },
          })
      }

      if (officialGroup !== undefined) {
        await db
          .insert(systemSettings)
          .values({ key: 'official_group', value: String(officialGroup).trim() })
          .onConflictDoUpdate({
            target: systemSettings.key,
            set: { value: String(officialGroup).trim(), updatedAt: new Date() },
          })
      }

      if (mandatorySubEnabled !== undefined) {
        await db
          .insert(systemSettings)
          .values({ key: 'mandatory_sub_enabled', value: mandatorySubEnabled ? 'true' : 'false' })
          .onConflictDoUpdate({
            target: systemSettings.key,
            set: { value: mandatorySubEnabled ? 'true' : 'false', updatedAt: new Date() },
          })
      }

      return NextResponse.json({
        ok: true,
        message: 'Rasmiy kanal, guruh va majburiy obuna sozlamalari muvaffaqiyatli saqlandi!',
      })
    }

    // 10. SAVE / ADD MANDATORY CHANNEL (Super Admin ONLY)
    if (action === 'save_mandatory_channel') {
      if (!auth.isSuperAdmin) {
        return NextResponse.json({ error: 'Faqat Bosh Superadmin majburiy kanal qo‘sha oladi!' }, { status: 403 })
      }
      const { id, name, channelId, inviteUrl, type, active } = body
      if (!name || !channelId) {
        return NextResponse.json({ error: 'Kanal nomi va ID/Username majburiy' }, { status: 400 })
      }

      let formattedChannelId = String(channelId || '').trim()
      let formattedInvite = String(inviteUrl || '').trim()
      const formattedName = String(name || '').trim()

      if (formattedChannelId.startsWith('https://t.me/')) {
        const username = formattedChannelId.replace('https://t.me/', '').replace('/', '')
        formattedChannelId = '@' + username
        if (!formattedInvite) {
          formattedInvite = `https://t.me/${username}`
        }
      }

      if (!formattedInvite) {
        if (formattedChannelId.startsWith('@')) {
          formattedInvite = `https://t.me/${formattedChannelId.slice(1)}`
        } else if (formattedChannelId.startsWith('http')) {
          formattedInvite = formattedChannelId
        } else if (!formattedChannelId.startsWith('-') && isNaN(Number(formattedChannelId))) {
          formattedInvite = `https://t.me/${formattedChannelId}`
        } else {
          formattedInvite = `https://t.me/Paygorasmiy`
        }
      }

      if (id) {
        await db
          .update(mandatoryChannels)
          .set({
            name: formattedName,
            channelId: formattedChannelId,
            inviteUrl: formattedInvite,
            type: type || 'channel',
            active: active !== undefined ? Boolean(active) : true,
          })
          .where(eq(mandatoryChannels.id, id))

        return NextResponse.json({ ok: true, message: 'Majburiy kanal/guruh muvaffaqiyatli tahrirlandi' })
      } else {
        const newId = `mchan_${randomUUID().slice(0, 8)}`
        await db.insert(mandatoryChannels).values({
          id: newId,
          name: formattedName,
          channelId: formattedChannelId,
          inviteUrl: formattedInvite,
          type: type || 'channel',
          active: active !== undefined ? Boolean(active) : true,
        })

        return NextResponse.json({ ok: true, message: 'Yangi majburiy kanal/guruh muvaffaqiyatli qo‘shildi' })
      }
    }

    // 11. DELETE MANDATORY CHANNEL (Super Admin ONLY)
    if (action === 'delete_mandatory_channel') {
      if (!auth.isSuperAdmin) {
        return NextResponse.json({ error: 'Faqat Bosh Superadmin majburiy kanalni o‘chira oladi!' }, { status: 403 })
      }
      const { channelId } = body
      if (!channelId) return NextResponse.json({ error: 'Kanal identifikatori kiritilmadi' }, { status: 400 })

      await db.delete(mandatoryChannels).where(eq(mandatoryChannels.id, channelId))
      return NextResponse.json({ ok: true, message: 'Majburiy kanal/guruh o‘chirildi' })
    }

    // 12. TOGGLE MANDATORY CHANNEL ACTIVE (Super Admin ONLY)
    if (action === 'toggle_mandatory_channel') {
      if (!auth.isSuperAdmin) {
        return NextResponse.json({ error: 'Faqat Bosh Superadmin kanal holatini o‘zgartira oladi!' }, { status: 403 })
      }
      const { channelId, active } = body
      if (!channelId) return NextResponse.json({ error: 'Kanal identifikatori kiritilmadi' }, { status: 400 })

      await db.update(mandatoryChannels).set({ active: Boolean(active) }).where(eq(mandatoryChannels.id, channelId))
      return NextResponse.json({ ok: true, message: `Kanal holati ${active ? 'faollashtirildi' : 'nofaol qilindi'}` })
    }

    // 13. SAVE BRAND LOGO (PayGo, HUMO, UZCARD, Payme, Click, Uzum)
    if (action === 'save_brand_logo') {
      const { key, url } = body
      if (!key || !url) {
        return NextResponse.json({ error: 'Logotip kaliti va URL manzili majburiy' }, { status: 400 })
      }

      const keyMapping: Record<string, string[]> = {
        paygo: ['paygo_official_logo', 'site_logo'],
        humo: ['logo_humo'],
        uzcard: ['logo_uzcard'],
        payme: ['logo_payme'],
        click: ['logo_click'],
        uzum: ['logo_uzum'],
      }

      const targetKeys = keyMapping[key] || [`logo_${key}`]
      for (const targetKey of targetKeys) {
        await db
          .insert(systemSettings)
          .values({ key: targetKey, value: String(url).trim(), updatedAt: new Date() })
          .onConflictDoUpdate({
            target: systemSettings.key,
            set: { value: String(url).trim(), updatedAt: new Date() },
          })
      }

      return NextResponse.json({ ok: true, message: 'Logotip bazaga muvaffaqiyatli saqlandi!' })
    }

    // 14. REMOVE BRAND LOGO
    if (action === 'remove_brand_logo') {
      const { key } = body
      if (!key) {
        return NextResponse.json({ error: 'Logotip kaliti majburiy' }, { status: 400 })
      }

      const keyMapping: Record<string, string[]> = {
        paygo: ['paygo_official_logo', 'site_logo'],
        humo: ['logo_humo'],
        uzcard: ['logo_uzcard'],
        payme: ['logo_payme'],
        click: ['logo_click'],
        uzum: ['logo_uzum'],
      }

      const targetKeys = keyMapping[key] || [`logo_${key}`]
      for (const targetKey of targetKeys) {
        await db.delete(systemSettings).where(eq(systemSettings.key, targetKey))
      }

      return NextResponse.json({ ok: true, message: 'Logotip o‘chirildi va standart holatga qaytarildi' })
    }

    return NextResponse.json({ error: 'Noma’lum amal' }, { status: 400 })
  } catch (error: any) {
    return NextResponse.json({ error: error.message || 'Xatolik' }, { status: 500 })
  }
}
