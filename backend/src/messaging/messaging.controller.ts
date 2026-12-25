import {
  Controller,
  Post,
  Body,
  HttpException,
  HttpStatus,
  Logger,
  UsePipes,
  ValidationPipe,
  Headers,
  Req,
  UnauthorizedException,
} from '@nestjs/common';
import {
  ApiTags,
  ApiOperation,
  ApiResponse,
  ApiProperty,
} from '@nestjs/swagger';
import {
  IsString,
  IsNotEmpty,
  IsOptional,
  IsEnum,
  Length,
} from 'class-validator';
import { Transform } from 'class-transformer';
import { ConfigService } from '@nestjs/config';
import { Request } from 'express';
import { AgentService } from '../agent/agent.service';

export class IncomingMessageDto {
  @ApiProperty({
    description: 'Unique identifier (Phone number or Session ID)',
    example: '+14155551234',
  })
  @IsString()
  @IsNotEmpty()
  @Length(1, 128)
  @Transform(({ value }) => value?.trim())
  userId: string;

  @ApiProperty({
    description: 'The user natural language message',
    example: 'I need to book an appointment',
  })
  @IsString()
  @IsNotEmpty()
  @Length(1, 1000, { message: 'Message must be between 1 and 1000 characters' })
  @Transform(({ value }) => value?.trim())
  message: string;

  @ApiProperty({
    description: 'Source channel',
    enum: ['SMS', 'WEB', 'VOICE'],
    default: 'WEB',
    required: false,
  })
  @IsOptional()
  @IsEnum(['SMS', 'WEB', 'VOICE'])
  channel?: 'SMS' | 'WEB' | 'VOICE';
}

class ChatResponseDto {
  @ApiProperty()
  status: string;

  @ApiProperty()
  reply: string;

  @ApiProperty()
  timestamp: string;
}

@ApiTags('Messaging')
@Controller('messaging')
export class MessagingController {
  private readonly logger = new Logger(MessagingController.name);
  private readonly rateWindowMs = 60_000;
  private readonly maxReqPerWindow = 30;
  private readonly requestCounts = new Map<string, number[]>();

  constructor(
    private readonly agentService: AgentService,
    private readonly config: ConfigService,
  ) {}

  @Post('chat')
  @ApiOperation({ summary: 'Process a message via the AI Agent' })
  @ApiResponse({
    status: 201,
    description: 'Message processed successfully',
    type: ChatResponseDto,
  })
  @ApiResponse({ status: 400, description: 'Invalid input data' })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  @ApiResponse({ status: 429, description: 'Too many requests' })
  @ApiResponse({ status: 500, description: 'Internal AI processing failed' })
  @UsePipes(new ValidationPipe({ transform: true, whitelist: true }))
  async handleMessage(
    @Body() payload: IncomingMessageDto,
    @Req() req: Request,
    @Headers('x-api-key') apiKey?: string,
  ): Promise<ChatResponseDto> {
    const expectedKey = this.config.get<string>('API_KEY')?.trim();
    if (expectedKey && apiKey !== expectedKey) {
      throw new UnauthorizedException('Invalid API key');
    }

    const rateKey = `${req.ip || 'unknown'}:${payload.userId}`;
    if (!this.allowRequest(rateKey)) {
      throw new HttpException(
        { status: 'error', message: 'Rate limit exceeded. Please wait a minute.' },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    const startTime = Date.now();
    this.logger.log({
      event: 'HTTP_MESSAGE_RECEIVED',
      channel: payload.channel || 'WEB',
      charCount: payload.message.length,
    });

    try {
      const response = await this.agentService.handleMessage(
        payload.userId,
        payload.message,
        payload.channel || 'WEB',
      );

      this.logger.log({
        event: 'HTTP_MESSAGE_PROCESSED',
        duration_ms: Date.now() - startTime,
      });

      return {
        status: 'success',
        reply: response,
        timestamp: new Date().toISOString(),
      };
    } catch (error) {
      this.logger.error({
        event: 'HTTP_MESSAGE_FAILED',
        error: (error as Error).message,
      });

      throw new HttpException(
        {
          status: 'error',
          message:
            'Unable to process your request at this time. Please try again later.',
        },
        HttpStatus.INTERNAL_SERVER_ERROR,
      );
    }
  }

  private allowRequest(key: string): boolean {
    const now = Date.now();
    const recent = (this.requestCounts.get(key) || []).filter(
      (ts) => now - ts < this.rateWindowMs,
    );
    if (recent.length >= this.maxReqPerWindow) {
      this.requestCounts.set(key, recent);
      return false;
    }
    recent.push(now);
    this.requestCounts.set(key, recent);
    return true;
  }
}
