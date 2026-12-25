import {
  Injectable,
  Logger,
  BadRequestException,
  ConflictException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { randomUUID } from 'crypto';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../common/prisma/prisma.service';
import { EmailService } from '../common/email/email.service';
import { ClinicConfigService } from '../config/clinic.config';
import {
  formatInClinicTimeZone,
  getClinicDayBounds,
  makeClinicDateTime,
} from '../common/time/clinic-time';
import { google, calendar_v3 } from 'googleapis';
import { addMinutes, isBefore, areIntervalsOverlapping } from 'date-fns';

export enum AppointmentStatus {
  SCHEDULED = 'SCHEDULED',
  CONFIRMED = 'CONFIRMED',
  CANCELLED = 'CANCELLED',
  COMPLETED = 'COMPLETED',
}

export interface CreateAppointmentData {
  patientId: string;
  patientName: string;
  patientEmail: string;
  patientPhone: string;
  providerId?: string;
  startTime: Date;
  serviceType: string;
  idempotencyKey?: string;
}

@Injectable()
export class SchedulingService {
  private calendar: calendar_v3.Calendar | null = null;
  private calendarId = '';
  private gcalEnabled = false;
  private readonly logger = new Logger(SchedulingService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
    private readonly emailService: EmailService,
    private readonly clinicConfig: ClinicConfigService,
  ) {
    this.initGoogleCalendar();
  }

  private initGoogleCalendar() {
    const clientEmail = this.config.get<string>('GOOGLE_CLIENT_EMAIL')?.trim();
    const privateKey = this.config
      .get<string>('GOOGLE_PRIVATE_KEY')
      ?.replace(/\\n/g, '\n')
      .trim();
    const calendarId = this.config.get<string>('CLINIC_CALENDAR_ID')?.trim();

    if (!clientEmail || !privateKey || !calendarId) {
      this.gcalEnabled = false;
      this.logger.warn(
        'Google Calendar credentials not configured; running in database-only scheduling mode.',
      );
      return;
    }

    try {
      const auth = new google.auth.JWT({
        email: clientEmail,
        key: privateKey,
        scopes: ['https://www.googleapis.com/auth/calendar'],
      });
      this.calendar = google.calendar({ version: 'v3', auth });
      this.calendarId = calendarId;
      this.gcalEnabled = true;
      this.logger.log({
        event: 'GCAL_INITIALIZED',
        calendarId: this.calendarId,
      });
    } catch (error) {
      this.gcalEnabled = false;
      this.logger.error({
        event: 'GCAL_INIT_FAILED',
        error: (error as Error).message,
      });
    }
  }

  async getAvailability(
    dateStr: string,
    providerId: string = this.clinicConfig.defaultProviderId,
    serviceType?: string,
  ): Promise<string[]> {
    const startTime = Date.now();
    const tz = this.clinicConfig.timezone;

    this.logger.log({
      event: 'AVAILABILITY_CHECK_START',
      providerId,
      date: dateStr,
      serviceType: serviceType || 'default',
    });

    let dayBounds: { start: Date; end: Date; dayOfWeek: number };
    try {
      dayBounds = getClinicDayBounds(dateStr, tz);
    } catch {
      this.logger.warn({ event: 'INVALID_DATE', dateStr });
      return [];
    }

    if (this.clinicConfig.closedDays.includes(dayBounds.dayOfWeek)) {
      this.logger.log({
        event: 'AVAILABILITY_CLOSED_DAY',
        date: dateStr,
        dayOfWeek: dayBounds.dayOfWeek,
      });
      return [];
    }

    const requiredDuration = serviceType
      ? this.getDuration(serviceType)
      : this.clinicConfig.slotStepMinutes;

    const gCalBusySlots = this.gcalEnabled
      ? await this.fetchBusySlots(dayBounds.start, dayBounds.end)
      : [];

    const dbBusySlots = await this.prisma.appointment.findMany({
      where: {
        providerId,
        status: {
          in: [AppointmentStatus.CONFIRMED, AppointmentStatus.SCHEDULED],
        },
        startTime: { lt: dayBounds.end },
        endTime: { gt: dayBounds.start },
      },
      select: { startTime: true, endTime: true },
    });

    const allBusySlots = [
      ...gCalBusySlots,
      ...dbBusySlots.map((appt) => ({
        start: appt.startTime,
        end: appt.endTime,
      })),
    ];

    const availableSlots: string[] = [];
    let currentSlot = makeClinicDateTime(
      dateStr,
      this.clinicConfig.openHour,
      0,
      tz,
    );
    const clinicClose = makeClinicDateTime(
      dateStr,
      this.clinicConfig.closeHour,
      0,
      tz,
    );
    const now = new Date();

    while (
      addMinutes(currentSlot, requiredDuration).getTime() <=
      clinicClose.getTime()
    ) {
      const slotEnd = addMinutes(currentSlot, requiredDuration);

      if (!isBefore(currentSlot, now)) {
        const isBusy = allBusySlots.some((busy) =>
          areIntervalsOverlapping(
            { start: currentSlot, end: slotEnd },
            { start: busy.start, end: busy.end },
          ),
        );

        if (!isBusy) {
          availableSlots.push(formatInClinicTimeZone(currentSlot, tz).isoWithOffset);
        }
      }

      currentSlot = addMinutes(currentSlot, this.clinicConfig.slotStepMinutes);
    }

    this.logger.log({
      event: 'AVAILABILITY_CHECK_COMPLETE',
      date: dateStr,
      slotsFound: availableSlots.length,
      duration_ms: Date.now() - startTime,
    });

    return availableSlots;
  }

  async createAppointment(data: CreateAppointmentData) {
    const startTimeMs = Date.now();
    const tz = this.clinicConfig.timezone;
    const providerId = data.providerId || this.clinicConfig.defaultProviderId;
    const duration = this.getDuration(data.serviceType);
    const endTime = addMinutes(data.startTime, duration);
    const finalIdempotencyKey = data.idempotencyKey || randomUUID();

    this.logger.log({
      event: 'BOOKING_ATTEMPT',
      patientId: data.patientId,
      requestedTime: data.startTime.toISOString(),
      service: data.serviceType,
      providerId,
    });

    if (data.idempotencyKey) {
      const existing = await this.prisma.appointment.findFirst({
        where: {
          idempotencyKey: data.idempotencyKey,
          status: { not: AppointmentStatus.CANCELLED },
        },
      });
      if (existing) {
        this.logger.log({
          event: 'BOOKING_IDEMPOTENT_RETURN',
          appointmentId: existing.id,
        });
        return existing;
      }
    }

    if (isBefore(data.startTime, new Date())) {
      throw new ConflictException('Cannot book an appointment in the past.');
    }

    const { dateStr } = formatInClinicTimeZone(data.startTime, tz);
    const { dayOfWeek } = getClinicDayBounds(dateStr, tz);

    if (this.clinicConfig.closedDays.includes(dayOfWeek)) {
      throw new ConflictException('The clinic is closed on that day.');
    }

    const clinicOpen = makeClinicDateTime(
      dateStr,
      this.clinicConfig.openHour,
      0,
      tz,
    );
    const clinicClose = makeClinicDateTime(
      dateStr,
      this.clinicConfig.closeHour,
      0,
      tz,
    );

    if (
      data.startTime.getTime() < clinicOpen.getTime() ||
      endTime.getTime() > clinicClose.getTime()
    ) {
      throw new ConflictException(
        `Requested time (${duration} min) falls outside clinic hours (${this.clinicConfig.formatHourLabel(this.clinicConfig.openHour)} - ${this.clinicConfig.formatHourLabel(this.clinicConfig.closeHour)}).`,
      );
    }

    if (this.gcalEnabled) {
      const hasGCalConflict = await this.checkGoogleCalendarConflict(
        data.startTime,
        endTime,
      );
      if (hasGCalConflict) {
        this.logger.warn({
          event: 'BOOKING_BLOCKED_GCAL_CONFLICT',
          patientId: data.patientId,
          time: data.startTime.toISOString(),
        });
        throw new ConflictException(
          'This time slot is already booked in the calendar. Please choose a different time.',
        );
      }
    }

    const appointment = await this.prisma.$transaction(
      async (tx) => {
        const existing = await tx.appointment.findFirst({
          where: {
            idempotencyKey: finalIdempotencyKey,
            status: { not: AppointmentStatus.CANCELLED },
          },
        });
        if (existing) {
          return existing;
        }

        const conflict = await tx.appointment.findFirst({
          where: {
            providerId,
            status: {
              in: [AppointmentStatus.CONFIRMED, AppointmentStatus.SCHEDULED],
            },
            AND: [
              { startTime: { lt: endTime } },
              { endTime: { gt: data.startTime } },
            ],
          },
        });

        if (conflict) {
          throw new ConflictException('Slot taken (DB Conflict)');
        }

        const newAppointment = await tx.appointment.create({
          data: {
            patient: { connect: { id: data.patientId } },
            providerId,
            startTime: data.startTime,
            endTime,
            serviceType: data.serviceType,
            status: AppointmentStatus.CONFIRMED,
            idempotencyKey: finalIdempotencyKey,
            googleEventId: null,
          },
        });

        await tx.auditLog.create({
          data: {
            action: 'CREATE_APPT',
            patient: { connect: { id: data.patientId } },
            metadata: {
              appointmentId: newAppointment.id,
              time: data.startTime.toISOString(),
              service: data.serviceType,
              durationMinutes: duration,
            },
          },
        });

        return newAppointment;
      },
      {
        isolationLevel: 'Serializable',
        timeout: 10000,
      },
    );

    let googleEventId: string | null = null;

    if (this.gcalEnabled && this.calendar) {
      try {
        const gCalRes = await this.calendar.events.insert({
          calendarId: this.calendarId,
          sendUpdates: 'none',
          requestBody: {
            summary: `${data.serviceType} - ${data.patientName}`,
            description: [
              `Patient: ${data.patientName}`,
              `Email: ${data.patientEmail}`,
              `Phone: ${data.patientPhone}`,
              `Service: ${data.serviceType} (${duration} min)`,
            ].join('\n'),
            location: this.clinicConfig.address,
            start: { dateTime: data.startTime.toISOString() },
            end: { dateTime: endTime.toISOString() },
          },
        });

        googleEventId = gCalRes.data.id || null;

        await this.prisma.appointment.update({
          where: { id: appointment.id },
          data: { googleEventId },
        });
      } catch (error) {
        this.logger.error({
          event: 'GCAL_EVENT_CREATE_FAILED',
          appointmentId: appointment.id,
          error: (error as Error).message,
        });
        this.emailService
          .sendStaffHandoff({
            patientId: data.patientId,
            patientName: data.patientName,
            patientEmail: data.patientEmail,
            patientPhone: data.patientPhone,
            reason: 'Google Calendar Sync Failed After Booking',
            summary: `Booking ${appointment.id} confirmed in DB for ${data.serviceType} on ${data.startTime.toISOString()}, but Google Calendar insert failed: ${(error as Error).message}`,
          })
          .catch(() => undefined);
      }
    }

    if (data.patientEmail) {
      const { timeStr } = formatInClinicTimeZone(data.startTime, tz);
      this.emailService
        .sendAppointmentConfirmation(
          data.patientEmail,
          data.patientName,
          data.startTime,
          timeStr,
          data.serviceType,
          duration,
        )
        .catch((err) => {
          this.logger.error({
            event: 'EMAIL_SEND_FAILED',
            appointmentId: appointment.id,
            error: (err as Error).message,
          });
        });
    }

    this.logger.log({
      event: 'BOOKING_SUCCESS',
      appointmentId: appointment.id,
      patientId: data.patientId,
      time: data.startTime.toISOString(),
      service: data.serviceType,
      googleEventId,
      duration_ms: Date.now() - startTimeMs,
    });

    return appointment;
  }

  async cancelAppointment(
    appointmentId: string,
    notifyPatient?: { email?: string; name?: string },
  ) {
    const startTime = Date.now();

    this.logger.log({
      event: 'CANCEL_ATTEMPT',
      appointmentId,
    });

    try {
      const appt = await this.prisma.appointment.findUnique({
        where: { id: appointmentId },
      });

      if (!appt) {
        throw new BadRequestException('Appointment not found');
      }

      if (appt.status === AppointmentStatus.CANCELLED) {
        this.logger.warn({
          event: 'CANCEL_ALREADY_CANCELLED',
          appointmentId,
        });
        return appt;
      }

      if (this.gcalEnabled && this.calendar && appt.googleEventId) {
        try {
          await this.calendar.events.delete({
            calendarId: this.calendarId,
            eventId: appt.googleEventId,
          });
        } catch (error) {
          this.logger.warn({
            event: 'GCAL_DELETE_FAILED',
            appointmentId,
            googleEventId: appt.googleEventId,
            error: (error as Error).message,
          });
        }
      }

      const updated = await this.prisma.$transaction(async (tx) => {
        const cancelled = await tx.appointment.update({
          where: { id: appointmentId },
          data: { status: AppointmentStatus.CANCELLED },
        });

        await tx.auditLog.create({
          data: {
            action: 'CANCEL_APPT',
            patientId: appt.patientId,
            metadata: {
              appointmentId,
              cancelledAt: new Date().toISOString(),
            },
          },
        });

        return cancelled;
      });

      if (notifyPatient?.email) {
        this.emailService
          .sendAppointmentCancellation(
            notifyPatient.email,
            notifyPatient.name || 'Valued Patient',
            appt.startTime,
            appt.serviceType,
          )
          .catch(() => undefined);
      }

      this.logger.log({
        event: 'CANCEL_SUCCESS',
        appointmentId,
        duration_ms: Date.now() - startTime,
      });

      return updated;
    } catch (error) {
      this.logger.error({
        event: 'CANCEL_FAILED',
        appointmentId,
        error: (error as Error).message,
        duration_ms: Date.now() - startTime,
      });
      throw error;
    }
  }

  private async fetchBusySlots(start: Date, end: Date) {
    if (!this.calendar) {
      return [];
    }

    let timeoutHandle: NodeJS.Timeout | undefined;
    try {
      const res = await Promise.race([
        this.calendar.events.list({
          calendarId: this.calendarId,
          timeMin: start.toISOString(),
          timeMax: end.toISOString(),
          singleEvents: true,
        }),
        new Promise<never>((_, reject) => {
          timeoutHandle = setTimeout(
            () => reject(new Error('GCal API Timeout')),
            5000,
          );
        }),
      ]);

      return (res.data.items || [])
        .filter((item) => item.status !== 'cancelled')
        .map((item) => ({
          start: new Date(item.start?.dateTime || item.start?.date || start),
          end: new Date(item.end?.dateTime || item.end?.date || end),
        }));
    } catch (error) {
      this.logger.error({
        event: 'GCAL_FETCH_FAILED',
        error: (error as Error).message,
      });
      throw new ServiceUnavailableException(
        'Calendar service is temporarily unavailable. Please try again or request a staff callback.',
      );
    } finally {
      if (timeoutHandle) clearTimeout(timeoutHandle);
    }
  }

  private async checkGoogleCalendarConflict(
    start: Date,
    end: Date,
  ): Promise<boolean> {
    const events = await this.fetchBusySlots(start, end);

    const hasConflict = events.some((event) =>
      areIntervalsOverlapping(
        { start, end },
        { start: event.start, end: event.end },
      ),
    );

    if (hasConflict) {
      this.logger.warn({
        event: 'GCAL_CONFLICT_DETECTED',
        start: start.toISOString(),
        end: end.toISOString(),
      });
    }

    return hasConflict;
  }

  getDuration(serviceType: string): number {
    return this.clinicConfig.getDuration(serviceType);
  }
}
