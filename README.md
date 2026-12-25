# Clinic Flow Agent

**24/7 Text & Voice Receptionist for Dental Practices, MedSpas, and Physiotherapy Clinics.**

Clinic Flow Agent captures after-hours and busy-hour patient enquiries, answers clinic logistics questions, checks live Google Calendar availability in your clinic's local timezone, prevents double-bookings, sends `.ics` calendar invites automatically, and escalates complex requests straight to your front-desk inbox.

### What It Solves for Clinics
- **No more missed after-hours leads:** Patients can type or speak naturally at 10 PM and leave with a confirmed calendar slot.
- **Zero double-bookings:** Checks Google Calendar live and locks overlapping slots inside a serializable database transaction before confirming.
- **True service durations:** Supports 15-, 30-, 60-, and 90-minute treatments so long appointments never spill past closing time.
- **Clean staff handoff:** When a patient requests a callback or hits a complex question, the assistant emails a structured summary to your reception team.
- **5-minute clinic customization:** Configure clinic name, assistant name, timezone, opening hours, services, phone, and staff email via `.env` with zero code edits.

---

## 5-Minute Clinic Customization (`.env`)

Copy `backend/.env.example` to `backend/.env` and set your clinic's profile:

```env
CLINIC_NAME="Austin Med Spa"
ASSISTANT_NAME="Maya"
CLINIC_TIMEZONE="America/Chicago"
CLINIC_ADDRESS="1611 W 6th St, Austin, TX 78703"
CLINIC_PHONE="(512) 555-0199"
CLINIC_OPEN_HOUR="9"
CLINIC_CLOSE_HOUR="17"
CLINIC_CLOSED_DAYS="0,6"
STAFF_HANDOFF_EMAIL="frontdesk@yourclinic.com"
CLINIC_SERVICES_JSON='{"Consultation":30,"Laser Session":45,"Facial Treatment":60}'
```

And in `clinic/.env.local`:

```env
NEXT_PUBLIC_API_URL="https://your-backend-domain"
NEXT_PUBLIC_CLINIC_NAME="Austin Med Spa"
NEXT_PUBLIC_ASSISTANT_NAME="Maya"
```

---

## Architectural Overview

The system uses a unified **Event-Driven Architecture** over Socket.IO (`ChatGateway`) alongside REST endpoints (`MessagingController`, `VoiceController`) feeding a single `AgentService` pipeline.

```mermaid
graph TD
    subgraph Frontend
        UI["Next.js Web & Voice UI"]
    end

    subgraph Backend
        A["Chat Gateway (WebSocket)"]
        B["Voice Service (Whisper + TTS)"]
        C["Messaging / Voice REST"]
        D["Agent Service (Tool Loop)"]
        E["Scheduling Service"]
    end

    subgraph External
        F[("PostgreSQL + Prisma")]
        G["Google Calendar API"]
        H["SMTP / .ics & Staff Handoff"]
    end

    UI <-->|"WebSocket /events"| A
    A --> B
    B --> D
    C --> D
    D --> E
    E --> F
    E --> G
    E --> H
    D --> H
```

### Booking & Reliability Flow

| Step | Component | Action | Engineering Goal |
| :--- | :--- | :--- | :--- |
| **Input** | Frontend / REST | `user_text` / `user_voice` | Unified session-isolated WebSocket & REST intake with rate limiting. |
| **STT & Safety** | `VoiceService` | Whisper + Moderation | Filters silence hallucinations and policy-violating audio. |
| **Agent Funnel** | `AgentService` | Bounded 3-round tool loop | Enforces availability check, contact capture, and readback confirmation. |
| **Timezone Math** | `clinic-time.ts` | IANA zone conversion | Accurate DST-aware slot bounds for US, UK, and global clinics. |
| **Concurrency Guard** | `SchedulingService` | `$transaction({Serializable})` | Locks provider + interval in PostgreSQL and fails closed if GCal is down. |
| **Notifications** | `EmailService` | `.ics` invite + Handoff | Sends duration-accurate `.ics` invites and staff handoff emails. |

---

## Getting Started

Structured into `backend` (NestJS) and `clinic` (Next.js).

### Prerequisites
- Node.js (v18+)
- pnpm (backend) & npm/pnpm (frontend)
- PostgreSQL (via Docker Compose or managed Postgres)
- OpenAI API Key (`OPENAI_API_KEY`)
- Optional for live calendar/email: Google Service Account credentials & SMTP credentials (runs in DB-only demo mode when omitted)

### 1. Backend Setup (`backend`)

```bash
cd backend
cp .env.example .env
pnpm install
docker compose up -d
pnpm exec prisma generate
pnpm exec prisma migrate deploy
pnpm run start:dev
```

Run tests and build:

```bash
pnpm test
pnpm run build
```

### 2. Frontend Setup (`clinic`)

```bash
cd clinic
cp .env.example .env.local
npm install
npm run dev
```

Access the app at `http://localhost:3000`.
