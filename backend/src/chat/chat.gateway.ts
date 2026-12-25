import {
  WebSocketGateway,
  WebSocketServer,
  SubscribeMessage,
  MessageBody,
  ConnectedSocket,
  OnGatewayConnection,
  OnGatewayDisconnect,
} from '@nestjs/websockets';
import { Logger } from '@nestjs/common';
import { Server, Socket } from 'socket.io';
import { AgentService } from 'src/agent/agent.service';
import { VoiceService } from 'src/voice/voice.service';

const corsOrigins = process.env.CORS_ORIGIN
  ? process.env.CORS_ORIGIN.split(',').map((s) => s.trim())
  : '*';

@WebSocketGateway({
  cors: { origin: corsOrigins },
  namespace: 'events',
})
export class ChatGateway implements OnGatewayConnection, OnGatewayDisconnect {
  @WebSocketServer()
  server: Server;

  private readonly logger = new Logger(ChatGateway.name);
  private readonly rateWindowMs = 60_000;
  private readonly maxEventsPerWindow = 20;
  private readonly clientRequests = new Map<string, number[]>();

  constructor(
    private readonly agentService: AgentService,
    private readonly voiceService: VoiceService,
  ) {}

  handleConnection(client: Socket) {
    this.logger.log(`Client connected: ${client.id}`);
  }

  handleDisconnect(client: Socket) {
    this.clientRequests.delete(client.id);
    this.logger.log(`Client disconnected: ${client.id}`);
  }

  @SubscribeMessage('user_text')
  async handleText(
    @MessageBody() payload: { userId?: string; text?: string },
    @ConnectedSocket() client: Socket,
  ) {
    if (!this.allowRequest(client.id)) {
      client.emit('error_message', {
        message: 'Too many messages. Please wait a moment and try again.',
      });
      return;
    }

    const userId = payload?.userId?.trim();
    const text = payload?.text?.trim();

    if (!userId || userId.length > 128 || !text || text.length > 1000) {
      client.emit('error_message', {
        message: 'Invalid message payload.',
      });
      return;
    }

    this.logger.log({
      event: 'WS_TEXT_RECEIVED',
      clientId: client.id,
      charCount: text.length,
    });

    client.emit('bot_status', { status: 'thinking' });

    try {
      const responseText = await this.agentService.handleMessage(
        userId,
        text,
        'WEB',
      );

      client.emit('bot_response', {
        type: 'text',
        text: responseText,
        audioUrl: null,
      });
    } catch (error) {
      this.handleError(client, error);
    } finally {
      client.emit('bot_status', { status: 'idle' });
    }
  }

  @SubscribeMessage('user_voice')
  async handleVoice(
    @MessageBody() payload: { userId?: string; audio?: Buffer },
    @ConnectedSocket() client: Socket,
  ) {
    if (!this.allowRequest(client.id)) {
      client.emit('error_message', {
        message: 'Too many voice requests. Please wait a moment.',
      });
      return;
    }

    const userId = payload?.userId?.trim();
    if (!userId || userId.length > 128) {
      client.emit('error_message', { message: 'Invalid session ID.' });
      return;
    }

    this.logger.log({
      event: 'WS_VOICE_RECEIVED',
      clientId: client.id,
    });
    client.emit('bot_status', { status: 'transcribing' });

    try {
      if (!payload.audio || (payload.audio as any).length < 1000) {
        this.logger.warn(`Ignored short voice payload from ${client.id}`);
        client.emit('bot_status', { status: 'idle' });
        return;
      }

      const transcript = await this.voiceService.transcribeBuffer(
        Buffer.from(payload.audio),
      );

      if (this.checkHallucination(transcript)) {
        client.emit('bot_status', { status: 'idle' });
        return;
      }

      this.logger.log({
        event: 'WS_VOICE_TRANSCRIBED',
        clientId: client.id,
        charCount: transcript.length,
      });

      client.emit('user_transcript', { text: transcript });
      client.emit('bot_status', { status: 'thinking' });

      const responseText = await this.agentService.handleMessage(
        userId,
        transcript,
        'VOICE',
      );

      client.emit('bot_status', { status: 'speaking' });
      const audioId = await this.voiceService.generateAudio(responseText);

      client.emit('bot_response', {
        type: 'voice',
        text: responseText,
        audioUrl: `/api/v1/voice/audio/${audioId}`,
      });
    } catch (error) {
      this.handleError(client, error);
    } finally {
      client.emit('bot_status', { status: 'idle' });
    }
  }

  private allowRequest(clientId: string): boolean {
    const now = Date.now();
    const recent = (this.clientRequests.get(clientId) || []).filter(
      (ts) => now - ts < this.rateWindowMs,
    );
    if (recent.length >= this.maxEventsPerWindow) {
      this.clientRequests.set(clientId, recent);
      return false;
    }
    recent.push(now);
    this.clientRequests.set(clientId, recent);
    return true;
  }

  private handleError(client: Socket, error: any) {
    this.logger.error({
      event: 'WS_HANDLER_ERROR',
      clientId: client.id,
      error: error?.message || 'Unknown error',
    });
    client.emit('error_message', {
      message: 'Something went wrong processing your request.',
    });
  }

  private checkHallucination(text: string): boolean {
    const lower = text.toLowerCase().trim();
    const badPhrases = [
      'visit www.fema.gov',
      'subtitles by',
      'amara.org',
      'captioned by',
    ];

    if (badPhrases.some((p) => lower.includes(p)) || lower.length < 2) {
      this.logger.warn(`Ignored Whisper hallucination on ${text.length} chars`);
      return true;
    }
    return false;
  }
}
