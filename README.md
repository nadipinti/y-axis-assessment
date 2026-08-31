# CustomerFlow — Customer Application & Workflow Management System


## 1. Solution at a glance

**Frontend:** Next.js + React + TypeScript

**Backend:** Node.js + Express + TypeScript

**Database:** PostgreSQL + Prisma

**Authentication:** JWT

**Authorization:** Role-based access control (Admin, Manager, Executive)

**Validation:** Zod at API boundaries

**Integration:** Asynchronous mock external synchronization with idempotency and persisted failure state

## 2. Architecture

```mermaid
flowchart LR
    U[Internal User] --> UI[Next.js Web App]
    UI -->|JWT + REST/JSON| API[Node.js + Express API]
    API --> AUTH[Authentication & RBAC]
    API --> CUST[Customer Module]
    API --> APP[Application & Workflow Module]
    API --> WORK[Work Item Module]
    API --> AUDIT[Activity / Audit Module]
    API --> SYNC[Sync Service]
    AUTH --> DB[(PostgreSQL)]
    CUST --> DB
    APP --> DB
    WORK --> DB
    AUDIT --> DB
    SYNC --> DB
    SYNC --> EXT[Mock External System]
```

### Request flow

```text
Browser
  │
  ▼
Next.js UI
  │  Authorization: Bearer <JWT>
  ▼
Express API
  │
  ├── authenticate user
  ├── authorize role/team scope
  ├── validate request with Zod
  ├── execute business rules
  └── persist transactionally
  │
  ▼
PostgreSQL
```

## 3. Main modules

```text
customer-workflow-assessment/
├── backend/
│   ├── prisma/
│   │   ├── schema.prisma
│   │   └── seed.ts
│   └── src/
│       ├── app.ts
│       └── server.ts
├── frontend/
│   ├── app/
│   │   ├── login/
│   │   ├── customers/
│   │   ├── applications/
│   │   └── page.tsx
│   ├── components/Shell.tsx
│   └── lib/api.ts
├── docker-compose.yml
└── README.md
```

## 4. Data model

```mermaid
erDiagram
    TEAM ||--o{ USER : contains
    TEAM ||--o{ APPLICATION : owns
    CUSTOMER ||--o{ APPLICATION : submits
    USER ||--o{ APPLICATION : assigned
    APPLICATION ||--o{ WORK_ITEM : contains
    USER ||--o{ WORK_ITEM : assigned
    APPLICATION ||--o{ ACTIVITY : records
    USER ||--o{ ACTIVITY : performs
    APPLICATION ||--o{ SYNC_EVENT : synchronizes

    CUSTOMER {
      uuid id PK
      string firstName
      string lastName
      string email UK
      string phone
    }
    APPLICATION {
      uuid id PK
      string reference UK
      string subject
      enum status
      enum priority
      int version
      enum syncStatus
      int syncAttempts
    }
    USER {
      uuid id PK
      string name
      string email UK
      enum role
    }
    WORK_ITEM {
      uuid id PK
      string title
      enum status
      uuid applicationId FK
      uuid assignedUserId FK
    }
    ACTIVITY {
      uuid id PK
      enum type
      string message
      uuid applicationId FK
      uuid performedById FK
    }
    SYNC_EVENT {
      uuid id PK
      string idempotencyKey UK
      enum status
      int attempts
      string error
    }
```

## 5. Roles and authorization

| Role | Access |
|---|---|
| **Administrator** | Broad access to customers, applications, assignments and users |
| **Manager** | Applications/work for their team; can assign/reassign and complete applications |
| **Executive** | Applications assigned to themselves and their assigned work items |

Authorization is enforced in the backend rather than relying on UI hiding. This prevents a user from bypassing permissions by calling the API directly.

## 6. Application workflow

```text
NEW
 │
 ├──────────────► IN_PROGRESS
 │                    │
 ▼                    ├──► WAITING_FOR_INFORMATION
WAITING_FOR_INFORMATION   │
 │                    ▼
 └──────────────► IN_PROGRESS ──► UNDER_REVIEW ──► COMPLETED
                                      │
                                      └──► IN_PROGRESS
```

Allowed transitions are explicitly defined in the backend. Invalid transitions return HTTP 400. A completed application cannot be reopened in this implementation.

Only managers and administrators can move an application to `COMPLETED`.

## 7. Concurrency handling

Applications contain an integer `version`.

When a client edits an application, it sends the version it last read:

```json
{
  "subject": "Updated subject",
  "priority": "HIGH",
  "version": 4
}
```

The backend performs an atomic conditional update using that version. If another user already changed the application, the update affects zero rows and the API returns **409 Conflict**.

