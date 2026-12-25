import {
  formatInClinicTimeZone,
  getClinicDayBounds,
  makeClinicDateTime,
  parseClinicLocalDateTime,
} from './clinic-time';

describe('clinic-time helpers', () => {
  it('converts winter Austin local time (CST UTC-6) to exact UTC', () => {
    const dt = parseClinicLocalDateTime(
      '2026-12-28T09:00:00',
      'America/Chicago',
    );
    expect(dt.toISOString()).toBe('2026-12-28T15:00:00.000Z');
  });

  it('converts summer Austin local time (CDT UTC-5) across DST cleanly', () => {
    const dt = parseClinicLocalDateTime(
      '2026-07-15T09:00:00',
      'America/Chicago',
    );
    expect(dt.toISOString()).toBe('2026-07-15T14:00:00.000Z');
  });

  it('converts summer London time (BST UTC+1) to exact UTC', () => {
    const dt = parseClinicLocalDateTime(
      '2026-07-15T09:30:00',
      'Europe/London',
    );
    expect(dt.toISOString()).toBe('2026-07-15T08:30:00.000Z');
  });

  it('returns exact day bounds and dayOfWeek in clinic timezone', () => {
    const bounds = getClinicDayBounds('2026-12-28', 'America/New_York');
    expect(bounds.start.toISOString()).toBe('2026-12-28T05:00:00.000Z');
    expect(bounds.end.toISOString()).toBe('2026-12-29T04:59:59.999Z');
    expect(bounds.dayOfWeek).toBe(1); // Monday
  });

  it('formats date, time, and ISO offset in clinic timezone', () => {
    const slot = makeClinicDateTime('2026-12-28', 14, 30, 'America/Chicago');
    const formatted = formatInClinicTimeZone(slot, 'America/Chicago');
    expect(formatted.dateStr).toBe('2026-12-28');
    expect(formatted.timeStr).toBe('2:30 PM');
    expect(formatted.isoWithOffset).toBe('2026-12-28T14:30:00-06:00');
  });

  it('rejects non-existent calendar dates', () => {
    expect(() =>
      getClinicDayBounds('2026-02-30', 'Europe/London'),
    ).toThrow();
  });
});
