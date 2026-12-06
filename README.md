# rightSave

A personal library for Instagram reels: DM a reel to the app's Instagram account and it gets downloaded, transcribed, summarized and embedded, so you can search everything you've saved and chat with an agent that answers from it.

Saving is asynchronous end to end. The Instagram webhook answers Meta with `200` before doing any work, writes a `pending` row, and publishes a job to Kafka. A Python worker does the slow part (download, speech-to-text, LLM summary, embedding) and publishes the result back. api-backend is the only service that writes to Postgres, and the worker reads it only through a read-only role. A reel that never comes back is picked up again by a sweeper, not by the user.

## How it works

```
User DMs a reel to the app's Instagram account
        │
        ▼
  POST /webhooks/instagram     raw body, HMAC-SHA256 check, 200 sent immediately
        │
        ▼
  dedupe     SET NX wh:instagram:{mid}  +  WebhookEvent unique row
        ▼
  Content    INSERT status=pending  (unique on userId + sourceUrl)
        ▼
  publish    content-ingest  { contentId, userId, sourceUrl, type, receivedAt }
        │
        │  (ml-worker, one message at a time, manual commit)
        ▼
  processing → yt-dlp (in memory) → oEmbed → ImageKit thumbnail
             → ffmpeg → Whisper / Sarvam → Mistral summary → Mistral embed (1024-d)
        ▼
  publish    content-processed  { status: ready, transcript, summary, embedding, … }
        │
        ▼
  api-backend consumer   UPDATE Content + raw-SQL write of the pgvector column
```

Postgres is the source of truth for status (`pending → processing → ready | failed`), and Kafka is the only way the worker can change it. Search and chat both read the same `Content.embedding` column: search from api-backend through Prisma raw SQL, chat from the worker's agent through the `ml_readonly` role.

## Request & response flow

### The whole system, one diagram

Six paths, numbered below. The dashed edge is the retry that the worker asks for and nothing performs; see Notes and limits.

```mermaid
flowchart TB
    IG(["Instagram DM"])
    BR(["Browser"])

    subgraph API["api-backend :4002"]
        WH["webhook /webhooks/instagram"]
        REST["REST /api/v1"]
        CPC["content-processed consumer"]
        SW["ingest-sweeper (60 s)"]
    end

    subgraph ML["ml-worker :8000"]
        PIPE["ingest pipeline"]
        CHAT["/chat agent"]
    end

    AUTH["auth-service :4001"]
    NOTIF["notification-service :4003"]

    subgraph K["Redpanda (Kafka)"]
        TI[("content-ingest")]
        TP[("content-processed")]
        TA[("auth-events")]
        DLQ[("*.dlq")]
    end

    PG[("Postgres + pgvector")]
    RD[("Redis")]
    EXT(["Mistral · Sarvam · ImageKit · mem0 · Tavily"])

    IG -- "① DM: reel / link code / folder name" --> WH --> PG
    WH --> TI --> PIPE
    PIPE -- "② processing / ready / failed" --> TP --> CPC --> PG
    PIPE --> DLQ
    SW -- "③ re-publish stuck pending" --> TI

    BR -- "④ library · search · chat" --> REST --> PG
    REST -- "x-internal-secret" --> CHAT -- "ml_readonly SELECT" --> PG
    CHAT --> EXT
    PIPE --> EXT

    BR -- "⑤ signin / refresh" --> AUTH --> PG
    AUTH -- "⑥ login, password_changed" --> TA --> NOTIF

    WH --> RD
    CHAT --> RD

    PIPE -. "failed, retryable: true — never re-queued" .-> SW
```

① Every Instagram DM goes through one webhook, which acts on one of three kinds of message: an `RS-XXXXXX` link code, a shared reel, or a plain-text folder name. ② The worker's only output is a `content-processed` event. It never touches Postgres for writes. ③ The sweeper re-queues rows stuck in `pending` and fails them after an hour. ④ The browser only talks to api-backend for data. Chat is proxied to the worker over HTTP with a shared secret, and the worker reads the library through a read-only role. ⑤ auth-service issues the tokens every other service verifies. ⑥ Login and password-change emails are a Kafka side effect that can never block the auth request.

Five of these paths in detail:

### Saving a reel from a DM

Before anything else, the user links their Instagram account. `POST /api/v1/instagram/link-code` mints an `RS-` code from a 32-character alphabet without look-alikes (no `0/O/1/I`), stores it at `ig:linkcode:{code}` with `SET NX EX 600`, and the user DMs it to the app. The webhook `GETDEL`s the code, so it works once, and creates the `InstagramAccount` row that maps the Instagram sender ID to the user.

