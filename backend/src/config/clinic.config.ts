import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

const DEFAULT_SERVICES: Record<string, number> = {
  'General Consultation': 30,
  'Dental Cleaning': 30,
  Surgery: 60,
  'Root Canal': 90,
  'Follow Up': 30,
};

const DAY_NAMES = [
  'Sunday',
  'Monday',
  'Tuesday',
  'Wednesday',
  'Thursday',
  'Friday',
  'Saturday',
];

@Injectable()
export class ClinicConfigService {
  private readonly logger = new Logger(ClinicConfigService.name);

  readonly clinicName: string;
  readonly assistantName: string;
  readonly timezone: string;
  readonly address: string;
  readonly phone: string;
  readonly staffHandoffEmail: string;
  readonly openHour: number;
  readonly closeHour: number;
  readonly slotStepMinutes: number;
  readonly closedDays: number[];
  readonly defaultProviderId: string;
  readonly services: Record<string, number>;

  constructor(private readonly config: ConfigService) {
    this.clinicName =
      this.config.get<string>('CLINIC_NAME')?.trim() || 'City Health Clinic';
    this.assistantName =
      this.config.get<string>('ASSISTANT_NAME')?.trim() || 'Sarah';
    this.timezone =
      this.config.get<string>('CLINIC_TIMEZONE')?.trim() || 'Europe/London';
    this.address =
      this.config.get<string>('CLINIC_ADDRESS')?.trim() ||
      '123 Main Street, Medical Plaza, Suite 400';
    this.phone =
      this.config.get<string>('CLINIC_PHONE')?.trim() || '+1-555-0100';
    this.staffHandoffEmail =
      this.config.get<string>('STAFF_HANDOFF_EMAIL')?.trim() ||
      this.config.get<string>('SMTP_USER')?.trim() ||
      '';

    this.openHour = this.parseIntEnv('CLINIC_OPEN_HOUR', 9, 0, 23);
    this.closeHour = this.parseIntEnv('CLINIC_CLOSE_HOUR', 17, 1, 23);
    if (this.closeHour <= this.openHour) {
      this.logger.warn(
        `Invalid CLINIC_CLOSE_HOUR (${this.closeHour}) <= CLINIC_OPEN_HOUR (${this.openHour}); reverting to 9-17`,
      );
      this.openHour = 9;
      this.closeHour = 17;
    }

    this.slotStepMinutes = this.parseIntEnv('CLINIC_SLOT_STEP_MIN', 30, 5, 120);
    this.closedDays = this.parseClosedDays(
      this.config.get<string>('CLINIC_CLOSED_DAYS'),
    );
    this.defaultProviderId =
      this.config.get<string>('DEFAULT_PROVIDER_ID')?.trim() ||
      'default-provider';
    this.services = this.parseServices(
      this.config.get<string>('CLINIC_SERVICES_JSON'),
    );
  }

  getServiceNames(): string[] {
    return Object.keys(this.services);
  }

  getDuration(serviceType: string): number {
    return this.services[serviceType] ?? this.slotStepMinutes;
  }

  formatOpenDaysLabel(): string {
    const openDays = DAY_NAMES.filter((_, idx) => !this.closedDays.includes(idx));
    if (openDays.length === 0) return 'Closed';
    if (
      openDays.length === 5 &&
      !this.closedDays.includes(1) &&
      !this.closedDays.includes(5) &&
      this.closedDays.includes(0) &&
      this.closedDays.includes(6)
    ) {
      return 'Monday - Friday';
    }
    return openDays.join(', ');
  }

  formatHourLabel(hour: number): string {
    const h12 = hour % 12 === 0 ? 12 : hour % 12;
    const ampm = hour < 12 ? 'AM' : 'PM';
    return `${h12}:00 ${ampm}`;
  }

  private parseIntEnv(
    key: string,
    fallback: number,
    min: number,
    max: number,
  ): number {
    const raw = this.config.get<string>(key);
    if (!raw) return fallback;
    const parsed = Number(raw);
    if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
      this.logger.warn(`Invalid ${key}="${raw}"; using ${fallback}`);
      return fallback;
    }
    return parsed;
  }

  private parseClosedDays(raw?: string): number[] {
    if (!raw || !raw.trim()) return [0, 6];
    const parsed = raw
      .split(',')
      .map((s) => Number(s.trim()))
      .filter((n) => Number.isInteger(n) && n >= 0 && n <= 6);
    return parsed;
  }

  private parseServices(raw?: string): Record<string, number> {
    if (!raw || !raw.trim()) return { ...DEFAULT_SERVICES };
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const clean: Record<string, number> = {};
        for (const [k, v] of Object.entries(parsed)) {
          if (typeof v === 'number' && Number.isFinite(v) && v >= 5 && v <= 480) {
            clean[k] = Math.round(v);
          }
        }
        if (Object.keys(clean).length > 0) {
          return clean;
        }
      }
    } catch (err) {
      this.logger.warn(
        `Failed to parse CLINIC_SERVICES_JSON (${(err as Error).message}); using defaults`,
      );
    }
    return { ...DEFAULT_SERVICES };
  }
}
