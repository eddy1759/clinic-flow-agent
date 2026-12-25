import { ConfigService } from '@nestjs/config';
import { AgentService } from './agent.service';
import { ClinicConfigService } from '../config/clinic.config';

function makeConfig(): ConfigService {
  const values: Record<string, string> = {
    OPENAI_API_KEY: 'sk-test',
    OPENAI_MODEL: 'gpt-4o',
    CLINIC_NAME: 'Austin Med Spa',
    ASSISTANT_NAME: 'Maya',
    CLINIC_TIMEZONE: 'America/Chicago',
    CLINIC_PHONE: '(512) 555-0100',
  };
  return {
    get: jest.fn((key: string) => values[key]),
  } as unknown as ConfigService;
}

describe('AgentService', () => {
  let prisma: any;
  let security: any;
  let scheduling: any;
  let emailService: any;
  let clinicConfig: ClinicConfigService;

  beforeEach(() => {
    const cfg = makeConfig();
    clinicConfig = new ClinicConfigService(cfg);

    prisma = {
      patient: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'patient-1',
          encryptedName: 'enc:Jane Doe',
          encryptedEmail: 'enc:jane@example.com',
          encryptedPhone: 'enc:+15125550100',
        }),
        create: jest.fn(),
        update: jest.fn().mockResolvedValue({}),
      },
      conversation: {
        findFirst: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockResolvedValue({}),
        update: jest.fn().mockResolvedValue({}),
      },
      appointment: {
        findMany: jest.fn().mockResolvedValue([]),
        findFirst: jest.fn(),
      },
      auditLog: {
        create: jest.fn().mockResolvedValue({ id: 'audit-1' }),
      },
    };

    security = {
      hashPhone: jest.fn(() => 'hash-1'),
      encrypt: jest.fn((v: string) => `enc:${v}`),
      decrypt: jest.fn((v: string) => v.replace(/^enc:/, '')),
    };

    scheduling = {
      getAvailability: jest
        .fn()
        .mockResolvedValue(['2030-01-07T09:00:00-06:00']),
      createAppointment: jest.fn().mockResolvedValue({
        id: 'appt-1',
        status: 'CONFIRMED',
      }),
      cancelAppointment: jest.fn().mockResolvedValue({
        id: 'appt-1',
        status: 'CANCELLED',
      }),
    };

    emailService = {
      sendStaffHandoff: jest.fn().mockResolvedValue(true),
    };
  });

  it('accepts Follow Up service and executes chained multi-turn tool calls', async () => {
    const cfg = makeConfig();
    const agent = new AgentService(
      cfg,
      prisma,
      security,
      scheduling,
      emailService,
      clinicConfig,
    );

    const createMock = jest
      .fn()
      // Round 1: update_patient_info
      .mockResolvedValueOnce({
        choices: [
          {
            message: {
              role: 'assistant',
              tool_calls: [
                {
                  id: 'call-1',
                  type: 'function',
                  function: {
                    name: 'update_patient_info',
                    arguments: JSON.stringify({
                      name: 'Jane Doe',
                      email: 'jane@example.com',
                    }),
                  },
                },
              ],
            },
          },
        ],
      })
      // Round 2: book_appointment (Follow Up)
      .mockResolvedValueOnce({
        choices: [
          {
            message: {
              role: 'assistant',
              tool_calls: [
                {
                  id: 'call-2',
                  type: 'function',
                  function: {
                    name: 'book_appointment',
                    arguments: JSON.stringify({
                      datetime: '2030-01-07T09:00:00',
                      serviceType: 'Follow Up',
                    }),
                  },
                },
              ],
            },
          },
        ],
      })
      // Round 3: final user message
      .mockResolvedValueOnce({
        choices: [
          {
            message: {
              role: 'assistant',
              content: 'Booked your Follow Up for 9:00 AM!',
            },
          },
        ],
      });

    (agent as any).openai = {
      chat: { completions: { create: createMock } },
    };

    const reply = await agent.handleMessage(
      'session-1',
      'My name is Jane Doe, jane@example.com, please book Follow Up at 9am.',
      'WEB',
    );

    expect(reply).toContain('Booked your Follow Up');
    expect(createMock).toHaveBeenCalledTimes(3);
    expect(scheduling.createAppointment).toHaveBeenCalledWith(
      expect.objectContaining({
        serviceType: 'Follow Up',
        startTime: new Date('2030-01-07T15:00:00.000Z'), // 09:00 CST -> 15:00 UTC
      }),
    );
  });

  it('escalates via request_human_handoff and writes an AuditLog entry', async () => {
    const cfg = makeConfig();
    const agent = new AgentService(
      cfg,
      prisma,
      security,
      scheduling,
      emailService,
      clinicConfig,
    );

    const createMock = jest
      .fn()
      .mockResolvedValueOnce({
        choices: [
          {
            message: {
              role: 'assistant',
              tool_calls: [
                {
                  id: 'call-handoff',
                  type: 'function',
                  function: {
                    name: 'request_human_handoff',
                    arguments: JSON.stringify({
                      reason: 'Staff callback requested',
                      summary: 'Patient wants pricing for custom package',
                      preferredCallbackTime: 'Tomorrow morning',
                    }),
                  },
                },
              ],
            },
          },
        ],
      })
      .mockResolvedValueOnce({
        choices: [
          {
            message: {
              role: 'assistant',
              content: 'I have sent your details to our front desk team.',
            },
          },
        ],
      });

    (agent as any).openai = {
      chat: { completions: { create: createMock } },
    };

    const reply = await agent.handleMessage(
      'session-1',
      'Can a staff member call me back tomorrow morning?',
      'WEB',
    );

    expect(reply).toContain('front desk');
    expect(emailService.sendStaffHandoff).toHaveBeenCalledWith(
      expect.objectContaining({
        patientId: 'patient-1',
        patientName: 'Jane Doe',
        patientEmail: 'jane@example.com',
        reason: 'Staff callback requested',
      }),
    );
    expect(prisma.auditLog.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          action: 'HUMAN_HANDOFF',
        }),
      }),
    );
  });

  it('includes clinic-configured services without Follow Up typo in tool definitions', () => {
    const cfg = makeConfig();
    const agent = new AgentService(
      cfg,
      prisma,
      security,
      scheduling,
      emailService,
      clinicConfig,
    );

    const tools = (agent as any).getToolDefinitions();
    const bookTool = tools.find((t: any) => t.function.name === 'book_appointment');
    const enumList: string[] = bookTool.function.parameters.properties.serviceType.enum;

    expect(enumList).toContain('Follow Up');
    expect(enumList).not.toContain('Folllow Up');
  });
});
