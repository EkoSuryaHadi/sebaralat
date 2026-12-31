'use client';

import { useState, useEffect, useMemo, useCallback } from 'react';
import {
  supabase,
  isSupabaseConfigured,
  mapShopFromDb,
  mapShopToDb,
  mapItemFromDb,
  mapItemToDb,
  mapLogFromDb,
  mapBookingFromDb,
  mapInviteFromDb,
  mapMemberFromDb,
  ShopDbRow,
  RentalItemDbRow,
  ActivityLogDbRow,
  BookingDbRow,
  ShopInviteDbRow,
  ShopMemberDbRow,
} from '@/lib/supabase';
import {
  Shop,
  RentalItem,
  ActivityLog,
  Booking,
  BookingStatus,
  ShopInvite,
  ShopMember,
  Role,
  ItemStatus,
  DeliveryMode,
  PaymentStatus,
  RentalBundle,
} from '@/types';
import { DEFAULT_SHOPS, DEFAULT_ITEMS, DEFAULT_BOOKINGS } from '@/data/mockData';
import { triggerTelegramClientAlert } from '@/lib/telegram';
import {
  DEFAULT_DISCOUNT_TIERS,
  addDaysToIsoDate,
  computeShopAvailabilityMap,
  getTodayIsoDate,
  getDurationMultiplier,
  isDemoShopSlug,
  maskCustomerPhone,
  sanitizeItemForRole,
} from '@/lib/validators';

