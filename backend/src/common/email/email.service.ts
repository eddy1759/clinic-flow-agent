import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as nodemailer from 'nodemailer';
import { Options } from 'nodemailer/lib/smtp-transport';
import { ClinicConfigService } from '../../config/clinic.config';
import { formatInClinicTimeZone } from '../time/clinic-time';

export interface StaffHandoffPayload {
  patientId: string;
  patientName?: string;
  patientEmail?: string;
  patientPhone?: string;
  reason: string;
  summary: string;
  preferredCallbackTime?: string;
}

@Injectable()
export class EmailService {
  private transporter: nodemailer.Transporter | null = null;
  private readonly logger = new Logger(EmailService.name);

  constructor(
    private readonly config: ConfigService,
    private readonly clinicConfig: ClinicConfigService,
  ) {
    const host = this.config.get<string>('SMTP_HOST')?.trim();
    const user = this.config.get<string>('SMTP_USER')?.trim();
    const pass = this.config.get<string>('SMTP_PASS')?.trim();
    const port = Number(this.config.get<string>('SMTP_PORT') || '465');

    if (!host || !user || !pass) {
      this.logger.warn(
        'SMTP credentials not fully configured; email notifications are disabled (demo mode).',
      );
      return;
    }

    const allowSelfSigned =
      this.config.get<string>('SMTP_ALLOW_SELF_SIGNED') === 'true';

    this.transporter = nodemailer.createTransport({
      host,
      port,
      secure: port === 465,
      auth: { user, pass },
      tls: {
        rejectUnauthorized: !allowSelfSigned,
      },
      family: 4,
    } as Options);
  }

  async sendAppointmentConfirmation(
    to: string,
    name: string,
    rawDate: Date,
    time: string,
    service: string,
    durationMinutes = 30,
  ): Promise<boolean> {
    if (!this.transporter) {
      this.logger.warn('Skipping confirmation email: SMTP not configured');
      return false;
    }

    const dateObj = new Date(rawDate);
    const { fullDate } = formatInClinicTimeZone(
      dateObj,
      this.clinicConfig.timezone,
    );

    const startUTC = this.toIcsUtc(dateObj);
    const endObj = new Date(dateObj.getTime() + durationMinutes * 60 * 1000);
    const endUTC = this.toIcsUtc(endObj);
    const now = this.toIcsUtc(new Date());

    const safeService = this.sanitizeIcsText(service);
    const safeName = this.sanitizeIcsText(name);
    const safeClinic = this.sanitizeIcsText(this.clinicConfig.clinicName);
    const safeAddress = this.sanitizeIcsText(this.clinicConfig.address);
    const organizerEmail =
      this.config.get<string>('SMTP_USER')?.trim() ||
      this.config.get<string>('SMTP_FROM')?.trim() ||
      'noreply@clinic.local';

    const icsContent = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      `PRODID:-//${safeClinic}//Appointment System//EN`,
      'CALSCALE:GREGORIAN',
      'METHOD:REQUEST',
      'BEGIN:VEVENT',
      `UID:${Date.now()}-${Math.random().toString(36).slice(2, 8)}@clinicflow`,
      `DTSTAMP:${now}`,
      `DTSTART:${startUTC}`,
      `DTEND:${endUTC}`,
      `SUMMARY:${safeService} - ${safeClinic}`,
      `DESCRIPTION:Appointment for ${safeName} (${safeService}, ${durationMinutes} min).`,
      `LOCATION:${safeAddress}`,
      'STATUS:CONFIRMED',
      `ORGANIZER;CN=${safeClinic}:mailto:${organizerEmail}`,
      `ATTENDEE;RSVP=TRUE:mailto:${to}`,
      'END:VEVENT',
      'END:VCALENDAR',
    ].join('\r\n');

