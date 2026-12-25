const NUMERIC_FORMATTERS = new Map<string, Intl.DateTimeFormat>();

function getNumericFormatter(timeZone: string): Intl.DateTimeFormat {
  let fmt = NUMERIC_FORMATTERS.get(timeZone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat('en-US', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    });
    NUMERIC_FORMATTERS.set(timeZone, fmt);
  }
  return fmt;
}

function extractParts(date: Date, timeZone: string) {
  const parts = getNumericFormatter(timeZone).formatToParts(date);
  const map: Record<string, number> = {};
  for (const part of parts) {
    if (part.type !== 'literal') {
      map[part.type] = Number(part.value);
    }
  }
  return {
    year: map.year,
    month: map.month,
    day: map.day,
    hour: map.hour === 24 ? 0 : map.hour,
    minute: map.minute,
    second: map.second,
  };
}

export function getTimeZoneOffsetMs(date: Date, timeZone: string): number {
  const truncatedMs = Math.floor(date.getTime() / 1000) * 1000;
  const p = extractParts(new Date(truncatedMs), timeZone);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return asUtc - truncatedMs;
}

export function parseClinicLocalDateTime(input: string, timeZone: string): Date {
  const trimmed = (input || '').trim();
  if (!trimmed) {
    throw new Error('Datetime string is empty');
  }

  if (/(Z|[+-]\d{2}:?\d{2})$/i.test(trimmed)) {
    const parsed = new Date(trimmed);
    if (isNaN(parsed.getTime())) {
      throw new Error(`Invalid ISO datetime: ${trimmed}`);
    }
    return parsed;
  }

  const match = trimmed.match(
    /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2}))?(?:\.\d+)?)?$/,
  );
  if (!match) {
    throw new Error(`Invalid datetime format: ${trimmed}`);
  }

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4] ?? '0');
  const minute = Number(match[5] ?? '0');
  const second = Number(match[6] ?? '0');

  const utcGuess = Date.UTC(year, month - 1, day, hour, minute, second);
  const offset1 = getTimeZoneOffsetMs(new Date(utcGuess), timeZone);
  const candidate = new Date(utcGuess - offset1);
  const offset2 = getTimeZoneOffsetMs(candidate, timeZone);

  return new Date(utcGuess - offset2);
}

export function makeClinicDateTime(
  dateStr: string,
  hour: number,
  minute: number,
  timeZone: string,
): Date {
  const hh = String(hour).padStart(2, '0');
  const mm = String(minute).padStart(2, '0');
  return parseClinicLocalDateTime(`${dateStr}T${hh}:${mm}:00`, timeZone);
}

export function getClinicDayBounds(
  dateStr: string,
  timeZone: string,
): { start: Date; end: Date; dayOfWeek: number } {
  const match = (dateStr || '').trim().match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) {
    throw new Error(`Invalid date format (expected YYYY-MM-DD): ${dateStr}`);
  }

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);

  const probe = new Date(Date.UTC(year, month - 1, day, 12, 0, 0));
  if (
    probe.getUTCFullYear() !== year ||
    probe.getUTCMonth() !== month - 1 ||
    probe.getUTCDate() !== day
  ) {
    throw new Error(`Non-existent calendar date: ${dateStr}`);
  }

  const start = parseClinicLocalDateTime(`${dateStr}T00:00:00`, timeZone);
  const end = new Date(
    parseClinicLocalDateTime(`${dateStr}T23:59:59`, timeZone).getTime() + 999,
  );
  const dayOfWeek = probe.getUTCDay();

  return { start, end, dayOfWeek };
}

export function formatInClinicTimeZone(
  date: Date,
  timeZone: string,
): {
  dateStr: string;
  timeStr: string;
  isoWithOffset: string;
  fullDate: string;
} {
  const p = extractParts(date, timeZone);
  const pad = (n: number) => String(n).padStart(2, '0');
  const dateStr = `${p.year}-${pad(p.month)}-${pad(p.day)}`;

  const offsetMin = Math.round(getTimeZoneOffsetMs(date, timeZone) / 60000);
  const sign = offsetMin >= 0 ? '+' : '-';
  const absMin = Math.abs(offsetMin);
  const offH = pad(Math.floor(absMin / 60));
  const offM = pad(absMin % 60);
  const isoWithOffset = `${dateStr}T${pad(p.hour)}:${pad(p.minute)}:${pad(p.second)}${sign}${offH}:${offM}`;

  const timeStr = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hour: 'numeric',
    minute: '2-digit',
    hour12: true,
  }).format(date);

  const fullDate = new Intl.DateTimeFormat('en-US', {
    timeZone,
    weekday: 'long',
    year: 'numeric',
    month: 'long',
    day: 'numeric',
  }).format(date);

  return { dateStr, timeStr, isoWithOffset, fullDate };
}