```mermaid
sequenceDiagram
    autonumber
    participant IG as Meta webhook
    participant WH as api-backend webhook
    participant RD as Redis
    participant PG as Postgres
    participant K as content-ingest
    participant DM as Instagram Graph API

    IG->>WH: POST /webhooks/instagram (x-hub-signature-256)
    WH->>WH: express.raw → HMAC-SHA256(IG_APP_SECRET), timingSafeEqual
    WH-->>IG: 200 (before any processing)

    loop each entry.messaging[] event
        WH->>WH: skip if no sender, no message, or is_echo
        WH->>RD: SET NX wh:instagram:{mid} EX 48h
        WH->>PG: INSERT WebhookEvent (platform, externalId) — P2002 = duplicate
        alt text matches RS-XXXXXX
            WH->>RD: GETDEL ig:linkcode:{code}
            WH->>PG: INSERT InstagramAccount { userId, igUserId }
            WH->>DM: "Linked ✅"
        else attachment ig_reel / share / video / ig_post
            WH->>RD: GET ig:sender:{igUserId} (else DB, cache 1h)
            WH->>PG: INSERT Content { status: pending, ingestSource: instagram_dm }
            Note over WH,PG: P2002 on (userId, sourceUrl): revive if soft-deleted, else stop
            WH->>RD: SADD + EXPIRE 60 + SCARD ig:pending:{igUserId}
            opt first share in the window
                WH->>DM: "Saved ✅ … reply with a folder name"
            end
            WH->>K: publish { contentId, userId, sourceUrl, type, receivedAt }
            Note over WH,K: publish failure is only logged — the sweeper re-queues it
        else plain text
            WH->>RD: SMEMBERS ig:pending:{igUserId}
            WH->>PG: UPSERT Collection (userId, name) + createMany ContentCollection
            WH->>RD: SREM
            WH->>DM: "Added N to "name" ✅"
        end
    end
```

If handling an event throws, `releaseDedupe()` deletes both the Redis key and the `WebhookEvent` row, so a redelivery from Meta isn't treated as a duplicate. The folder flow works because the 60 s window restarts on every share. Send three reels, then type `recipes`, and all three go into one collection.

### Inside the ml-worker pipeline

`messaging/consumer.py` runs one `AIOKafkaConsumer` (`max_poll_records=1`, auto-commit off, `max_poll_interval_ms` 15 min because transcription is slow) and commits only after a message is handled or dead-lettered. Retries happen in-process: `MAX_ATTEMPTS` (3) tries with `2 s · 2^(n-1)` backoff. A `NonRetryableError` or malformed JSON skips straight to the DLQ.

```mermaid
flowchart TB
    IN[("content-ingest")] --> V{"valid payload?<br/>type == reel?"}
    V -- "no → NonRetryableError" --> DLQ[("content-ingest.dlq")]
    V -- yes --> AGE{"receivedAt older than<br/>MAX_JOB_AGE_SECONDS (1 h)?"}
    AGE -- yes --> STALE["publish failed, retryable: true"]
    AGE -- no --> P["publish processing"]
    P --> DL["yt-dlp extract_info → httpx stream into memory<br/>≤ 100 MB, ≤ 600 s"]
    DL --> OE["oEmbed (only with META_OEMBED_TOKEN)"]
    OE --> TH["thumbnail → ImageKit /thumbs/{contentId}.jpg"]
    TH --> AU["ffmpeg → 16 kHz mono WAV"]
    AU --> WL{"Whisper: en with p ≥ 0.9?"}
    WL -- yes --> TX["Whisper transcript"]
    WL -- no --> SV["Sarvam saaras:v3 translate, 28 s chunks<br/>(no key → Whisper translate)"]
    SV --> TX
    TX --> SUM["summary: Mistral / OpenAI markdown<br/>None on any failure"]
    SUM --> EMB["embed caption + hashtags + transcript<br/>mistral-embed, must be 1024-d"]
    EMB --> R["publish ready"]
    DL -- "3 failed attempts" --> DLQ
    DLQ --> F["handle_dead_letter → publish failed"]
```

Best-effort steps (oEmbed, thumbnail, summary) return empty on failure and never fail the job. Hard limits (private or removed reel, too long, too large, empty text to embed, a 4xx from Mistral or Sarvam) raise `NonRetryableError`. Timeouts, 429s and 5xx are retried, first by tenacity inside the call and then by the consumer loop.

