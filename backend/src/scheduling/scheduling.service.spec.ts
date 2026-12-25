import {
  ConflictException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { SchedulingService, AppointmentStatus } from './scheduling.service';
import { ClinicConfigService } from '../config/clinic.config';

function makeConfig(overrides: Record<string, string> = {}): ConfigService {
  const values: Record<string, string> = {
    CLINIC_NAME: 'Austin Med Spa',
    CLINIC_TIMEZONE: 'America/Chicago',
    CLINIC_OPEN_HOUR: '9',
    CLINIC_CLOSE_HOUR: '17',
    CLINIC_SLOT_STEP_MIN: '30',
    CLINIC_CLOSED_DAYS: '0,6',
    DEFAULT_PROVIDER_ID: 'default-provider',
    ...overrides,
  };
  return {
    get: jest.fn((key: string) => values[key]),
  } as unknown as ConfigService;
}

describe('SchedulingService', () => {
  let prisma: any;
  let emailService: any;

  beforeEach(() => {
    prisma = {
      appointment: {
        findMany: jest.fn().mockResolvedValue([]),
        findFirst: jest.fn().mockResolvedValue(null),
        findUnique: jest.fn(),
        create: jest.fn().mockImplementation(async ({ data }) => ({
          id: 'appt-1',
          ...data,
        })),
        update: jest.fn().mockImplementation(async ({ data }) => ({
          id: 'appt-1',
          ...data,
        })),
      },
      auditLog: {
        create: jest.fn().mockResolvedValue({ id: 'log-1' }),
      },
      $transaction: jest.fn(async (cb: any) => cb(prisma)),
    };

    emailService = {
      sendAppointmentConfirmation: jest.fn().mockResolvedValue(true),
      sendAppointmentCancellation: jest.fn().mockResolvedValue(true),
      sendStaffHandoff: jest.fn().mockResolvedValue(true),
    };
  });

  it('returns empty availability on closed weekend days', async () => {
    const cfg = makeConfig();
    const service = new SchedulingService(
      prisma,
      cfg,
      emailService,
      new ClinicConfigService(cfg),
    );

    // 2030-01-05 is Saturday
    const slots = await service.getAvailability('2030-01-05');
    expect(slots).toEqual([]);
  });

  it('includes 16:30 slot for 30-min service and excludes it for 90-min Root Canal', async () => {
    const cfg = makeConfig();
    const service = new SchedulingService(
      prisma,
      cfg,
      emailService,
      new ClinicConfigService(cfg),
    );

    // 2030-01-07 is Monday
    const cleaningSlots = await service.getAvailability(
      '2030-01-07',
      'default-provider',
      'Dental Cleaning',
    );
    expect(cleaningSlots).toContain('2030-01-07T16:30:00-06:00');

    const rootCanalSlots = await service.getAvailability(
      '2030-01-07',
      'default-provider',
      'Root Canal',
    );
    expect(rootCanalSlots).toContain('2030-01-07T15:30:00-06:00');
    expect(rootCanalSlots).not.toContain('2030-01-07T16:00:00-06:00');
    expect(rootCanalSlots).not.toContain('2030-01-07T16:30:00-06:00');
  });

  it('rejects bookings whose duration extends past closing time', async () => {
    const cfg = makeConfig();
    const service = new SchedulingService(
      prisma,
      cfg,
      emailService,
      new ClinicConfigService(cfg),
    );

    // 16:30 CST = 22:30 UTC; Root Canal is 90 min -> ends 18:00 CST (past 17:00)
    await expect(
      service.createAppointment({
        patientId: 'p-1',
        patientName: 'Jane Doe',
        patientEmail: 'jane@example.com',
        patientPhone: '+15125550100',
        startTime: new Date('2030-01-07T22:30:00.000Z'),
        serviceType: 'Root Canal',
      }),
    ).rejects.toThrow(ConflictException);
  });

  it('passes exact service duration and local time to confirmation email', async () => {
    const cfg = makeConfig();
    const service = new SchedulingService(
      prisma,
      cfg,
      emailService,
      new ClinicConfigService(cfg),
    );

    // 10:00 CST = 16:00 UTC
    await service.createAppointment({
      patientId: 'p-1',
      patientName: 'Jane Doe',
      patientEmail: 'jane@example.com',
      patientPhone: '+15125550100',
      startTime: new Date('2030-01-07T16:00:00.000Z'),
      serviceType: 'Root Canal',
    });

    expect(emailService.sendAppointmentConfirmation).toHaveBeenCalledWith(
      'jane@example.com',
      'Jane Doe',
      new Date('2030-01-07T16:00:00.000Z'),
      '10:00 AM',
      'Root Canal',
      90,
    );
  });

  it('fails closed (ServiceUnavailableException) when Google Calendar errors', async () => {
    const cfg = makeConfig({
      GOOGLE_CLIENT_EMAIL: 'bot@project.iam.gserviceaccount.com',
      GOOGLE_PRIVATE_KEY: '-----BEGIN PRIVATE KEY-----\nfake\n-----END PRIVATE KEY-----',
      CLINIC_CALENDAR_ID: 'primary',
    });
    const service = new SchedulingService(
      prisma,
      cfg,
      emailService,
      new ClinicConfigService(cfg),
    );

    (service as any).calendar = {
      events: {
        list: jest.fn().mockRejectedValue(new Error('GCal network down')),
      },
    };

    await expect(service.getAvailability('2030-01-07')).rejects.toThrow(
      ServiceUnavailableException,
    );
  });

  it('triggers staff handoff email if GCal insert fails after DB commit', async () => {
    const cfg = makeConfig({
      GOOGLE_CLIENT_EMAIL: 'bot@project.iam.gserviceaccount.com',
      GOOGLE_PRIVATE_KEY: '-----BEGIN PRIVATE KEY-----\nfake\n-----END PRIVATE KEY-----',
      CLINIC_CALENDAR_ID: 'primary',
    });
    const service = new SchedulingService(
      prisma,
      cfg,
      emailService,
      new ClinicConfigService(cfg),
    );

    (service as any).calendar = {
      events: {
        list: jest.fn().mockResolvedValue({ data: { items: [] } }),
        insert: jest.fn().mockRejectedValue(new Error('Quota exceeded')),
      },
    };

    const appt = await service.createAppointment({
      patientId: 'p-1',
      patientName: 'Jane Doe',
      patientEmail: 'jane@example.com',
      patientPhone: '+15125550100',
      startTime: new Date('2030-01-07T16:00:00.000Z'),
      serviceType: 'Dental Cleaning',
    });

    expect(appt.status).toBe(AppointmentStatus.CONFIRMED);
    expect(emailService.sendStaffHandoff).toHaveBeenCalledWith(
      expect.objectContaining({
        patientId: 'p-1',
        reason: 'Google Calendar Sync Failed After Booking',
      }),
    );
  });
});
