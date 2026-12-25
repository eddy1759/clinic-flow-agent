import {
  Controller,
  Post,
  UploadedFile,
  UseInterceptors,
  Res,
  HttpStatus,
  Logger,
  Get,
  Param,
  Headers,
  Body,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { Response } from 'express';
import { randomUUID } from 'crypto';
import { AgentService } from '../agent/agent.service';
import { VoiceService } from './voice.service';

@Controller('voice')
export class VoiceController {
  private readonly logger = new Logger(VoiceController.name);

  constructor(
    private agent: AgentService,
    private voice: VoiceService,
  ) {}

  @Post('chat')
  @UseInterceptors(
    FileInterceptor('audio', {
      limits: { fileSize: 10 * 1024 * 1024 },
    }),
  )
  async handleVoiceChat(
    @UploadedFile() file: Express.Multer.File,
    @Res() res: Response,
    @Headers('x-session-id') sessionHeader?: string,
    @Body('userId') bodyUserId?: string,
  ) {
    if (!file) return res.status(HttpStatus.BAD_REQUEST).send('No audio file');

    const sessionId =
      sessionHeader?.trim() || bodyUserId?.trim() || `voice-${randomUUID()}`;

    try {
      const userText = await this.voice.transcribeBuffer(file.buffer);
      this.logger.log({
        event: 'VOICE_TRANSCRIBED',
        charCount: userText.length,
      });

      const aiResponse = await this.agent.handleMessage(
        sessionId,
        userText,
        'VOICE',
      );
      this.logger.log({
        event: 'VOICE_REPLIED',
        charCount: aiResponse.length,
      });

      const audioId = await this.voice.generateAudio(aiResponse);

      return res.json({
        sessionId,
        text: aiResponse,
        audioUrl: `/api/v1/voice/audio/${audioId}`,
      });
    } catch (e) {
      this.logger.error({
        event: 'VOICE_CHAT_FAILED',
        error: (e as Error).message,
      });
      return res
        .status(HttpStatus.INTERNAL_SERVER_ERROR)
        .json({ status: 'error', message: 'Unable to process voice request.' });
    }
  }

  @Get('audio/:id')
  async getAudio(@Param('id') id: string, @Res() res: Response) {
    const audioBuffer = this.voice.getAudioStream(id);

    if (!audioBuffer) {
      return res.status(HttpStatus.NOT_FOUND).send('Audio not found');
    }

    res.setHeader('Content-Type', 'audio/mpeg');
    res.setHeader('Content-Length', audioBuffer.length);
    res.send(audioBuffer);
  }
}