### Status lifecycle and recovery

```mermaid
stateDiagram-v2
    [*] --> pending: webhook INSERT
    pending --> processing: worker "processing"
    pending --> pending: sweeper re-publish (2 min – 1 h, 5 min cooldown)
    pending --> failed: sweeper, older than 1 h
    processing --> ready: worker "ready" + embedding
    processing --> failed: dead-lettered after retries
    pending --> failed: worker "failed" (stale job, invalid / unsupported payload)
    failed --> ready: a late "ready" still lands
    ready --> [*]
```

`content-processed-consumer.ts` makes each transition conditional, so redelivered or reordered events are harmless. `processing` only applies to a `pending` row, and `failed` only to `pending` or `processing`. `ready` applies to any non-deleted row and writes the embedding with `UPDATE "Content" SET embedding = $1::vector` in the same transaction. Deleting a reel is a soft delete (`deletedAt`), and every update filters on `deletedAt: null`, so a reel deleted mid-pipeline stays deleted.

`ingest-sweeper.ts` runs every 60 s behind `SET NX lock:ingest-sweeper EX 50`. It fails rows that have been `pending` for over an hour, then re-publishes up to 50 rows aged 2 min–1 h, each at most once per 5 min (`ingest:republished:{id}`).

### Chatting with the library

api-backend owns conversations; the worker owns the agent. History, ownership checks and persistence happen on the TypeScript side. The worker gets `userId`, the message, the last 10 messages, and an optional `contentId` when the user is asking about the reel they have open.

```mermaid
sequenceDiagram
    autonumber
    participant UI as Frontend
    participant API as api-backend
    participant PG as Postgres
    participant ML as ml-worker /chat
    participant RD as Redis
    participant LLM as Mistral (OpenAI SDK)
    participant M0 as mem0

    UI->>API: POST /api/v1/chat { message, conversationId?, contentId? }
    API->>PG: check conversation + content belong to req.user.id
    API->>PG: last 10 messages
    API->>ML: POST /chat (x-internal-secret, 50 s timeout)
    ML->>ML: hmac.compare_digest(secret) — 503 if unset, 401 if wrong
    ML->>RD: GET mem:{userId} (else mem0 get_all → cache 10 min)
    par
        ML->>M0: search(message)
    and contentId given
        ML->>PG: get_content_details (ml_readonly) → summary-first preload
    end
    loop up to 5 steps, ~30 s budget
        ML->>LLM: chat.completions (tools on, except the last step)
        opt tool calls
            ML->>ML: search_saved_content · get_content_details ·<br/>search_memories · web_search (≤ 2)
        end
    end
    ML-->>API: { answer, sources, toolsUsed, limitHit }
    ML-)M0: background add(user message only)
    API->>API: zod mlChatResponseSchema
    API->>PG: $transaction: [create conversation], user msg, assistant msg, lastMessageAt
    API-->>UI: { conversationId, answer, sources, toolsUsed }
```

`search_saved_content` is a small retrieval loop of its own. An LLM rewrites the query (fixing spelling, translating Hinglish), the worker embeds it and takes the top 6 by cosine distance, and a second LLM call grades which hits really match. If nothing survives, the rewrite tries again from a different angle, up to two times. If the library is empty, the tool tells the model to ask a clarifying question rather than guess.

The conversation and both messages are written only after the worker answers. A failed or timed-out call returns `502` and leaves no half-written conversation behind. Only the user's words go to mem0: assistant replies contain reel transcripts and web text, which mem0 would otherwise store as "facts" about the user.

### Search

`GET /api/v1/search?q=` runs one SQL statement with two CTEs: keyword matches and semantic matches. The query embedding comes from Mistral with an 8 s timeout.

```mermaid
flowchart LR
    Q["q (2–200 chars)"] --> F["Collections: name ILIKE %q%"]
    Q --> E["Mistral embed"]
    Q --> KW["kw CTE: ILIKE over caption, transcript,<br/>ocrText, visionCaption, creator, hashtags, tags"]
    E -- "1024-d or null" --> SEM["sem CTE: top-limit by embedding <=> q"]
    KW --> M["merge: keyword hits first,<br/>then semantic ≥ SEARCH_MIN_SCORE (0.5)"]
    SEM --> M
    M --> R["{ folders, content, semantic }"]
    E -. "embed failed → semantic: false" .-> M
```

`LIKE` wildcards in the query are escaped, so `100%` matches literally. If embedding fails, the response still returns keyword results, with `semantic: false`.