    try {
      await this.transporter.sendMail({
        from: this.config.get<string>('SMTP_FROM') || organizerEmail,
        to,
        subject: `Appointment Confirmed: ${service} at ${this.clinicConfig.clinicName}`,
        html: `
          <div style="font-family: Arial, sans-serif; color: #333; max-width: 600px;">
            <h2 style="color: #059669;">Appointment Confirmed</h2>
            <p>Dear <strong>${this.escapeHtml(name)}</strong>,</p>
            <p>Your appointment at <strong>${this.escapeHtml(this.clinicConfig.clinicName)}</strong> has been booked.</p>
            <div style="background: #f3f4f6; padding: 15px; border-radius: 8px; margin: 20px 0;">
              <p><strong>Service:</strong> ${this.escapeHtml(service)} (${durationMinutes} min)</p>
              <p><strong>Date:</strong> ${this.escapeHtml(fullDate)}</p>
              <p><strong>Time:</strong> ${this.escapeHtml(time)} (${this.escapeHtml(this.clinicConfig.timezone)})</p>
              <p><strong>Location:</strong> ${this.escapeHtml(this.clinicConfig.address)}</p>
            </div>
            <p>A calendar invitation is attached. Please accept it to add it to your calendar.</p>
            <p>Need to make changes? Reply to this email or call ${this.escapeHtml(this.clinicConfig.phone)}.</p>
            <p>Best regards,<br/>${this.escapeHtml(this.clinicConfig.clinicName)}</p>
          </div>
        `,
        alternatives: [
          {
            contentType: 'text/calendar; method=REQUEST',
            content: icsContent,
          },
        ],
        attachments: [
          {
            filename: 'invite.ics',
            content: icsContent,
            contentType: 'text/calendar',
          },
        ],
      });
      this.logger.log('Confirmation email + .ics invite sent');
      return true;
    } catch (error) {
      this.logger.error(
        `Failed to send confirmation email: ${(error as Error).message}`,
      );
      return false;
    }
  }

  async sendAppointmentCancellation(
    to: string,
    name: string,
    rawDate: Date,
    service: string,
  ): Promise<boolean> {
    if (!this.transporter) {
      this.logger.warn('Skipping cancellation email: SMTP not configured');
      return false;
    }

    const { fullDate, timeStr } = formatInClinicTimeZone(
      new Date(rawDate),
      this.clinicConfig.timezone,
    );

    try {
      await this.transporter.sendMail({
        from:
          this.config.get<string>('SMTP_FROM') ||
          this.config.get<string>('SMTP_USER'),
        to,
        subject: `Appointment Cancelled: ${service} at ${this.clinicConfig.clinicName}`,
        html: `
          <div style="font-family: Arial, sans-serif; color: #333; max-width: 600px;">
            <h2 style="color: #dc2626;">Appointment Cancelled</h2>
            <p>Dear <strong>${this.escapeHtml(name)}</strong>,</p>
            <p>Your <strong>${this.escapeHtml(service)}</strong> appointment scheduled for <strong>${this.escapeHtml(fullDate)} at ${this.escapeHtml(timeStr)}</strong> (${this.escapeHtml(this.clinicConfig.timezone)}) has been cancelled.</p>
            <p>If you would like to book a new time, feel free to chat with us anytime or call ${this.escapeHtml(this.clinicConfig.phone)}.</p>
            <p>Best regards,<br/>${this.escapeHtml(this.clinicConfig.clinicName)}</p>
          </div>
        `,
      });
      this.logger.log('Cancellation email sent');
      return true;
    } catch (error) {
      this.logger.error(
        `Failed to send cancellation email: ${(error as Error).message}`,
      );
      return false;
    }
  }

  async sendStaffHandoff(payload: StaffHandoffPayload): Promise<boolean> {
    const to = this.clinicConfig.staffHandoffEmail;
    if (!to || !this.transporter) {
      this.logger.warn({
        event: 'STAFF_HANDOFF_SKIPPED_NO_SMTP',
        patientId: payload.patientId,
        reason: payload.reason,
      });
      return false;
    }

    try {
      await this.transporter.sendMail({
        from:
          this.config.get<string>('SMTP_FROM') ||
          this.config.get<string>('SMTP_USER'),
        to,
        subject: `[Action Required] Patient Handoff — ${this.clinicConfig.clinicName}`,
        html: `
          <div style="font-family: Arial, sans-serif; color: #1f2937; max-width: 600px;">
            <h2 style="color: #d97706;">Patient Follow-Up Requested</h2>
            <p><strong>Reason:</strong> ${this.escapeHtml(payload.reason)}</p>
            <div style="background: #f9fafb; border: 1px solid #e5e7eb; padding: 14px; border-radius: 8px; margin: 16px 0;">
              <p><strong>Patient Name:</strong> ${this.escapeHtml(payload.patientName || 'Not provided')}</p>
              <p><strong>Email:</strong> ${this.escapeHtml(payload.patientEmail || 'Not provided')}</p>
              <p><strong>Phone / Session:</strong> ${this.escapeHtml(payload.patientPhone || 'Not provided')}</p>
              <p><strong>Preferred Callback:</strong> ${this.escapeHtml(payload.preferredCallbackTime || 'ASAP')}</p>
              <p><strong>Summary:</strong> ${this.escapeHtml(payload.summary)}</p>
            </div>
            <p style="font-size: 12px; color: #6b7280;">Patient ID: ${this.escapeHtml(payload.patientId)}</p>
          </div>
        `,
      });
      this.logger.log({
        event: 'STAFF_HANDOFF_EMAIL_SENT',
        patientId: payload.patientId,
      });
      return true;
    } catch (error) {
      this.logger.error({
        event: 'STAFF_HANDOFF_EMAIL_FAILED',
        patientId: payload.patientId,
        error: (error as Error).message,
      });
      return false;
    }
  }

  private toIcsUtc(d: Date): string {
    return d.toISOString().replace(/[-:]/g, '').split('.')[0] + 'Z';
  }

  private sanitizeIcsText(val: string): string {
    return (val || '').replace(/[\r\n]+/g, ' ').replace(/[,;\\]/g, '\\$&').trim();
  }

  private escapeHtml(val: string): string {
    return (val || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }
}
