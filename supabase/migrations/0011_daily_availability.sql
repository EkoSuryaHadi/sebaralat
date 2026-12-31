-- =========================================================
-- MIGRASI 0011: KETERSEDIAAN HARIAN (PENANDA HARI PENUH DI KALENDER)
-- =========================================================

-- Jumlah jenis unit yang masih siap disewa pada setiap hari di rentang [p_from, p_to].
-- Hari dengan ready_items = 0 berarti penuh. Rentang dibatasi 120 hari. Bisa dipanggil anon.
CREATE OR REPLACE FUNCTION public.get_shop_daily_availability(
  p_shop_slug TEXT,
  p_from DATE,
  p_to DATE
)
RETURNS TABLE (
  day DATE,
  ready_items INTEGER
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT
    d::date AS day,
    COUNT(*) FILTER (WHERE public.available_item_qty(i.id, d::date, d::date) > 0)::INTEGER AS ready_items
  FROM generate_series(p_from, LEAST(p_to, p_from + 120), interval '1 day') AS d
  CROSS JOIN public.rental_items i
  WHERE i.shop_slug = p_shop_slug
  GROUP BY d
  ORDER BY d;
$$;

GRANT EXECUTE ON FUNCTION public.get_shop_daily_availability(TEXT, DATE, DATE) TO anon, authenticated;