### Auth and token refresh

auth-service returns a 10-minute HS256 access token in the response body and sets a 7-day refresh token as an `httpOnly`, `SameSite=Strict` cookie (`Secure` in production). Each token carries `type: "access"` or `type: "refresh"` and is signed with its own secret, so one can't be used as the other. Every other service verifies access tokens through `@repo/auth-guard`.

```mermaid
sequenceDiagram
    autonumber
    participant UI as api-client.ts
    participant API as api-backend
    participant AUTH as auth-service

    UI->>API: request, Authorization: Bearer <access>
    API-->>UI: 401 TOKEN_EXPIRED
    UI->>AUTH: POST /auth/refresh (cookie) — one in-flight promise shared by all 401s
    alt refresh ok
        AUTH-->>UI: { accessToken } + rotated refresh cookie
        UI->>UI: Zustand setAccessToken
        UI->>API: retry once with the new token
    else refresh failed
        UI->>UI: store.clear() → AuthGuard redirects to /login
    end
```

Refresh tokens are backed by a `RefreshToken` row (`id` = the JWT's `jti`), and `services/refresh-tokens.ts` rotates them:

- **Rotation.** Every `/refresh` revokes the presented token and sets a new cookie in the same family. The new token inherits the family's expiry, so a session still ends 7 days after login, however active it is.
- **Reuse detection.** If a token that was already rotated is presented again, auth-service assumes it was copied and revokes the whole family, the newest token included, and answers `401`.
- **Grace window.** The one exception is a reuse within 20 s of rotation while the family is still alive. That's two tabs refreshing with the same cookie at once: the loser gets an access token but no new cookie, because the browser already holds the winner's. A conditional `UPDATE … WHERE revokedAt IS NULL` makes sure only one of two concurrent refreshes rotates.
- **Revocation.** `/logout` revokes the cookie's family. `/change-password` revokes every session of the user and starts a fresh one for the caller.
- **Cleanup.** Expired rows are pruned at the user's next login.

Google sign-in (`/auth/google`) links to an existing user only when Google reports the email as verified. The callback sets the refresh cookie and redirects to `/library` without an access token; the frontend gets one by calling `/auth/refresh` when the session loads.

## Stack

| Layer         | Choice                                                                         |
| ------------- | ------------------------------------------------------------------------------ |
| Runtime       | Bun 1.3.9 (also the package manager), Python 3.12 for the worker               |
| Monorepo      | Turborepo + Bun workspaces, shared packages consumed as TS source              |
| Services      | Express 5 (auth, api, notification), FastAPI (ml-worker)                       |
| Messaging     | Redpanda (Kafka API), kafkajs + aiokafka, a DLQ per topic                      |
| Database      | PostgreSQL 16 + pgvector, Prisma 7 (`@prisma/adapter-pg`), psycopg in Python    |
| Cache / locks | Redis 7: dedupe, link codes, pending-share sets, sweeper lock, memory cache    |
| Frontend      | Next.js 16 (App Router), React 19, TanStack Query, Zustand, Tailwind 4         |
| Speech-to-text| faster-whisper (local, CPU, int8) + Sarvam `saaras:v3` for Hinglish            |
| LLM           | Mistral for embeddings (`mistral-embed`, 1024-d), chat and summary; OpenAI optional |
| Agent extras  | mem0 (long-term memory), Tavily (web search), ImageKit (thumbnails)            |
| Deploy        | Docker Compose, Kubernetes + Skaffold, Terraform (AWS VPC / EKS / ECR)         |

## Repository layout

```
apps/
  frontend/             Next.js UI: landing, library, reel detail, chat, settings (:3000)
  auth-service/         Signup/signin, Google OAuth, JWT + refresh cookie, auth-events (:4001)
  api-backend/          Content, collections, search, chat proxy, IG webhook + linking (:4002)
  notification-service/ auth-events → email via nodemailer (:4003)
  ml-worker/            Ingest pipeline consumer + /chat RAG agent, Python (:8000)
packages/
  types/                zod schemas shared by frontend and services (incl. the ml chat contract)
  kafka/                kafkajs client, topics + DLQs, message schemas, publish/subscribe
  redis/                Fail-open client, key/TTL builders, cache, setNX, rate limit
  auth-guard/           requireAuth middleware (Bearer access JWT → req.user.id)
  db-prisma/            Prisma schema, migrations, client singleton, migrator Dockerfile
  ui/ eslint-config/ typescript-config/   Turborepo starter leftovers (frontend doesn't use ui)
docker/                 docker-compose (infra or full stack), read-only DB role script
k8s/                    Deployments, services, ingress, secret template
infra/terraform/        envs/dev + modules: vpc, eks, ecr (ap-south-1)
skaffold.yml            Local k8s dev loop with file sync per app
```

Every HTTP service exposes `/healthz`. api-backend, auth-service and ml-worker also expose `/readyz`. api-backend's `/readyz` checks Postgres and reports Redis without failing on it. ml-worker's returns `503` once the consumer task has died.

## Commands

From the repo root:

```sh
bun install
bun run dev                                   # every TS app + frontend in watch mode
bunx turbo dev --filter=@repo/api-backend     # a single workspace
bun run build | lint | check-types            # only frontend/ui define build and lint
bun run format
```

Database, from `packages/db-prisma`. The config file has a non-default name, so pass `--config` (the package's `db:*` scripts don't):

```sh
bunx --bun prisma generate --config prisma7.config.ts          # → src/generated/prisma (gitignored)
bunx --bun prisma migrate dev --config prisma7.config.ts --name <name>
bunx --bun prisma studio --config prisma7.config.ts
```

`Content.embedding` is `Unsupported("vector(1024)")`, so it's only ever read or written with `$queryRaw` / `$executeRaw`.

ML worker, from `apps/ml-worker` (imports are top-level, so run from `src/`):

```sh
uv venv && uv pip install -r requirements.txt
cd src && uvicorn main:app --reload --port 8000
```

## Tests

There's no unit-test suite. The tests are scripts that drive the real services, so infra and the relevant apps must already be running.

```sh
cd apps/api-backend
bun run test:smoke        # /healthz, auth guard, basic routes
bun run test:ig           # signed webhook → link code → share → folder
bun run test:e2e          # publish a real reel to content-ingest, wait for ready
bun run test:e2e:chat     # … then ask the agent about it
bun run test:e2e:bad      # a non-existent reel → dead-lettered → failed
bun run test:search
bun run test:chat
```

`e2e-ingest.ts` takes env knobs: `REEL_URL`, `AUTH_TOKEN` (run as an existing user instead of creating one), `KEEP=1` (keep rows for `psql`), `BAD=1`, `CHAT=1`. Without `AUTH_TOKEN` it signs its own JWT with `JWT_ACCESS_SECRET`.

```sh
cd apps/auth-service && bun run test:smoke
cd packages/kafka && bun run smoke
cd packages/redis && bun run smoke
cd apps/ml-worker/src && python test/agent_smoke.py   # also db_smoke.py, memory_smoke.py, memory_cache.py
```

### CI

`.github/workflows/ci.yml` runs on every pull request and every push to `main`. It has five jobs, run in parallel:

| Job              | What it checks                                                                                          |
| ---------------- | ------------------------------------------------------------------------------------------------------- |
| `typecheck`      | `bun install --frozen-lockfile`, `prisma generate`, then `tsc --noEmit` for every TS service and package  |
| `frontend`       | `eslint` and `next build`                                                                               |
| `ml-worker`      | `ruff` (syntax errors + pyflakes), installs `requirements.txt`, and imports `main`, so a missing dependency or broken import fails |
| `integration`    | On real Postgres (pgvector) and Redis: applies every migration and fails if `schema.prisma` has changes with no migration. Runs `docker/create-readonly-user.sh` and checks `ml_readonly` can read `Content` but not `User`, `Account` or `RefreshToken`, and can't write. Then starts auth-service and runs its smoke test. |
| `docker`         | Builds every image (five apps + `db-migrator`) without pushing, cached per image                        |

Nothing in CI needs secrets: auth-service runs with dummy Google credentials, and with no Kafka broker, because its auth-event publishes are fire-and-forget. The api-backend and ml-worker test scripts aren't in CI, because they need Kafka, Instagram and Mistral.

## API

**auth-service**: prefix `/api/v1/auth`

| Method | Route              | Notes                                                                 |
| ------ | ------------------ | --------------------------------------------------------------------- |
| POST   | `/signup`          | `username`, `email`, `password` (8–128), `fullName?` · `{ accessToken, user }` + cookie |
| POST   | `/signin`          | `identifier` (email or username), `password` · publishes `login`      |
| POST   | `/refresh`         | Refresh cookie → `{ accessToken }` + rotated cookie; reuse revokes the session |
| POST   | `/logout`          | Revokes the session and clears the cookie                             |
| GET    | `/me`              | Authenticated                                                         |
| POST   | `/change-password` | `currentPassword`, `newPassword` · signs out other sessions · publishes `password_changed` |
| GET    | `/google`          | Starts OAuth; callback redirects to `FRONTEND_URL/library`            |

**api-backend**: prefix `/api/v1`, all routes need a Bearer access token

| Method | Route                                   | Notes                                                       |
| ------ | --------------------------------------- | ----------------------------------------------------------- |
| GET    | `/content`                              | `?status=pending\|processing\|ready\|failed&limit≤50&cursor=` |
| GET    | `/content/:id`                          | Adds summary, transcript, OCR, vision caption               |
| DELETE | `/content/:id`                          | Soft delete                                                 |
| GET    | `/collections`                          | With `contentCount`                                         |
| POST   | `/collections`                          | `name` 1–60 chars, unique per user (`409 NAME_TAKEN`)       |
| PATCH  | `/collections/:id`                      | Rename                                                      |
| DELETE | `/collections/:id`                      | Removes the collection and its links, keeps the content     |
| GET    | `/collections/:id/content`              | Cursor-paginated                                            |
| POST   | `/collections/:id/content`              | `contentId` (idempotent)                                    |
| DELETE | `/collections/:id/content/:contentId`   |                                                             |
| GET    | `/search`                               | `q`, `type?`, `limit?` → `{ folders, content, semantic }`   |
| POST   | `/chat`                                 | `message`, `conversationId?`, `contentId?`                  |
| GET    | `/chat/conversations`                   | `limit≤100`                                                 |
| GET    | `/chat/conversations/:id/messages`      | Newest 200, oldest first                                    |
| DELETE | `/chat/memories`                        | "Forget me": deletes the user's mem0 memories               |
| POST   | `/instagram/link-code`                  | `{ code: "RS-XXXXXX", expiresInSeconds: 600 }`              |
| GET    | `/instagram/status`                     | `{ linked, username, connectedAt }`                         |

**Instagram webhook** (on api-backend, unauthenticated, mounted before `express.json`)

`GET /webhooks/instagram` answers Meta's `hub.challenge` when `hub.verify_token` matches `IG_VERIFY_TOKEN`. `POST /webhooks/instagram` requires a valid `x-hub-signature-256`.

**ml-worker** (internal, `x-internal-secret` required)

`POST /chat` · `DELETE /memories/{userId}`

**Kafka topics** (each has a `.dlq`)

| Topic               | Producer                    | Consumer (group)                                     |
| ------------------- | --------------------------- | ---------------------------------------------------- |
| `content-ingest`    | api-backend webhook, sweeper | ml-worker (`ml-worker-content-ingest`)              |
| `content-processed` | ml-worker                   | api-backend (`api-backend-content-processed`)        |
| `auth-events`       | auth-service                | notification-service (`notification-auth-events`)    |

The payloads are defined twice, in zod (`packages/kafka/src/schemas/schemas.ts`) and in pydantic (`apps/ml-worker/src/schemas/schemas.py`), so change both together. The 1024 embedding dimension is fixed in four places that must match: the pgvector column, the zod `.length(1024)`, `EMBED_DIMENSIONS`, and the Mistral embed model.

## Local Development

Requires Bun 1.3.9, Docker, Python 3.12 with `uv`, and `ffmpeg` on `PATH` (for the worker outside Docker).

```sh
git clone <repo-url> rightSave && cd rightSave
bun install
```

**1. Environment files**

Each TS service loads its own `.env` in `config/config.ts` and throws at startup if a required variable is missing. Copy each `.env.example` and fill it in.

| File                             | Variables                                                                                     |
| -------------------------------- | --------------------------------------------------------------------------------------------- |
| `docker/.env`                    | `POSTGRES_*`, `KAFKA_PORT`, `REDPANDA_CONSOLE_PORT`, `REDIS_PORT`, `NEXT_PUBLIC_DEMO_*`        |
| `apps/auth-service/.env`         | `DATABASE_URL`, `AUTH_SERVICE_PORT`, `REDIS_URL`, `NODE_ENV`, `JWT_ACCESS_SECRET`, `JWT_REFRESH_SECRET`, `FRONTEND_URL`, `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `AUTH_BASE_URL`, `KAFKA_*` · optional `TRUST_PROXY` |
| `apps/api-backend/.env`          | `DATABASE_URL`, `API_BACKEND_PORT`, `REDIS_URL`, `NODE_ENV`, `JWT_ACCESS_SECRET`, `FRONTEND_URL`, `KAFKA_*`, `IG_VERIFY_TOKEN`, `IG_APP_SECRET`, `IG_ACCESS_TOKEN`, `MISTRAL_API_KEY`, `ML_WORKER_URL`, `INTERNAL_SECRET` · optional `SEARCH_MIN_SCORE`, `IG_GRAPH_BASE`, `TRUST_PROXY` |
| `apps/notification-service/.env` | `NOTIFICATION_PORT`, `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS`, `MAIL_FROM`, `APP_NAME` |
| `apps/ml-worker/.env`            | Required: `MISTRAL_API_KEY`, `DATABASE_URL_READONLY`, `INTERNAL_SECRET`. Optional: `SARVAM_API_KEY`, `TAVILY_API_KEY`, `MEM0_API_KEY`, `IMAGEKIT_*`, `META_OEMBED_TOKEN`, `LLM_PROVIDER` / `CHAT_MODEL` / `SUMMARY_MODEL` / `OPENAI_API_KEY`, job limits |
| `apps/frontend/.env`             | `NEXT_PUBLIC_AUTH_API_URL`, `NEXT_PUBLIC_API_URL` (default to localhost), `NEXT_PUBLIC_DEMO_EMAIL` / `_PASSWORD` |
| `packages/db-prisma/.env`        | `DATABASE_URL` for the Prisma CLI                                                             |

`JWT_ACCESS_SECRET` must be the same in auth-service and api-backend, and `INTERNAL_SECRET` the same in api-backend and ml-worker. `IG_ACCESS_TOKEN` is required by api-backend's config but missing from its `.env.example`.

**2. Infrastructure and database**

`docker/docker-compose.yml` also defines every app, so name the infra services, or it builds the whole stack:

```sh
docker compose -f docker/docker-compose.yml up -d db redpanda redpanda-console redis

cd packages/db-prisma
bunx --bun prisma generate --config prisma7.config.ts   # required before any TS service starts
bunx --bun prisma migrate dev --config prisma7.config.ts
cd ../..

bash docker/create-readonly-user.sh                     # once, after migrations: the ml_readonly role
```

**3. Run**

```sh
bun run dev                                              # TS services + frontend
cd apps/ml-worker/src && uvicorn main:app --reload --port 8000
```

| Service                | Address                                              |
| ---------------------- | ---------------------------------------------------- |
| `apps/frontend`        | http://localhost:3000                                |
| `apps/auth-service`    | http://localhost:4001 (`/api/v1/auth`)               |
| `apps/api-backend`     | http://localhost:4002 (`/api/v1`, `/webhooks/instagram`) |
| `apps/notification-service` | http://localhost:4003 (Kafka consumer; only `/healthz`) |
| `apps/ml-worker`       | http://localhost:8000 (internal `/chat`)             |
| Postgres (pgvector)    | localhost:5432                                       |
| Redpanda               | localhost:9092 (in-network `redpanda:29092`)         |
| Redpanda Console       | http://localhost:8080                                |
| Redis                  | localhost:6379                                       |

To receive real DMs locally, expose `:4002` through a tunnel and register `https://<tunnel>/webhooks/instagram` as the Instagram webhook, with the same `IG_VERIFY_TOKEN`.

## Deployment

Each TS service's Dockerfile builds from the repo root with `turbo prune <pkg> --docker` and runs `prisma generate` in the builder stage with a dummy `DATABASE_URL`. `packages/db-prisma/dockerfile` has a standalone `migrator` target (`prisma migrate deploy`) that both deployment paths below share. The ml-worker image is a two-stage `uv` build with a static `ffmpeg` that runs as a non-root user. Whisper models are cached in a volume at `HF_HOME`.

**Docker Compose** builds and runs everything: Postgres, Redpanda + Console, Redis, a one-shot `db-migrator`, the five apps, and the frontend.

```sh
docker compose -f docker/docker-compose.yml up -d --build
bash docker/create-readonly-user.sh
```

App services wait for `db-migrator` to finish (`service_completed_successfully`). ml-worker waits only for `db`, `redis` and `redpanda`, and needs the read-only role from the script. `NEXT_PUBLIC_*` are build args inlined into the browser bundle, so they must be host-reachable URLs (`http://localhost:4001/api/v1`, `http://localhost:4002/api/v1`).

**Local Kubernetes** (needs the nginx ingress controller) uses `skaffold.yml`, which builds all images plus `db-migrator` and syncs files on `src/**` for each app:

```sh
cp k8s/secret-example.yml k8s/secret.yml   # fill in real values; this file is gitignored
skaffold dev
```

Migrations run as a `db-migrate` init container on the api-backend deployment, retrying for up to 2 minutes while Postgres comes up. Postgres creates `ml_readonly` itself, from an init SQL file in a ConfigMap. Skaffold port-forwards frontend 3000, auth 4001, api 4002 and ml-worker 8000. The ingress routes `/api/v1/auth` to auth-service, `/api` and `/webhooks/instagram` to api-backend, and everything else to the frontend.

**AWS** (`infra/terraform/envs/dev`) creates a VPC with two AZs and a single NAT gateway, an EKS cluster on spot `t3.small` nodes (1–3), and ECR repositories under the `rightsave` prefix in `ap-south-1`. The cluster API is reachable only from `my_ip_cidr`. Then push images with `skaffold dev --default-repo=<account>.dkr.ecr.ap-south-1.amazonaws.com/rightsave`.

## Notes and limits

- **The k8s read-only role can read everything.** `k8s/postgres-deployment.yml` grants `SELECT ON ALL TABLES` plus default privileges, which includes `User`, `Account` (password hashes, OAuth tokens) and `RefreshToken`. The Compose script limits the role to the three library tables: `Content`, `Collection` and `ContentCollection`.
- **Only reels are processed.** A shared post (`ig_post`, or a `share` URL without `/reel/`) becomes a `Content` row with `type: post`. The worker rejects it as unsupported, dead-letters it, and the row ends up `failed`.
- **"Retryable" failures are never retried.** A job older than `MAX_JOB_AGE_SECONDS` is published as `failed, retryable: true`, and a dead-lettered transient error is too. api-backend marks the row `failed` either way. The sweeper only looks at `pending` rows, and there's no retry endpoint.
- **There's no HTTP endpoint for saving.** The Instagram DM is the only ingest path. The `share_target`, `manual_upload`, `notion` and `extension` values of `IngestSource` aren't used yet, and the e2e test publishes to Kafka directly.
- **The webhook acknowledges before it processes.** If the process dies after the dedupe key is set but before the event finishes, Meta won't redeliver (it already got `200`), and `releaseDedupe()` only runs on caught errors.
- **Redis is fail-open, but some features need it.** With Redis down, dedupe falls back to the `WebhookEvent` unique row, and the sweeper lock lets every replica sweep at once. Link codes return `503`, and the "reply with a folder name" flow is skipped silently.
- **Mistral chat calls are serialized per worker process.** `agent/llm.py` holds a process-wide lock with a 1.2 s minimum gap between calls, sized for the free tier. One `search_saved_content` call can make up to six LLM calls (rewrite plus grade, three attempts), so chats from several users queue behind one another. `MISTRAL_MIN_GAP_S` is a constant in code, not an env var: set it to 0 on a paid plan.
- **`limitHit` is dropped.** The worker returns it, but `mlChatResponseSchema` doesn't declare it, so zod strips it before it reaches the frontend.
- **"Forget me" fails when mem0 isn't configured.** With no `MEM0_API_KEY`, `delete_all()` returns `False` and `DELETE /chat/memories` returns `502`.
- **No vector index.** Migrations create the `vector` extension and column but no HNSW or IVFFlat index, so semantic search scans every `ready` row the user has.
- **The refresh grace window is a small hole.** Someone who replays a stolen refresh token within 20 s of its rotation gets one 10-minute access token, and the theft isn't detected. Outside that window, a replay revokes the session.
- **Refresh tokens issued before rotation no longer work.** They have no `jti`, so users signed in before this change get `401` on their next refresh and have to sign in again, once.
- **`TRUST_PROXY` must match the deployment.** Leave it empty when nothing sits in front of the service, because trusting `X-Forwarded-For` without a proxy lets clients spoof `req.ip`. Use `1` behind the nginx ingress. Add one more hop for every additional proxy that appends to `X-Forwarded-For`, such as a cloud load balancer.
- **The download is never stored, but the audio step uses temp files.** `ffmpeg` gets the MP4 through a `TemporaryDirectory` that is deleted as soon as the WAV is read.
- **Dev secrets are committed.** This includes placeholder values in the `.env.example` files and `k8s/secret-example.yml`, and a `docker/cookies.txt` holding a refresh token for a local user, signed with a dev secret. None of them are production credentials; rotate the secrets anyway before deploying anywhere real.