export function useShopData(params: {
  activeShopSlug: string;
  currentRole: Role;
  startDate: string;
  durationDays: number;
  triggerToast: (msg: string) => void;
}) {
  const { activeShopSlug, currentRole, startDate, durationDays, triggerToast } = params;

  const [cloudSynced, setCloudSynced] = useState(isSupabaseConfigured);
  const [cloudShopSlugs, setCloudShopSlugs] = useState<Set<string>>(new Set());
  const [shops, setShops] = useState<Shop[]>(DEFAULT_SHOPS);
  const [allItems, setAllItems] = useState<RentalItem[]>(DEFAULT_ITEMS);
  const [activityLogs, setActivityLogs] = useState<ActivityLog[]>([
    {
      id: 'log-1',
      shopSlug: 'borneo-rental',
      actorRole: 'Staf Gudang',
      action: 'Mengubah status Genset Silent Inverter 2200W menjadi 🔴 DISEWA',
      time: 'Hari ini, 08:15 WITA',
    },
    {
      id: 'log-2',
      shopSlug: 'borneo-rental',
      actorRole: 'Owner Toko',
      action: 'Memperbarui stok Tenda Eiger Kapasitas 4-5 Orang menjadi 4 unit',
      time: 'Kemarin, 19:40 WITA',
    },
  ]);
  const [bookings, setBookings] = useState<Booking[]>(DEFAULT_BOOKINGS);
  const [invites, setInvites] = useState<ShopInvite[]>([]);
  const [members, setMembers] = useState<ShopMember[]>([
    {
      shopSlug: 'borneo-rental',
      userId: 'demo-staff-1',
      email: 'gudang.borneo@sebaraja.com',
      role: 'staff',
      createdAt: '2026-11-01T08:00:00Z',
    },
  ]);
  const [cloudAvailabilityMap, setCloudAvailabilityMap] = useState<Record<string, number> | null>(null);

  // 1. Fetch daftar toko & item toko aktif
  useEffect(() => {
    if (!supabase) return;
    const client = supabase;

    const loadData = async () => {
      const [shopsRes, itemsRes] = await Promise.all([
        client
          .from('shops')
          .select(
            'slug, name, tagline, category_type, location, maps_url, hours, whatsapp, is_verified, plan, pro_expires_at, billing_cycle, terms, discount_tiers, qris_url, bundles, partner_shop, logo_url'
          )
          .limit(50),
        client
          .from('rental_items')
          .select(
            'id, shop_slug, sku, name, category, icon_type, price_per_day, status, stock, available_at, specs, image_bg, image_url'
          )
          .eq('shop_slug', activeShopSlug)
          .limit(200),
      ]);

      if (!shopsRes.error && shopsRes.data) {
        const fetchedShops = (shopsRes.data as ShopDbRow[]).map(mapShopFromDb);
        const fetchedSlugs = new Set(fetchedShops.map((s) => s.slug));
        setCloudShopSlugs(fetchedSlugs);
        const missingDefaults = DEFAULT_SHOPS.filter((ds) => !fetchedSlugs.has(ds.slug));
        setShops([...fetchedShops, ...missingDefaults]);
      }
      if (!itemsRes.error && itemsRes.data) {
        const fetchedItems = (itemsRes.data as RentalItemDbRow[]).map(mapItemFromDb);
        const isDemoShop = DEFAULT_SHOPS.some((ds) => ds.slug === activeShopSlug);
        const fallbackItems =
          isDemoShop && fetchedItems.length === 0
            ? DEFAULT_ITEMS.filter((i) => i.shopSlug === activeShopSlug)
            : [];
        setAllItems((prev) => [
          ...prev.filter((i) => i.shopSlug !== activeShopSlug),
          ...(fetchedItems.length > 0 ? fetchedItems : fallbackItems),
        ]);
      }
      setCloudSynced(!shopsRes.error && !itemsRes.error);
    };

    loadData();

    // Realtime terfilter khusus toko yang sedang dibuka (mencegah kebocoran lintas toko & hemat bandwidth)
    const channel = client
      .channel(`shop_${activeShopSlug}_changes`)
      .on(
        'postgres_changes',
        {
          event: '*',
          schema: 'public',
          table: 'rental_items',
          filter: `shop_slug=eq.${activeShopSlug}`,
        },
        (payload) => {
          if (payload.eventType === 'INSERT') {
            const newItem = mapItemFromDb(payload.new as RentalItemDbRow);
            setAllItems((prev) => [newItem, ...prev.filter((i) => i.id !== newItem.id)]);
          } else if (payload.eventType === 'UPDATE') {
            const updated = mapItemFromDb(payload.new as RentalItemDbRow);
            setAllItems((prev) => prev.map((i) => (i.id === updated.id ? updated : i)));
          } else if (payload.eventType === 'DELETE') {
            const deletedId = (payload.old as { id: string }).id;
            setAllItems((prev) => prev.filter((i) => i.id !== deletedId));
          }
        }
      )
      .on(
        'postgres_changes',
        {
          event: '*',
          schema: 'public',
          table: 'shops',
          filter: `slug=eq.${activeShopSlug}`,
        },
        (payload) => {
          if (payload.eventType === 'INSERT' || payload.eventType === 'UPDATE') {
            const shopData = mapShopFromDb(payload.new as ShopDbRow);
            setShops((prev) => {
              const exists = prev.some((s) => s.slug === shopData.slug);
              return exists
                ? prev.map((s) => (s.slug === shopData.slug ? shopData : s))
                : [shopData, ...prev];
            });
          }
        }
      )
      .on(
        'postgres_changes',
        {
          event: 'INSERT',
          schema: 'public',
          table: 'activity_logs',
          filter: `shop_slug=eq.${activeShopSlug}`,
        },
        (payload) => {
          const newLog = mapLogFromDb(payload.new as ActivityLogDbRow);
          setActivityLogs((prev) => [
            newLog,
            ...prev.filter((l) => l.id !== newLog.id).slice(0, 29),
          ]);
        }
      )
      .subscribe();

    return () => {
      client.removeChannel(channel);
    };
  }, [activeShopSlug]);

  // 2. Fetch data internal (log, booking, undangan, anggota tim, serta kolom internal renter_note) hanya bila user punya role pengelola
  const fetchWorkspaceData = useCallback(async () => {
    if (!supabase || currentRole === 'customer') return;
    const [logsRes, bookingsRes, invitesRes, membersRes, internalItemsRes, ownerShopRes] = await Promise.all([
      supabase
        .from('activity_logs')
        .select('id, shop_slug, actor_role, action, created_at')
        .eq('shop_slug', activeShopSlug)
        .order('created_at', { ascending: false })
        .limit(30),
      supabase
        .from('bookings')
        .select(
          'id, shop_slug, code, customer_name, customer_phone, start_date, end_date, duration_days, status, total_amount, notes, pickup_time, delivery_mode, payment_status, dp_amount, collateral, source, created_at, booking_lines(id, booking_id, item_id, item_name, qty, unit_price_per_day, subtotal)'
        )
        .eq('shop_slug', activeShopSlug)
        .order('created_at', { ascending: false })
        .limit(50),
      currentRole === 'owner'
        ? supabase
            .from('shop_invites')
            .select('id, shop_slug, email, role, token, accepted_at, expires_at, created_at')
            .eq('shop_slug', activeShopSlug)
            .order('created_at', { ascending: false })
        : Promise.resolve({ data: null, error: null }),
      currentRole === 'owner'
        ? supabase
            .from('shop_members')
            .select('shop_slug, user_id, email, role, created_at')
            .eq('shop_slug', activeShopSlug)
            .order('created_at', { ascending: true })
        : Promise.resolve({ data: null, error: null }),
      supabase
        .from('rental_items')
        .select('id, renter_note, last_updated_by')
        .eq('shop_slug', activeShopSlug)
        .limit(200),
      currentRole === 'owner'
        ? supabase
            .from('shops')
            .select('notify_telegram_chat_id')
            .eq('slug', activeShopSlug)
            .maybeSingle()
        : Promise.resolve({ data: null, error: null }),
    ]);

    if (!logsRes.error && logsRes.data) {
      setActivityLogs((logsRes.data as ActivityLogDbRow[]).map(mapLogFromDb));
    }
    if (!bookingsRes.error && bookingsRes.data) {
      const fetchedBookings = (bookingsRes.data as BookingDbRow[]).map(mapBookingFromDb);
      const isDemoShop = DEFAULT_SHOPS.some((ds) => ds.slug === activeShopSlug);
      const fallbackBookings =
        isDemoShop && fetchedBookings.length === 0
          ? DEFAULT_BOOKINGS.filter((b) => b.shopSlug === activeShopSlug)
          : [];
      setBookings(fetchedBookings.length > 0 ? fetchedBookings : fallbackBookings);
    }
    if (!invitesRes.error && invitesRes.data) {
      setInvites((invitesRes.data as ShopInviteDbRow[]).map(mapInviteFromDb));
    }
    if (!membersRes.error && membersRes.data) {
      setMembers((membersRes.data as ShopMemberDbRow[]).map(mapMemberFromDb));
    }
    if (!ownerShopRes.error && ownerShopRes.data) {
      const chatId = (ownerShopRes.data as { notify_telegram_chat_id?: string | null })
        .notify_telegram_chat_id;
      if (typeof chatId === 'string') {
        setShops((prev) =>
          prev.map((s) =>
            s.slug === activeShopSlug ? { ...s, notifyTelegramChatId: chatId } : s
          )
        );
      }
    }
    if (!internalItemsRes.error && internalItemsRes.data) {
      const notesMap = new Map(
        (
          internalItemsRes.data as {
            id: string;
            renter_note?: string | null;
            last_updated_by?: string | null;
          }[]
        ).map((row) => [
          row.id,
          {
            renterNote: row.renter_note || '',
            lastUpdatedBy: row.last_updated_by || 'Owner',
          },
        ])
      );
      setAllItems((prev) =>
        prev.map((item) => {
          const meta = notesMap.get(item.id);
          return meta ? { ...item, ...meta } : item;
        })
      );
    }
  }, [activeShopSlug, currentRole]);

  useEffect(() => {
    let active = true;
    const loadWorkspace = async () => {
      await fetchWorkspaceData();
    };
    if (active) {
      void loadWorkspace();
    }
    return () => {
      active = false;
    };
  }, [fetchWorkspaceData]);

  // 3. Hitung ketersediaan unit berdasarkan tanggal (startDate + durationDays)
  useEffect(() => {
    if (!supabase || !startDate) return;
    const endDate = addDaysToIsoDate(startDate, durationDays);

    supabase
      .rpc('get_shop_availability', {
        p_shop_slug: activeShopSlug,
        p_start_date: startDate,
        p_end_date: endDate,
      })
      .then(({ data, error }) => {
        if (!error && Array.isArray(data)) {
          const map: Record<string, number> = {};
          for (const row of data as { item_id: string; available_qty: number }[]) {
            map[row.item_id] = Number(row.available_qty);
          }
          setCloudAvailabilityMap(map);
        }
      });
  }, [activeShopSlug, startDate, durationDays]);

  // 3b. Hari penuh (semua unit habis) untuk penanda kalender: hari ini s/d +90 hari
  const [cloudFullDates, setCloudFullDates] = useState<string[] | null>(null);
  useEffect(() => {
    if (!supabase || !startDate) return;
    const from = getTodayIsoDate();
    const to = addDaysToIsoDate(from, 91);
    let active = true;
    supabase
      .rpc('get_shop_daily_availability', {
        p_shop_slug: activeShopSlug,
        p_from: from,
        p_to: to,
      })
      .then(({ data, error }) => {
        if (!active) return;
        if (!error && Array.isArray(data)) {
          setCloudFullDates(
            (data as { day: string; ready_items: number }[])
              .filter((r) => Number(r.ready_items) === 0)
              .map((r) => r.day)
          );
        } else {
          setCloudFullDates(null);
        }
      });
    return () => {
      active = false;
    };
  }, [activeShopSlug, startDate, bookings.length]);

  const fullDates = useMemo<string[]>(() => {
    if (!startDate) return [];
    if (cloudFullDates) return cloudFullDates;
    const from = getTodayIsoDate();
    const shopItems = allItems.filter((i) => i.shopSlug === activeShopSlug);
    if (shopItems.length === 0) return [];
    const result: string[] = [];
    for (let n = 0; n <= 90; n++) {
      const day = addDaysToIsoDate(from, n + 1);
      const map = computeShopAvailabilityMap({
        items: allItems,
        bookings,
        activeShopSlug,
        startDate: day,
        durationDays: 1,
      });
      if (!shopItems.some((i) => (map[i.id] || 0) > 0)) result.push(day);
    }
    return result;
  }, [cloudFullDates, startDate, allItems, bookings, activeShopSlug]);

  const availabilityMap = useMemo<Record<string, number>>(() => {
    const localMap = computeShopAvailabilityMap({
      items: allItems,
      bookings,
      activeShopSlug,
      startDate,
      durationDays,
    });
    if (!cloudAvailabilityMap) {
      return localMap;
    }
    const merged: Record<string, number> = { ...localMap };
    const shopItems = allItems.filter((i) => i.shopSlug === activeShopSlug);
    for (const item of shopItems) {
      if (item.status !== 'available') {
        merged[item.id] = 0;
      } else if (typeof cloudAvailabilityMap[item.id] === 'number') {
        merged[item.id] = cloudAvailabilityMap[item.id];
      }
    }
    return merged;
  }, [cloudAvailabilityMap, activeShopSlug, startDate, durationDays, allItems, bookings]);

  const shop = useMemo<Shop | null>(() => {
    return shops.find((s) => s.slug === activeShopSlug) || null;
  }, [shops, activeShopSlug]);

  const items = useMemo<RentalItem[]>(() => {
    return allItems
      .filter((i) => i.shopSlug === activeShopSlug)
      .map((i) => sanitizeItemForRole(i, currentRole));
  }, [allItems, activeShopSlug, currentRole]);

  const shopLogs = useMemo<ActivityLog[]>(() => {
    return activityLogs.filter((l) => l.shopSlug === activeShopSlug);
  }, [activityLogs, activeShopSlug]);

  const appendLocalAuditLog = useCallback(
    (actionDesc: string) => {
      // Hanya digunakan pada mode pratinjau lokal; pada Supabase, trigger DB yang menulis log secara aman
      if (supabase) return;
      const roleLabel = currentRole === 'owner' ? 'Owner Toko' : 'Staf Gudang';
      const nowStr = new Date().toLocaleTimeString('id-ID', {
        hour: '2-digit',
        minute: '2-digit',
      });
      const newLog: ActivityLog = {
        id:
          typeof crypto !== 'undefined' && crypto.randomUUID
            ? crypto.randomUUID()
            : `log-${Date.now()}`,
        shopSlug: activeShopSlug,
        actorRole: roleLabel,
        action: actionDesc,
        time: `Hari ini, ${nowStr}`,
      };
      setActivityLogs((prev) => [newLog, ...prev.slice(0, 29)]);
    },
    [activeShopSlug, currentRole]
  );

  // Operasi CRUD dengan pengecekan `{ error }` dan rollback state optimistik
  const saveItemToCloud = async (updatedItem: RentalItem): Promise<boolean> => {
    const previousItems = allItems;
    setAllItems((prev) => {
      const exists = prev.some((i) => i.id === updatedItem.id);
      return exists
        ? prev.map((i) => (i.id === updatedItem.id ? updatedItem : i))
        : [updatedItem, ...prev];
    });

    if (!supabase) return true;

    const { error } = await supabase.from('rental_items').upsert(mapItemToDb(updatedItem));
    if (error) {
      setAllItems(previousItems);
      triggerToast(`Gagal menyimpan perubahan: ${error.message}`);
      return false;
    }
    return true;
  };

  const deleteItemFromCloud = async (itemId: string, itemName: string) => {
    if (currentRole !== 'owner') {
      triggerToast('Akses Ditolak: Hanya Owner yang dapat menghapus aset.');
      return;
    }
    const previousItems = allItems;
    setAllItems((prev) => prev.filter((i) => i.id !== itemId));

    if (!supabase) {
      appendLocalAuditLog(`Menghapus unit "${itemName}" dari inventaris`);
      triggerToast(`Unit "${itemName}" dihapus dari katalog`);
      return;
    }

    const { error } = await supabase.from('rental_items').delete().eq('id', itemId);
    if (error) {
      setAllItems(previousItems);
      triggerToast(`Gagal menghapus unit: ${error.message}`);
      return;
    }
    triggerToast(`Unit "${itemName}" dihapus dari katalog`);
  };

  const adjustItemStock = async (itemId: string, delta: number) => {
    if (currentRole === 'customer') return;
    const target = items.find((i) => i.id === itemId);
    if (!target) return;

    const previousItems = allItems;
    const nextStock = Math.max(0, target.stock + delta);
    const nextStatus: ItemStatus =
      nextStock === 0 && target.status === 'available'
        ? 'rented'
        : nextStock > 0 && target.status === 'rented'
        ? 'available'
        : target.status;

    setAllItems((prev) =>
      prev.map((i) => (i.id === itemId ? { ...i, stock: nextStock, status: nextStatus } : i))
    );

    if (!supabase) {
      appendLocalAuditLog(`Mengubah jumlah stok "${target.name}" menjadi ${nextStock} unit`);
      return;
    }

    const { data, error } = await supabase.rpc('adjust_item_stock', {
      p_item_id: itemId,
      p_delta: delta,
    });

    if (error) {
      setAllItems(previousItems);
      triggerToast(`Gagal memperbarui stok: ${error.message}`);
      return;
    }
    if (data) {
      const synced = mapItemFromDb(data as RentalItemDbRow);
      setAllItems((prev) => prev.map((i) => (i.id === synced.id ? synced : i)));
    }
  };

  const saveShopToCloud = async (updatedShop: Shop): Promise<boolean> => {
    const previousShops = shops;
    setShops((prev) =>
      prev.map((s) => (s.slug === updatedShop.slug ? updatedShop : s))
    );

    if (!supabase) return true;

    const { error } = await supabase
      .from('shops')
      .update(mapShopToDb(updatedShop))
      .eq('slug', updatedShop.slug);

    if (error) {
      setShops(previousShops);
      triggerToast(`Gagal memperbarui profil toko: ${error.message}`);
      return false;
    }
    return true;
  };

  const createShopAtomically = async (input: {
    slug: string;
    name: string;
    tagline: string;
    whatsapp: string;
    location: string;
    hours: string;
  }): Promise<Shop | null> => {
    if (!supabase) {
      if (shops.some((s) => s.slug === input.slug)) {
        triggerToast(`Tautan /${input.slug} sudah digunakan toko lain.`);
        return null;
      }
      const created: Shop = {
        slug: input.slug,
        name: input.name,
        tagline:
          input.tagline || 'Katalog Resmi Penyewaan Alat & Unit Operasional',
        categoryType: 'Umum',
        location: input.location,
        mapsUrl: 'https://maps.google.com',
        hours: input.hours,
        whatsapp: input.whatsapp,
        isVerified: false,
        plan: 'FREE',
        terms: [
          'Wajib meninggalkan kartu identitas asli (E-KTP) saat pengambilan unit.',
          'Pembayaran lunas saat serah terima alat.',
        ],
        discountTiers: DEFAULT_DISCOUNT_TIERS,
      };
      const starterItem: RentalItem = {
        id:
          typeof crypto !== 'undefined' && crypto.randomUUID
            ? crypto.randomUUID()
            : `item-${Date.now()}`,
        shopSlug: input.slug,
        sku: 'UNIT-001',
        name: 'Unit Perdana (Silakan Edit di Panel Kerja)',
        category: 'Camping',
        iconType: 'tent',
        pricePerDay: 50000,
        status: 'available',
        stock: 2,
        availableAt: '',
        renterNote: '',
        lastUpdatedBy: 'Owner',
        specs: ['Kondisi siap pakai hari ini', 'Bisa dipesan langsung via WhatsApp'],
        imageBg: 'from-emerald-600 to-teal-800',
      };
      setShops((prev) => [...prev, created]);
      setAllItems((prev) => [starterItem, ...prev]);
      void triggerTelegramClientAlert({
        event: 'shop_created',
        shopSlug: created.slug,
        name: created.name,
        whatsapp: created.whatsapp,
        location: created.location,
      });
      return created;
    }

    const { data, error } = await supabase.rpc('create_shop', {
      p_slug: input.slug,
      p_name: input.name,
      p_tagline: input.tagline,
      p_whatsapp: input.whatsapp,
      p_location: input.location,
      p_hours: input.hours,
    });

    if (error || !data) {
      triggerToast(error?.message || 'Gagal membuat toko baru.');
      return null;
    }

    const created = mapShopFromDb(data as ShopDbRow);
    setShops((prev) => [...prev.filter((s) => s.slug !== created.slug), created]);

    void supabase.auth.getSession().then(({ data: sessionData }) =>
      triggerTelegramClientAlert(
        {
          event: 'shop_created',
          shopSlug: created.slug,
          name: created.name,
          whatsapp: created.whatsapp,
          location: created.location,
        },
        sessionData.session?.access_token
      )
    );

    return created;
  };

  const createBookingOrder = async (params: {
    customerName: string;
    customerPhone: string;
    notes: string;
    pickupTime?: string;
    deliveryMode?: DeliveryMode;
    multiplier: number;
    selectedList: (RentalItem & { qty: number; subtotal: number })[];
    selectedBundles?: (RentalBundle & { qty: number; subtotal: number })[];
  }): Promise<Booking> => {
    const endDate = addDaysToIsoDate(startDate, durationDays);
    const pickupTime = params.pickupTime || '09:00';
    const deliveryMode: DeliveryMode = params.deliveryMode === 'delivery' ? 'delivery' : 'pickup';

    if (!supabase || (isDemoShopSlug(activeShopSlug) && !cloudShopSlugs.has(activeShopSlug))) {
      const code = `SBR-${startDate.replace(/-/g, '').slice(2)}-${Math.random()
        .toString(36)
        .substring(2, 6)
        .toUpperCase()}`;
      const bookingId =
        typeof crypto !== 'undefined' && crypto.randomUUID
          ? crypto.randomUUID()
          : `bk-${Date.now()}`;
      const itemsTotal = params.selectedList.reduce((s, it) => s + it.subtotal, 0);
      const bundlesTotal = (params.selectedBundles || []).reduce((s, b) => s + b.subtotal, 0);
      const totalAmount = itemsTotal + bundlesTotal;
      const itemLines = params.selectedList.map((it, idx) => ({
        id: `${bookingId}-${idx}`,
        bookingId,
        itemId: it.id,
        itemName: it.name,
        qty: it.qty,
        unitPricePerDay: it.pricePerDay,
        subtotal: it.subtotal,
      }));
      const bundleLines = (params.selectedBundles || []).map((b, idx) => ({
        id: `${bookingId}-bnd-${idx}`,
        bookingId,
        itemId: b.lines[0]?.itemId || b.id,
        itemName: `Paket ${b.name}`,
        qty: b.qty,
        unitPricePerDay: b.pricePerDay,
        subtotal: b.subtotal,
      }));
      const localBooking: Booking = {
        id: bookingId,
        shopSlug: activeShopSlug,
        code,
        customerName: params.customerName,
        customerPhone: params.customerPhone,
        startDate,
        endDate,
        durationDays,
        status: 'pending',
        totalAmount,
        notes: params.notes,
        pickupTime,
        deliveryMode,
        paymentStatus: 'unpaid',
        dpAmount: 0,
        collateral: '',
        source: 'catalog',
        createdAt: new Date().toISOString(),
        lines: [...itemLines, ...bundleLines],
      };
      setBookings((prev) => [localBooking, ...prev]);
      appendLocalAuditLog(
        `Pengajuan booking ${code} (${params.customerName}) untuk ${startDate} s/d ${endDate}`
      );
      return localBooking;
    }

    const safeMultiplier = getDurationMultiplier(durationDays, shop?.discountTiers);
    const linesPayload = params.selectedList.map((it) => ({
      item_id: it.id,
      qty: it.qty,
    }));
    const bundlesPayload = (params.selectedBundles || []).map((b) => ({
      bundle_id: b.id,
      qty: b.qty,
    }));

    const { data, error } = await supabase.rpc('create_booking', {
      p_shop_slug: activeShopSlug,
      p_customer_name: params.customerName,
      p_customer_phone: params.customerPhone,
      p_start_date: startDate,
      p_duration_days: durationDays,
      p_multiplier: safeMultiplier,
      p_lines: linesPayload,
      p_notes: params.notes,
      p_pickup_time: pickupTime,
      p_delivery_mode: deliveryMode,
      p_bundles: bundlesPayload,
    });

    if (error || !data) {
      throw new Error(error?.message || 'Gagal mencatat booking di server.');
    }

    const created = mapBookingFromDb(data as BookingDbRow);
    setBookings((prev) => [created, ...prev]);

    void triggerTelegramClientAlert({
      event: 'booking_created',
      shopSlug: activeShopSlug,
      bookingCode: created.code,
    });

    return created;
  };

  const createWalkInBooking = async (params: {
    customerName: string;
    customerPhone: string;
    durationDays: number;
    selectedItems: { item: RentalItem; qty: number }[];
    paymentStatus: PaymentStatus;
    dpAmount: number;
    collateral: string;
    notes: string;
  }): Promise<Booking> => {
    const startIso = startDate || new Date().toISOString().slice(0, 10);
    const endIso = addDaysToIsoDate(startIso, params.durationDays);
    const mult = getDurationMultiplier(params.durationDays, shop?.discountTiers);

    if (!supabase || (isDemoShopSlug(activeShopSlug) && !cloudShopSlugs.has(activeShopSlug))) {
      const code = `SBR-${startIso.replace(/-/g, '').slice(2)}-${Math.random()
        .toString(36)
        .substring(2, 6)
        .toUpperCase()}`;
      const bookingId =
        typeof crypto !== 'undefined' && crypto.randomUUID
          ? crypto.randomUUID()
          : `wk-${Date.now()}`;
      const lines = params.selectedItems.map(({ item, qty }, idx) => ({
        id: `${bookingId}-${idx}`,
        bookingId,
        itemId: item.id,
        itemName: item.name,
        qty,
        unitPricePerDay: item.pricePerDay,
        subtotal: Math.round(item.pricePerDay * mult * qty),
      }));
      const totalAmount = lines.reduce((s, l) => s + l.subtotal, 0);
      const finalDp =
        params.paymentStatus === 'paid'
          ? totalAmount
          : params.paymentStatus === 'unpaid'
          ? 0
          : Math.min(totalAmount, Math.max(0, params.dpAmount));

      const localWalkin: Booking = {
        id: bookingId,
        shopSlug: activeShopSlug,
        code,
        customerName: params.customerName,
        customerPhone: params.customerPhone,
        startDate: startIso,
        endDate: endIso,
        durationDays: params.durationDays,
        status: 'picked_up',
        totalAmount,
        notes: params.notes,
        pickupTime: new Date().toTimeString().slice(0, 5),
        deliveryMode: 'pickup',
        paymentStatus: params.paymentStatus,
        dpAmount: finalDp,
        collateral: params.collateral,
        source: 'walkin',
        createdAt: new Date().toISOString(),
        lines,
      };
      setBookings((prev) => [localWalkin, ...prev]);
      appendLocalAuditLog(
        `Mencatat sewa walk-in ${code} (${params.customerName}) senilai Rp${totalAmount.toLocaleString('id-ID')}`
      );
      triggerToast(`Sewa Walk-in ${code} tercatat!`);
      return localWalkin;
    }

    const { data, error } = await supabase.rpc('create_walkin_booking', {
      p_shop_slug: activeShopSlug,
      p_customer_name: params.customerName,
      p_customer_phone: params.customerPhone,
      p_duration_days: params.durationDays,
      p_lines: params.selectedItems.map(({ item, qty }) => ({
        item_id: item.id,
        qty,
      })),
      p_payment_status: params.paymentStatus,
      p_dp_amount: params.dpAmount,
      p_collateral: params.collateral,
      p_notes: params.notes,
    });

    if (error || !data) {
      throw new Error(error?.message || 'Gagal mencatat sewa walk-in.');
    }

    const created = mapBookingFromDb(data as BookingDbRow);
    setBookings((prev) => [created, ...prev]);
    triggerToast(`Sewa Walk-in ${created.code} berhasil dicatat!`);
    return created;
  };

  const updateBookingHandover = async (params: {
    bookingId: string;
    paymentStatus: PaymentStatus;
    dpAmount: number;
    collateral: string;
  }) => {
    const prevBookings = bookings;
    setBookings((prev) =>
      prev.map((b) => {
        if (b.id !== params.bookingId) return b;
        const resolvedDp =
          params.paymentStatus === 'paid'
            ? b.totalAmount
            : params.paymentStatus === 'unpaid'
            ? 0
            : Math.min(b.totalAmount, Math.max(0, params.dpAmount));
        return {
          ...b,
          paymentStatus: params.paymentStatus,
          dpAmount: resolvedDp,
          collateral: params.collateral,
        };
      })
    );

    if (!supabase) {
      appendLocalAuditLog(
        `Memperbarui pembayaran (${params.paymentStatus.toUpperCase()}) & jaminan booking`
      );
      triggerToast('Data pembayaran & jaminan diperbarui!');
      return;
    }

    const { error } = await supabase.rpc('update_booking_handover', {
      p_booking_id: params.bookingId,
      p_payment_status: params.paymentStatus,
      p_dp_amount: params.dpAmount,
      p_collateral: params.collateral,
    });

    if (error) {
      setBookings(prevBookings);
      triggerToast(`Gagal menyimpan serah terima: ${error.message}`);
      return;
    }
    triggerToast('Data pembayaran & jaminan berhasil disimpan!');
  };

  const sendTestShopNotification = async (chatId: string): Promise<boolean> => {
    if (!chatId.trim()) {
      triggerToast('Masukkan Telegram Chat ID terlebih dahulu.');
      return false;
    }
    try {
      let token: string | undefined;
      if (supabase) {
        const { data } = await supabase.auth.getSession();
        token = data.session?.access_token;
      }
      const res = await fetch('/api/notify', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify({
          event: 'test_shop_notify',
          shopSlug: activeShopSlug,
          chatId: chatId.trim(),
          shopName: shop?.name,
        }),
      });
      const json = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        skipped?: boolean;
        error?: string;
        reason?: string;
      };
      if (json.skipped) {
        triggerToast(json.reason || 'Bot Telegram server belum dikonfigurasi.');
        return false;
      }
      if (!res.ok || !json.ok) {
        triggerToast(json.error || 'Gagal mengirim tes notifikasi Telegram.');
        return false;
      }
      triggerToast('✅ Pesan tes berhasil dikirim ke Telegram Anda!');
      return true;
    } catch {
      triggerToast('Gagal menghubungi server notifikasi.');
      return false;
    }
  };

  const updateBookingStatus = async (bookingId: string, newStatus: BookingStatus) => {
    const prevBookings = bookings;
    setBookings((prev) =>
      prev.map((b) => (b.id === bookingId ? { ...b, status: newStatus } : b))
    );

    if (!supabase) {
      appendLocalAuditLog(`Mengubah status booking menjadi ${newStatus.toUpperCase()}`);
      triggerToast(`Status booking diperbarui: ${newStatus.toUpperCase()}`);
      return;
    }

    const { error } = await supabase.rpc('update_booking_status', {
      p_booking_id: bookingId,
      p_new_status: newStatus,
    });

    if (error) {
      setBookings(prevBookings);
      triggerToast(`Gagal mengubah status booking: ${error.message}`);
      return;
    }
    triggerToast(`Status booking diperbarui: ${newStatus.toUpperCase()}`);
  };

  const inviteShopMember = async (email: string, role: 'owner' | 'staff') => {
    if (currentRole !== 'owner') {
      triggerToast('Hanya Owner yang dapat mengundang anggota.');
      return;
    }

    if (!supabase) {
      const mockInvite: ShopInvite = {
        id:
          typeof crypto !== 'undefined' && crypto.randomUUID
            ? crypto.randomUUID()
            : `inv-${Date.now()}`,
        shopSlug: activeShopSlug,
        email,
        role,
        token: 'local-token',
        expiresAt: new Date(Date.now() + 7 * 86400000).toISOString(),
        createdAt: new Date().toISOString(),
      };
      setInvites((prev) => [mockInvite, ...prev.filter((i) => i.email !== email)]);
      appendLocalAuditLog(`Mengundang ${email} sebagai ${role.toUpperCase()}`);
      triggerToast(`Undangan ${role.toUpperCase()} untuk ${email} tercatat!`);
      return;
    }

    const { data, error } = await supabase.rpc('invite_shop_member', {
      p_shop_slug: activeShopSlug,
      p_email: email,
      p_role: role,
    });

    if (error || !data) {
      triggerToast(error?.message || 'Gagal mengirim undangan.');
      return;
    }

    const created = mapInviteFromDb(data as ShopInviteDbRow);
    setInvites((prev) => [created, ...prev.filter((i) => i.email !== created.email)]);
    triggerToast(`Undangan ${role.toUpperCase()} untuk ${email} berhasil dibuat!`);
  };

  const removeShopMember = async (userId: string, email: string) => {
    if (currentRole !== 'owner') {
      triggerToast('Hanya Owner yang dapat mencabut akses anggota.');
      return;
    }

    const prevMembers = members;
    setMembers((prev) =>
      prev.filter((m) => !(m.shopSlug === activeShopSlug && m.userId === userId))
    );

    if (!supabase) {
      appendLocalAuditLog(`Mencabut akses staf gudang: ${email}`);
      triggerToast(`Akses ${email} berhasil dicabut.`);
      return;
    }

    const { error } = await supabase
      .from('shop_members')
      .delete()
      .eq('shop_slug', activeShopSlug)
      .eq('user_id', userId);

    if (error) {
      setMembers(prevMembers);
      triggerToast(`Gagal mencabut akses: ${error.message}`);
      return;
    }
    triggerToast(`Akses ${email} berhasil dicabut.`);
  };

  const revokeShopInvite = async (inviteId: string, email: string) => {
    if (currentRole !== 'owner') {
      triggerToast('Hanya Owner yang dapat membatalkan undangan.');
      return;
    }

    const prevInvites = invites;
    setInvites((prev) => prev.filter((inv) => inv.id !== inviteId));

    if (!supabase) {
      appendLocalAuditLog(`Membatalkan undangan akses untuk ${email}`);
      triggerToast(`Undangan untuk ${email} dibatalkan.`);
      return;
    }

    const { error } = await supabase
      .from('shop_invites')
      .delete()
      .eq('id', inviteId)
      .eq('shop_slug', activeShopSlug);

    if (error) {
      setInvites(prevInvites);
      triggerToast(`Gagal membatalkan undangan: ${error.message}`);
      return;
    }
    triggerToast(`Undangan untuk ${email} dibatalkan.`);
  };

  const lookupBookingByCode = useCallback(
    async (rawCode: string): Promise<Booking | null> => {
      const cleanCode = (rawCode || '').trim().toUpperCase();
      if (!cleanCode) return null;

      // 1. Cek pada state lokal terlebih dahulu (mendukung demo mode & booking yang baru dibuat)
      const localFound = bookings.find(
        (b) => b.shopSlug === activeShopSlug && b.code.toUpperCase() === cleanCode
      );
      if (localFound) {
        return currentRole === 'customer'
          ? { ...localFound, customerPhone: maskCustomerPhone(localFound.customerPhone) }
          : localFound;
      }

      // 2. Jika terhubung ke Supabase, panggil RPC aman get_public_booking_by_code
      if (supabase) {
        const { data, error } = await supabase.rpc('get_public_booking_by_code', {
          p_shop_slug: activeShopSlug,
          p_booking_code: cleanCode,
        });
        if (!error && data) {
          const mapped = mapBookingFromDb(data as BookingDbRow);
          return currentRole === 'customer'
            ? { ...mapped, customerPhone: maskCustomerPhone(mapped.customerPhone) }
            : mapped;
        }
      }

      return null;
    },
    [bookings, activeShopSlug, currentRole]
  );

  const updateShopPlanLocally = (
    slug: string,
    plan: 'FREE' | 'PRO',
    billingCycle: 'monthly' | 'yearly' | null = null,
    proExpiresAt: string | null = null
  ) => {
    setShops((prev) =>
      prev.map((s) =>
        s.slug === slug
          ? { ...s, plan, billingCycle, proExpiresAt }
          : s
      )
    );
  };

  return {
    cloudSynced,
    shops,
    shop,
    items,
    shopLogs,
    bookings: bookings.filter((b) => b.shopSlug === activeShopSlug),
    invites,
    members: members.filter((m) => m.shopSlug === activeShopSlug),
    availabilityMap,
    fullDates,
    saveItemToCloud,
    deleteItemFromCloud,
    adjustItemStock,
    saveShopToCloud,
    updateShopPlanLocally,
    createShopAtomically,
    createBookingOrder,
    createWalkInBooking,
    updateBookingStatus,
    updateBookingHandover,
    lookupBookingByCode,
    sendTestShopNotification,
    inviteShopMember,
    removeShopMember,
    revokeShopInvite,
    appendLocalAuditLog,
  };
}