This prevents silent last-write-wins data loss.

## 8. External synchronization

When an application enters `COMPLETED`:

1. The completion transaction is committed in the main database.
2. `syncStatus` becomes `PENDING`.
3. Synchronization is triggered asynchronously.
4. A unique idempotency key is stored in `SyncEvent`.
5. Success changes the status to `SYNCED`.
6. Failure changes the status to `FAILED` and records the error/attempt count.
7. The application remains completed even if the external system is unavailable.

This is intentionally lightweight for an assessment. In production I would replace the in-process trigger with a durable queue such as SQS/RabbitMQ, use exponential backoff, and add a dead-letter strategy.

## 9. Server-side validation and error handling

All important API inputs are validated with Zod before business logic executes.

The centralized error handler returns a consistent shape:

```json
{
  "message": "Validation failed",
  "errors": [
    {
      "field": "email",
      "message": "Invalid email address"
    }
  ]
}
```

Typical status codes:

- `400` — invalid input/workflow transition
- `401` — missing/invalid authentication
- `403` — authenticated but unauthorized
- `404` — resource does not exist
- `409` — duplicate record or concurrent version conflict
- `500` — unexpected server error

## 10. UI capabilities

### Dashboard

- Total applications
- Open applications
- Completed applications
- High-priority applications
- Open work items
- Workflow distribution
- Recently updated applications

### Customers

- Search by name/email
- Customer list
- Customer details
- Linked applications
- Create customer
- Edit customer

### Applications

- Search by reference, subject and customer
- Status filter
- Priority filter
- Create application
- Application detail view
- Edit application
- Assignment/reassignment
- Workflow progression
- Work-item creation and updates
- Activity history
- Synchronization status

## 11. Local setup

### Prerequisites

- Node.js 20+
- Docker Desktop / Docker Engine
- npm

### 1. Start PostgreSQL

```bash
docker compose up -d
```

### 2. Backend

```bash
cd backend
cp .env.example .env
npm install
npx prisma generate
npx prisma migrate dev --name init
npm run seed
npm run dev
```

Backend: `http://localhost:4000`

### 3. Frontend

```bash
cd frontend
cp .env.local.example .env.local
npm install
npm run dev
```

Frontend: `http://localhost:3000`

## 12. Demo credentials

All demo accounts use:

`Password123!`

| Email | Role |
|---|---|
| admin@example.com | ADMIN |
| manager@example.com | MANAGER |
| executive@example.com | EXECUTIVE |

## 13. Useful API endpoints

| Method | Endpoint | Purpose |
|---|---|---|
| POST | `/api/auth/login` | Authenticate |
| GET | `/api/dashboard` | Dashboard metrics |
| GET/POST | `/api/customers` | List/create customers |
| GET/PATCH | `/api/customers/:id` | Customer detail/update |
| GET/POST | `/api/applications` | List/create applications |
| GET/PATCH | `/api/applications/:id` | Application detail/update |
| PATCH | `/api/applications/:id/status` | Workflow transition |
| PATCH | `/api/applications/:id/assignment` | Assign/reassign |
| POST | `/api/applications/:id/work-items` | Create work item |
| PATCH | `/api/work-items/:id` | Update work item |
| POST | `/api/applications/:id/sync` | Retry synchronization |

## 14. Key assumptions and trade-offs

### PostgreSQL

A relational database fits the customer → application → work item/activity relationships and provides transactional consistency.

### Prisma

Prisma provides typed database access and makes the data model easy to explain and evolve during an assessment.

### JWT

JWT is simple for the assessment. A production implementation should use short-lived access tokens, refresh-token rotation and managed secret storage.

### In-process synchronization

The current implementation intentionally avoids unnecessary infrastructure. A production system should use a durable queue because process restarts could otherwise lose an in-flight synchronization trigger.

### Scope-based authorization

Managers are restricted to their team and executives to applications assigned to themselves. This keeps authorization rules explicit and easy to reason about.

## 15. Production improvements

Before broader production deployment I would add:

- Durable message queue and retry worker
- Exponential backoff + dead-letter queue
- Redis only where profiling demonstrates a caching need
- Structured centralized logging
- Metrics, tracing and alerting
- Rate limiting
- Security headers and stronger CORS policy
- Secret manager
- Refresh-token rotation
- Automated unit, integration and E2E tests
- CI/CD with migration checks
- Database backups and recovery testing
- More granular audit logging
- Stronger concurrent editing/version semantics across all mutable resources



## 17. AI and development tools used

AI assistance was used for project scaffolding, implementation suggestions, code review, edge-case analysis and README drafting. Final architecture and implementation decisions were reviewed against the assessment requirements.


