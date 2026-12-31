'use client';

import React, { useMemo, useState } from 'react';
import { ChevronLeft, ChevronRight } from 'lucide-react';

interface RentalCalendarProps {
  /** Tanggal ambil (YYYY-MM-DD). */
  startDate: string;
  /** Tanggal kembali, inklusif (YYYY-MM-DD). */
  endDate: string;
  /** Tanggal paling awal yang boleh dipilih. */
  minDate?: string;
  maxDays?: number;
  /** Tanggal yang semua unitnya sudah habis (tidak bisa dipilih). */
  fullDates?: string[];
  /** Dipanggil setelah tanggal kembali dipilih (rentang lengkap). */
  onComplete?: () => void;
  /** Dipanggil saat rentang berubah. */
  onChange: (startDate: string, durationDays: number) => void;
}

const MONTHS = [
  'Januari', 'Februari', 'Maret', 'April', 'Mei', 'Juni',
  'Juli', 'Agustus', 'September', 'Oktober', 'November', 'Desember',
];
const WEEKDAYS = ['Sen', 'Sel', 'Rab', 'Kam', 'Jum', 'Sab', 'Min'];

const pad = (n: number) => String(n).padStart(2, '0');
const toIso = (y: number, m: number, d: number) => `${y}-${pad(m + 1)}-${pad(d)}`;

function isoToUtcMs(iso: string): number {
  const [y, m, d] = iso.split('-').map(Number);
  return Date.UTC(y, m - 1, d);
}

function diffDays(fromIso: string, toIsoStr: string): number {
  return Math.round((isoToUtcMs(toIsoStr) - isoToUtcMs(fromIso)) / 86400000);
}

export const RentalCalendar: React.FC<RentalCalendarProps> = ({
  startDate,
  endDate,
  minDate,
  maxDays = 60,
  fullDates,
  onComplete,
  onChange,
}) => {
  const anchor = startDate || minDate || '';
  const [viewYear, setViewYear] = useState(() => (anchor ? Number(anchor.slice(0, 4)) : new Date().getFullYear()));
  const [viewMonth, setViewMonth] = useState(() => (anchor ? Number(anchor.slice(5, 7)) - 1 : new Date().getMonth()));
  // true = tanggal ambil sudah diklik, menunggu klik tanggal kembali
  const [awaitingEnd, setAwaitingEnd] = useState(false);
  const [hoverIso, setHoverIso] = useState<string | null>(null);

  const fullSet = useMemo(() => new Set(fullDates || []), [fullDates]);

  const cells = useMemo(() => {
    const firstWeekday = (new Date(viewYear, viewMonth, 1).getDay() + 6) % 7; // Senin = 0
    const daysInMonth = new Date(viewYear, viewMonth + 1, 0).getDate();
    const list: (string | null)[] = Array(firstWeekday).fill(null);
    for (let d = 1; d <= daysInMonth; d++) list.push(toIso(viewYear, viewMonth, d));
    return list;
  }, [viewYear, viewMonth]);

  const shiftMonth = (delta: number) => {
    const dt = new Date(viewYear, viewMonth + delta, 1);
    setViewYear(dt.getFullYear());
    setViewMonth(dt.getMonth());
  };

  const prevDisabled = Boolean(minDate) && toIso(viewYear, viewMonth, 1) <= `${minDate!.slice(0, 7)}-01`;

  const handlePick = (iso: string) => {
    if (minDate && iso < minDate) return;
    if (fullSet.has(iso)) return;
    const crossesFullDay =
      awaitingEnd && iso >= startDate && Array.from(fullSet).some((f) => f > startDate && f < iso);
    if (!awaitingEnd || iso < startDate || crossesFullDay) {
      onChange(iso, 1);
      setAwaitingEnd(true);
      return;
    }
    const days = Math.min(maxDays, diffDays(startDate, iso) + 1);
    onChange(startDate, Math.max(1, days));
    setAwaitingEnd(false);
    setHoverIso(null);
    onComplete?.();
  };

  // Rentang yang ditampilkan: saat menunggu klik kedua, ikuti hover agar terlihat durasinya.
  const previewEnd =
    awaitingEnd && hoverIso && hoverIso >= startDate ? hoverIso : endDate;

  const todayIso = minDate;

  return (
    <div className="select-none">
      <div className="flex items-center justify-between mb-1.5">
        <button
          type="button"
          onClick={() => shiftMonth(-1)}
          disabled={prevDisabled}
          aria-label="Bulan sebelumnya"
          className="w-8 h-8 rounded-lg flex items-center justify-center text-fg hover:bg-surface-2 disabled:opacity-30 disabled:cursor-not-allowed cursor-pointer"
        >
          <ChevronLeft className="w-4 h-4" />
        </button>
        <span className="font-display text-xs font-extrabold text-fg">
          {MONTHS[viewMonth]} {viewYear}
        </span>
        <button
          type="button"
          onClick={() => shiftMonth(1)}
          aria-label="Bulan berikutnya"
          className="w-8 h-8 rounded-lg flex items-center justify-center text-fg hover:bg-surface-2 cursor-pointer"
        >
          <ChevronRight className="w-4 h-4" />
        </button>
      </div>

      <div className="grid grid-cols-7 text-center mb-0.5">
        {WEEKDAYS.map((w) => (
          <span key={w} className="text-[10px] font-bold text-muted py-1">
            {w}
          </span>
        ))}
      </div>

      <div className="grid grid-cols-7 gap-y-0.5" onMouseLeave={() => setHoverIso(null)}>
        {cells.map((iso, idx) => {
          if (!iso) return <span key={`blank-${idx}`} />;
          const isFull = fullSet.has(iso);
          const disabled = (Boolean(minDate) && iso < minDate!) || isFull;
          const isStart = iso === startDate;
          const isEnd = iso === previewEnd;
          const inRange = Boolean(startDate) && iso > startDate && iso < previewEnd;
          const isToday = iso === todayIso;
          const day = Number(iso.slice(8));

          let cls = 'text-fg hover:bg-surface-2';
          if (isFull) cls = 'text-danger-text bg-danger-soft/60 line-through cursor-not-allowed';
          else if (disabled) cls = 'text-subtle opacity-40 cursor-not-allowed';
          else if (isStart || isEnd) cls = 'bg-accent text-accent-fg font-extrabold';
          else if (inRange) cls = 'bg-accent-soft text-accent-text';

          return (
            <button
              key={iso}
              type="button"
              disabled={disabled}
              onClick={() => handlePick(iso)}
              onMouseEnter={() => setHoverIso(iso)}
              aria-label={isFull ? ` (penuh)` : iso}
              aria-pressed={isStart || isEnd}
              className={`h-9 text-xs font-semibold flex items-center justify-center transition cursor-pointer ${cls} ${
                isStart && isEnd
                  ? 'rounded-lg'
                  : isStart
                  ? 'rounded-l-lg'
                  : isEnd
                  ? 'rounded-r-lg'
                  : inRange
                  ? 'rounded-none'
                  : 'rounded-lg'
              } ${isToday && !isStart && !isEnd ? 'ring-1 ring-accent/50' : ''}`}
            >
              {day}
            </button>
          );
        })}
      </div>

      {fullSet.size > 0 && (
        <p className="text-[10px] text-danger-text mt-1.5 text-center">Tanggal dicoret = semua unit sudah penuh</p>
      )}
      <p className="text-[11px] text-muted mt-2 text-center">
        {awaitingEnd ? 'Sekarang pilih tanggal kembali' : 'Klik tanggal ambil, lalu tanggal kembali'}
      </p>
    </div>
  );
};
