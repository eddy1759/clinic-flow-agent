'use client';

import { useState, useEffect, useRef } from 'react';
import { io, Socket } from 'socket.io-client';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader } from '@/components/ui/card';
import { ScrollArea } from '@/components/ui/scroll-area';
import {
  Mic,
  Send,
  StopCircle,
  Activity,
  Sparkles,
  RotateCcw,
} from 'lucide-react';

type Message = {
  role: 'user' | 'bot';
  content: string;
  timestamp: Date;
};

type BotStatus = 'idle' | 'transcribing' | 'thinking' | 'speaking';

const API_URL = process.env.NEXT_PUBLIC_API_URL || 'http://localhost:4000';
const CLINIC_NAME = process.env.NEXT_PUBLIC_CLINIC_NAME || 'City Health Clinic';
const ASSISTANT_NAME = process.env.NEXT_PUBLIC_ASSISTANT_NAME || 'Sarah';
const SESSION_STORAGE_KEY = 'clinicflow_session_id';

function createSessionId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `patient-${crypto.randomUUID()}`;
  }
  return `patient-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

export default function ClinicChat() {
  const [socket, setSocket] = useState<Socket | null>(null);
  const [connected, setConnected] = useState(false);
  const [messages, setMessages] = useState<Message[]>([]);
  const [input, setInput] = useState('');
  const [isRecording, setIsRecording] = useState(false);
  const [botStatus, setBotStatus] = useState<BotStatus>('idle');
  const [errorBanner, setErrorBanner] = useState<string | null>(null);
  const [userId, setUserId] = useState<string>('');

  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const chunksRef = useRef<BlobPart[]>([]);
  const isStartingRef = useRef(false);
  const scrollRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const existing = window.sessionStorage.getItem(SESSION_STORAGE_KEY);
    if (existing) {
      setUserId(existing);
    } else {
      const fresh = createSessionId();
      window.sessionStorage.setItem(SESSION_STORAGE_KEY, fresh);
      setUserId(fresh);
    }
  }, []);

  useEffect(() => {
    if (scrollRef.current) {
      scrollRef.current.scrollIntoView({ behavior: 'smooth' });
    }
  }, [messages, botStatus]);

  const addMessage = (role: 'user' | 'bot', content: string) => {
    setMessages((prev) => [...prev, { role, content, timestamp: new Date() }]);
  };

  useEffect(() => {
    if (!userId) return;

    const socketInstance = io(`${API_URL}/events`, {
      transports: ['websocket', 'polling'],
    });

    socketInstance.on('connect', () => {
      setConnected(true);
      setErrorBanner(null);
    });

    socketInstance.on('disconnect', () => {
      setConnected(false);
    });

    socketInstance.on('connect_error', () => {
      setConnected(false);
      setBotStatus('idle');
      setErrorBanner('Unable to reach scheduling server. Retrying...');
    });

    socketInstance.on(
      'bot_status',
      (data: { status?: BotStatus }) => {
        setBotStatus(data?.status || 'idle');
      },
    );

    socketInstance.on(
      'bot_response',
      (data: { text: string; audioUrl?: string | null }) => {
        setBotStatus('idle');
        setErrorBanner(null);
        addMessage('bot', data.text);

        if (data.audioUrl) {
          const audio = new Audio(`${API_URL}${data.audioUrl}`);
          audio.play().catch((e) => console.error('Audio play blocked', e));
        }
      },
    );

    socketInstance.on('user_transcript', (data: { text: string }) => {
      addMessage('user', data.text);
    });

    socketInstance.on('error_message', (data: { message?: string }) => {
      setBotStatus('idle');
      setErrorBanner(data?.message || 'Something went wrong processing your request.');
    });

    setSocket(socketInstance);

    return () => {
      socketInstance.close();
    };
  }, [userId]);

  const sendText = (overrideText?: string) => {
    const textToSend = (overrideText ?? input).trim();
    if (!textToSend || !socket || !userId) return;
    setErrorBanner(null);
    addMessage('user', textToSend);
    socket.emit('user_text', { userId, text: textToSend });
    if (!overrideText) setInput('');
  };

  const resetChat = () => {
    const fresh = createSessionId();
    window.sessionStorage.setItem(SESSION_STORAGE_KEY, fresh);
    setMessages([]);
    setErrorBanner(null);
    setBotStatus('idle');
    setUserId(fresh);
  };

  const startRecording = async () => {
    if (isRecording || isStartingRef.current) return;
    isStartingRef.current = true;

    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      mediaRecorderRef.current = new MediaRecorder(stream);
      chunksRef.current = [];

      mediaRecorderRef.current.ondataavailable = (e) => {
        if (e.data.size > 0) chunksRef.current.push(e.data);
      };

      mediaRecorderRef.current.onstop = () => {
        const blob = new Blob(chunksRef.current, { type: 'audio/webm' });
        if (socket && userId && blob.size > 1000) {
          setErrorBanner(null);
          socket.emit('user_voice', { userId, audio: blob });
        } else {
          console.warn('Audio too short, ignored.');
        }
        setIsRecording(false);
      };

      mediaRecorderRef.current.start();
      setIsRecording(true);
    } catch (err) {
      console.error('Mic Error', err);
      setErrorBanner('Microphone access was denied or unavailable.');
    } finally {
      isStartingRef.current = false;
    }
  };

  const stopRecording = () => {
    if (mediaRecorderRef.current && isRecording) {
      mediaRecorderRef.current.stop();
      mediaRecorderRef.current.stream
        .getTracks()
        .forEach((track) => track.stop());
    }
  };

  const statusLabel =
    botStatus === 'transcribing'
      ? 'Listening to audio...'
      : botStatus === 'speaking'
        ? `${ASSISTANT_NAME} is preparing voice reply...`
        : `${ASSISTANT_NAME} is typing...`;

  return (
    <div className="flex flex-col h-screen bg-slate-50">
      <main className="flex-1 flex items-center justify-center p-4 md:p-8">
        <Card className="w-full max-w-4xl h-[85vh] flex flex-col shadow-2xl border-0 ring-1 ring-black/5 overflow-hidden rounded-3xl bg-white/90 backdrop-blur-xl">
          <CardHeader className="border-b px-6 md:px-8 py-5 bg-white/60 backdrop-blur-md sticky top-0 z-10">
            <div className="flex items-center justify-between gap-3">
              <div className="flex items-center gap-4">
                <div className="relative">
                  <div className="w-12 h-12 bg-gradient-to-tr from-emerald-500 to-teal-400 rounded-full flex items-center justify-center shadow-lg shadow-emerald-500/20">
                    <Sparkles className="h-6 w-6 text-white" />
                  </div>
                  {connected && (
                    <span className="absolute bottom-0 right-0 w-3.5 h-3.5 bg-green-500 border-2 border-white rounded-full shadow-sm" />
                  )}
                </div>
                <div className="flex flex-col">
                  <h1 className="text-xl font-bold text-slate-800 tracking-tight">
                    {ASSISTANT_NAME} · {CLINIC_NAME}
                  </h1>
                  <span className="text-xs text-slate-500 font-medium uppercase tracking-wider">
                    24/7 Appointment Receptionist
                  </span>
                </div>
              </div>

              <div className="flex items-center gap-2">
                <div className="hidden md:flex items-center gap-2 px-3 py-1.5 bg-emerald-50 rounded-full border border-emerald-100">
                  <Activity className="h-3.5 w-3.5 text-emerald-600" />
                  <span className="text-xs font-medium text-emerald-700">
                    {connected ? 'System Online' : 'Connecting...'}
                  </span>
                </div>
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={resetChat}
                  className="text-xs text-slate-500 hover:text-slate-800 rounded-full"
                  title="Start a new session"
                >
                  <RotateCcw className="h-3.5 w-3.5 mr-1" />
                  New Chat
                </Button>
              </div>
            </div>
          </CardHeader>

          <CardContent className="flex-1 flex flex-col p-0 overflow-hidden bg-slate-50/50 relative">
            {errorBanner && (
              <div className="mx-6 mt-4 px-4 py-2.5 rounded-xl bg-red-50 border border-red-200 text-red-700 text-xs flex items-center justify-between z-10">
                <span>{errorBanner}</span>
                <button
                  type="button"
                  onClick={() => setErrorBanner(null)}
                  className="ml-3 font-medium underline"
                >
                  Dismiss
                </button>
              </div>
            )}

            <ScrollArea className="flex-1 p-6 md:p-8">
              <div className="space-y-6 max-w-3xl mx-auto">
                {messages.length === 0 && (
                  <div className="flex flex-col items-center justify-center text-center mt-16 space-y-4 animate-in fade-in slide-in-from-bottom-4 duration-700">
                    <div className="w-16 h-16 bg-white rounded-2xl shadow-sm border flex items-center justify-center mb-2">
                      <Sparkles className="h-8 w-8 text-emerald-500/80" />
                    </div>
                    <h3 className="text-lg font-semibold text-slate-700">
                      How can I help you today?
                    </h3>
                    <p className="text-slate-400 max-w-sm text-sm leading-relaxed">
                      Book a new appointment, check live calendar availability,
                      reschedule or cancel a visit, or ask about clinic hours.
                    </p>
                    <div className="flex flex-wrap justify-center gap-2 mt-4">
                      <Button
                        variant="outline"
                        className="text-xs rounded-full bg-white/70 hover:bg-white"
                        onClick={() => sendText('I would like to book an appointment')}
                      >
                        Book an appointment
                      </Button>
                      <Button
                        variant="outline"
                        className="text-xs rounded-full bg-white/70 hover:bg-white"
                        onClick={() => sendText('What are your clinic hours and address?')}
                      >
                        Clinic hours &amp; address
                      </Button>
                      <Button
                        variant="outline"
                        className="text-xs rounded-full bg-white/70 hover:bg-white"
                        onClick={() => sendText('Can a staff member call me back?')}
                      >
                        Request staff callback
                      </Button>
                    </div>
                  </div>
                )}

                {messages.map((m, i) => (
                  <div
                    key={i}
                    className={`flex ${m.role === 'user' ? 'justify-end' : 'justify-start'} animate-in fade-in slide-in-from-bottom-2 duration-300`}
                  >
                    <div
                      className={`max-w-[85%] md:max-w-[75%] p-4 md:p-5 rounded-2xl text-[15px] leading-relaxed shadow-sm whitespace-pre-wrap ${
                        m.role === 'user'
                          ? 'bg-slate-900 text-white rounded-br-none shadow-slate-900/10'
                          : 'bg-white border border-slate-100 text-slate-700 rounded-bl-none shadow-sm'
                      }`}
                    >
                      {m.content}
                    </div>
                  </div>
                ))}

                {botStatus !== 'idle' && (
                  <div className="flex justify-start animate-in fade-in slide-in-from-bottom-2">
                    <div className="bg-white border border-slate-100 p-4 rounded-2xl rounded-bl-none flex items-center gap-3 shadow-sm">
                      <div className="flex space-x-1.5">
                        <div className="w-2 h-2 bg-emerald-500/60 rounded-full animate-bounce [animation-delay:-0.3s]" />
                        <div className="w-2 h-2 bg-emerald-500/60 rounded-full animate-bounce [animation-delay:-0.15s]" />
                        <div className="w-2 h-2 bg-emerald-500/60 rounded-full animate-bounce" />
                      </div>
                      <span className="text-xs text-slate-400 font-medium">
                        {statusLabel}
                      </span>
                    </div>
                  </div>
                )}
                <div ref={scrollRef} />
              </div>
            </ScrollArea>

            <div className="p-5 md:p-6 bg-white border-t border-slate-100/80 backdrop-blur-sm z-10">
              <div className="max-w-3xl mx-auto flex items-center gap-3 relative">
                <input
                  className="flex-1 bg-slate-50 border-slate-200 border rounded-full pl-6 pr-14 py-4 text-[15px] focus:outline-none focus:ring-2 focus:ring-emerald-500/20 focus:border-emerald-500 transition-all shadow-inner placeholder:text-slate-400"
                  placeholder="Type your message..."
                  value={input}
                  onChange={(e) => setInput(e.target.value)}
                  onKeyDown={(e) => e.key === 'Enter' && sendText()}
                  disabled={isRecording}
                />

                <div className="absolute right-2 flex items-center gap-1">
                  {input.trim() ? (
                    <Button
                      size="icon"
                      className="rounded-full h-10 w-10 bg-slate-900 hover:bg-slate-800 shadow-md transition-all duration-300"
                      onClick={() => sendText()}
                    >
                      <Send className="h-4 w-4 text-white" />
                    </Button>
                  ) : (
                    <Button
                      size="icon"
                      variant={isRecording ? 'destructive' : 'ghost'}
                      className={`rounded-full h-10 w-10 transition-all duration-300 ${
                        isRecording
                          ? 'bg-red-500 hover:bg-red-600 animate-pulse ring-4 ring-red-500/20'
                          : 'bg-emerald-500 hover:bg-emerald-600 text-white shadow-md hover:shadow-lg hover:-translate-y-0.5'
                      }`}
                      onMouseDown={startRecording}
                      onMouseUp={stopRecording}
                      onTouchStart={startRecording}
                      onTouchEnd={stopRecording}
                    >
                      {isRecording ? (
                        <StopCircle className="h-5 w-5" />
                      ) : (
                        <Mic className="h-5 w-5" />
                      )}
                    </Button>
                  )}
                </div>
              </div>
              <div className="text-center mt-3">
                <p className="text-[10px] text-slate-400">
                  Press and hold the microphone to speak
                </p>
              </div>
            </div>
          </CardContent>
        </Card>
      </main>
    </div>
  );
}
