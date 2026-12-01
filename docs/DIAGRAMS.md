# Footbag Website Modernization Project -- Diagrams

Visual aids for understanding the system design. Six diagrams cover production infrastructure, software layer architecture, authentication flows, request routing, read/write request lifecycles, and development environment parity.

**Table of Contents**

1. Production Infrastructure Topology
2. Four-Layer Software Architecture
3. Authentication and Session Flow
4. Request Routing and Dispatch
5. Read and Write Request Flow
6. Development vs Production Environment Parity

---

## Figure 1: Production Infrastructure Topology

```
                        Internet Users
                    (Visitors & Members)

                             │ HTTPS (443)
                             ↓
┌─────────────────────────────────────────────────────────────────────┐
│  AWS CloudFront  (main site + separate archive distribution)        │
│                                                                     │
│  footbag.org  Dynamic HTML    → CachingDisabled → Lightsail origin  │
│  footbag.org  /media-store/*  → query-string cache key → S3 media   │
│  footbag.org  Static assets   → token cache key → Lightsail origin  │
│  archive.*    Archive HTML    → 1yr TTL         → S3 archive bucket │
│                               (CloudFront signed-cookie auth)       │
│  Origin down or 5xx → maintenance page from S3 (us-west-2)          │
└─────────────────────────────────────────────────────────────────────┘
                Route 53 → CloudFront      origin requests (~5%)
                             ↓
╔═════════════════════════════════════════════════════════════════════╗
║  Lightsail 4GB Instance  (us-east-1)                                ║
║                                                                     ║
║  ┌─────────────┐ ┌─────────────┐ ┌─────────────┐ ┌────────┐         ║
║  │    nginx    │ │     web     │ │   worker    │ │ image  │         ║
║  │   128 MB    │→│   512 MB    │ │   384 MB    │ │ 896 MB │         ║
║  │Reverse proxy│ │ Controllers │ │Email outbox │ │ Sharp  │         ║
║  │TLS to origin│ │ Services    │ │Daily jobs   │ │ Photo  │         ║
║  │TLS terminus │ │ db.ts       │ │Transcode    │ │ ffmpeg │         ║
║  └─────────────┘ └─────────────┘ └─────────────┘ └────────┘         ║
║                        │                │              │            ║
║                        └────────────────┘              │            ║
║                                 │                      │            ║
║                   ┌─────────────────────┐              │            ║
║                   │   footbag.db        │              │            ║
║                   │   SQLite database   │              │            ║
║                   │   (all app state    │              │            ║
║                   │    except photos)   │              │            ║
║                   └─────────────────────┘              │            ║
╚═════════════════════════════════════════════════════════════════════╝

    SQLite snapshots (every 5 min)       photo variants (on upload)
             ↓                                      ↓
┌─────────────────────────────────────────────────────────────────────┐
│ S3 primary buckets (us-east-1):                                     │
│    footbag-production-db-snapshots   SQLite snapshots, 2d/30d/400d  │
│    footbag-production-media          photo variants (thumb+display) │
│ Second region (us-west-2):                                          │
│    footbag-production-db-snapshots-dr Object Lock GOVERNANCE, 90d   │
│    footbag-production-media-dr         replica (no lock, erasure)   │
│    footbag-production-archive-dr       replica (no lock, erasure)   │
│    footbag-production-maintenance-page CloudFront error page        │
└─────────────────────────────────────────────────────────────────────┘
┌─────────────────────────────────────────────────────────────────────┐
│ Alarm topics (SNS):                                                 │
│  us-east-1 footbag-production-alarms → alarm mailbox                │
│      ← CloudWatch alarms · Health rule · GuardDuty and Access       │
│        Analyzer findings                                            │
│  us-east-1 footbag-production-alarms-critical → ops-alert group     │
│      ← critical alarms (also sent to the main topic)                │
│  us-east-1 footbag-production-alarms-keyless → alarm mailbox and    │
│            ops-alert group                                          │
│      ← key-disabled and alerting-disabled alarms (topic holds no    │
│        customer key, so disabling the key cannot silence them)      │
│  us-west-2 footbag-production-alarms-usw2 → alarm mailbox and       │
│            ops-alert group                                          │
│      ← Health rule (backup copy of every other Region's events)     │
│      ← replication backlog and stopped alarms (S3 publishes their   │
│        metrics only in the destination region)                      │
│      ← Access Analyzer findings for us-west-2                       │
│  The main and us-west-2 topics also feed the admin alarm queue.     │
└─────────────────────────────────────────────────────────────────────┘
┌─────────────────────────────────────────────────────────────────────┐
│ Audit and access logs (us-east-1):                                  │
│    footbag-production-cloudtrail     AWS API record, 365d, no delete│
│    footbag-production-platform-logs  CloudFront access logs, 90d    │
│    footbag-production-archive-logs   archive access logs, 90d       │
└─────────────────────────────────────────────────────────────────────┘

  AWS managed services (accessed via IAM role — no hardcoded secrets):

┌─────────────────────────────────────────────────────────────────────┐
│  AWS SES         Email delivery  (outbox poll configurable; default 30s) │
│  AWS KMS         JWT signing (asymmetric) · ballot encryption       │
│  Parameter Store Stripe API keys · webhook secrets (not JWT)        │
│  CloudWatch      Logs · metrics · backup-age alarm (>15 min)        │
│  CloudTrail      AWS API record · twelve audit alarms               │
│  GuardDuty       Threat findings (S3 protection) → alarm email      │
│  Access Analyzer External-access findings, us-east-1 and us-west-2  │
│                  → alarm email                                      │
└─────────────────────────────────────────────────────────────────────┘
```

**Caption:** The main site is served by one CloudFront distribution with different cache behaviors per path: dynamic HTML and static assets both route to the Lightsail origin (static assets cache-busted by a content-hash version token in the query string); the legacy archive is served by a separate CloudFront distribution backed by its own S3 bucket and protected by signed cookies (DD §6.4). The Lightsail instance runs four Docker containers sharing a local SQLite database file. The worker and web containers both access `footbag.db` directly; the image container is isolated with no database access. Photos live in a dedicated S3 bucket and are never stored in SQLite. The maintenance page CloudFront serves when the origin fails lives in an S3 bucket in us-west-2, and a second AWS Health rule there emails the backup copy of Health events AWS delivers to that region, so both the fallback page and notice of an AWS-side problem keep working when us-east-1 is down; the platform itself runs only in us-east-1, with no standby in the second region. The us-west-2 alarm topic also carries the alarms on the replication backlog and latency of the backup buckets, metrics S3 publishes only in the destination bucket's region, and the findings of a second Access Analyzer that watches the policies on those buckets; like the main topic, it emails the alarm mailbox and feeds the admin alarm queue. Runtime AWS service integrations use IAM roles with no hardcoded secrets. Host shell access uses hardened SSH: administrators to the shared `footbag` account with their own keys, dev-and-testers to their own named staging accounts.

---

## Figure 2: Four-Layer Software Architecture

```
  Browser  (HTTP request / form submit / AJAX)

  ↓
╔═════════════════════════════════════════════════════════════════════╗
║  PRESENTATION LAYER                                                 ║
║                                                                     ║
║  Handlebars .hbs templates                                          ║
║  • Renders HTML from view model (plain JS object, no HTTP types)    ║
║  • No business logic · no database access · no service calls        ║
║  • TypeScript required for interactive features (form validation,   ║
║    autocomplete, previews); forms submit via native browser POST    ║
╚═════════════════════════════════════════════════════════════════════╝

  ↑  viewModel  (assembled by controller, after service call)

╔═════════════════════════════════════════════════════════════════════╗
║  CONTROLLER LAYER  (Express route handlers)                         ║
║                                                                     ║
║  • Parse + validate request body  (Zod — compile + runtime)         ║
║  • Verify JWT signature  (KMS public key, cached at startup)        ║
║  • Read member from db → compare passwordVersion field              ║
║    (mismatch → clear cookie, 401, redirect /login)                  ║
║  • Authorize: tier / role / resource ownership                      ║
║  • Call service method(s) with typed domain objects                 ║
║  • Assemble view model → render template  OR  return JSON           ║
║  • On version conflict: return 409 with diff view                   ║
║  • Zero business logic lives in this layer                          ║
╚═════════════════════════════════════════════════════════════════════╝

  ↕  domain objects  (no HTTP types cross this boundary)

╔═════════════════════════════════════════════════════════════════════╗
║  SERVICE LAYER  (all business logic)                                ║
║                                                                     ║
║  • Authorization checks beyond basic auth                           ║
║  • Business rules, constraints, state machine transitions           ║
║  • Call db.ts prepared statements for reads and writes              ║
║  • Wrap multi-step writes in  transaction()  helper                 ║
║  • INSERT into outbox within same transaction as the write          ║
║  • INSERT into audit_entries on each audited state change           ║
║  • Never touches  req / res / cookies / HTTP headers                ║
╚═════════════════════════════════════════════════════════════════════╝

  ↕  SQL params / rows  |  adapter interface calls

╔═════════════════════════════════════════════════════════════════════╗
║  INFRASTRUCTURE LAYER                                               ║
║                                                                     ║
║  db.ts — single module exporting all prepared statements:           ║
║    queries.memberByEmail.get(email)                                 ║
║    queries.eventsByOrganizer.all(memberId)                          ║
║    queries.createEvent.run(data)                                    ║
║    transaction(() => { /* all db ops sync; async after */ })        ║
║                                                                     ║
║  Adapters  (same interface; implementation switches by env):        ║
║    SesAdapter  ·  MediaStorageAdapter  ·  PaymentAdapter            ║
║    SecretsAdapter  ·  JwtSigningAdapter  ·  SafeBrowsingAdapter     ║
║    CaptchaAdapter  ·  HttpReachabilityAdapter                       ║
║    ImageProcessingAdapter  ·  VideoTranscodingAdapter               ║
║    BallotEncryptionAdapter                                          ║
╚═════════════════════════════════════════════════════════════════════╝

  ↕

  SQLite (footbag.db) · S3 (photos) · KMS · SES · Stripe
```

**Caption:** The codebase is organized into four strict layers with enforced boundaries. Presentation templates never call services. Controllers contain zero business logic; they orchestrate but do not decide. Services implement all rules and call `db.ts` prepared statements directly; they never touch HTTP objects. The infrastructure layer is the only place external services are invoked, and every external dependency has a swappable adapter so the system runs identically in development without AWS credentials.

---

## Figure 3: Authentication and Session Flow

```
════════════════════════════  LOGIN FLOW  ═════════════════════════════

  Browser:  POST /auth/login  { email, password }
  (No CSRF token needed; SameSite=Lax blocks cross-site POST, Origin pinning blocks same-site subdomain POST)
  ↓
┌─────────────────────────────────────────────────────────────────────┐
│  web Controller                                                     │
│  1. Rate limit: 10 attempts / 15 min per email + IP                 │
│  2. Validate input: email format, password length  (Zod)            │
└─────────────────────────────────────────────────────────────────────┘
  ↓
┌─────────────────────────────────────────────────────────────────────┐
│  identityAccessService                                              │
│  3. memberByEmail.get(email) → row or null  [excludes deceased]     │
│  4. Not found?  → generic 'invalid credentials' error               │
│     (same message as wrong password — prevents enumeration)         │
│  5. Compare submitted password against stored passwordHash:         │
│       argon2id                                                      │
│       timing-safe comparison — prevents timing attacks              │
│  6. Hash mismatch?  → same generic error                            │
└─────────────────────────────────────────────────────────────────────┘
  ↓
┌─────────────────────────────────────────────────────────────────────┐
│  Generate JWT  (signed via  kms:Sign  — key never leaves KMS)       │
│    (kid: the key ID for rotation, rides in the JOSE header)         │
│  {                                                                  │
│    sub:             "uuid",        // member id                     │
│    passwordVersion: 4,             // incremented on pwd change     │
│    role:            "member",      // routing hint ("admin" if so)  │
│    iat:             1234567890,    // issued-at timestamp           │
│    exp:             1234654290,    // iat + jwt_expiry_hours × 3600 │
│  }                                                                  │
│                                                                     │
│  Set-Cookie: __Host-footbag_session=<JWT>                           │
│    HttpOnly · Secure · SameSite=Lax · Max-Age: same lifetime        │
└─────────────────────────────────────────────────────────────────────┘

  Browser: 303 → /members/{slug}   +   session cookie set

════════════════════  AUTHENTICATED REQUEST FLOW  ═════════════════════

  Browser:  GET /events/123   Cookie: __Host-footbag_session=<JWT>
  ↓
┌─────────────────────────────────────────────────────────────────────┐
│  web Controller  (runs on every protected route)                    │
│  1. Extract JWT from session cookie                                 │
│  2. Verify signature  (KMS public key, cached at startup)           │
│  3. Check exp claim — reject if expired                             │
│  4. queries.memberById.get(memberId)  →  current member row         │
│  5. Compare JWT.passwordVersion  vs  member.passwordVersion         │
│       Mismatch → clear cookie · 401 · redirect to /login            │
│       Match   → session valid; use db row for authorization         │
└─────────────────────────────────────────────────────────────────────┘

  Request proceeds to service layer with authenticated member context

═══════════════════════  PASSWORD CHANGE FLOW  ════════════════════════

  Browser:  POST /members/:memberKey/edit/password  { oldPassword, newPassword, confirmPassword }
  ↓
┌─────────────────────────────────────────────────────────────────────┐
│  identityAccessService  (inside a db transaction)                   │
│  1. Verify oldPassword  (same argon2id check as login)              │
│  2. Hash newPassword with argon2id                                  │
│  3. transaction(() => {                                             │
│       queries.updateMemberPassword.run({                            │
│         passwordHash:    <new argon2id hash>,                       │
│         passwordVersion: member.passwordVersion + 1,  ← KEY         │
│         updatedAt:       now,                                       │
│       }, memberId)                                                  │
│       appendAuditEntry({ actionType: 'auth.password_change' })      │
│     })                                                              │
│  4. Issue fresh JWT for current device  (new passwordVersion)       │
└─────────────────────────────────────────────────────────────────────┘
  ↓
┌─────────────────────────────────────────────────────────────────────┐
│  memberController  (after the service returns)                      │
│  5. Set-Cookie: __Host-footbag_session=<new JWT>                    │
│     HttpOnly · Secure · SameSite=Lax                                │
└─────────────────────────────────────────────────────────────────────┘

  Effect: all other devices receive 401 on next request.
  Their JWT.passwordVersion no longer matches the db value.
  Current device stays logged in — response carries fresh JWT.
```

**Caption:** Login signs a JWT via AWS KMS (`kms:Sign`); the signing key never leaves KMS. The token carries a `passwordVersion` field that enables immediate cross-device logout: every authenticated request reads the member row from SQLite and compares the JWT's `passwordVersion` against the current database value. A mismatch immediately invalidates all sessions without maintaining a token blacklist. On password change, a fresh JWT with the new `passwordVersion` is issued to the current device so it remains logged in; all other devices are rejected on their next request. Cookies are `SameSite=Lax`; combined with strict HTTP verb discipline and Origin-header pinning on state-changing requests, this provides full CSRF protection without synchronizer tokens.

---

## Figure 4: Request Routing and Dispatch

```
  Note: these are Express route handlers for server-rendered pages,
  forms, and required callbacks — not a public REST API. JSON is
  returned only on designated webhook and AJAX endpoints. Route paths
  and handler names below are illustrative; the live route list is in
  src/routes/publicRoutes.ts.

  All requests → nginx → web container
┌─────────────────────────────────────────────────────────────────────┐
│  nginx  (reverse proxy)                                             │
│  CloudFront edge:    AWS Shield Standard DDoS protection            │
│  App service layer: per-account/per-IP rate limiting                │
│  nginx:             origin-verify gate, upstream Host pinning       │
└─────────────────────────────────────────────────────────────────────┘
  ↓
┌─────────────────────────────────────────────────────────────────────┐
│  Express Router  (maps URL + HTTP method → controller function)     │
│                                                                     │
│  [A] Protected browser routes  (JWT required)                       │
│    GET  /events/:id         →  EventController.getEvent             │
│    GET  /events             →  EventController.listEvents           │
│    POST /events             →  EventController.createEvent          │
│    POST /events/:id         →  EventController.updateEvent          │
│    POST /members/:memberKey/edit/password                           │
│                             →  MemberController.postPasswordEdit    │
│    POST /media/upload       →  MediaController.upload               │
│    …                                                                │
│                                                                     │
│  [B] Public browser routes  (no JWT required)                       │
│    GET  /events (public listings)  →  EventController.listEvents    │
│    POST /auth/login               →  AuthController.login           │
│    POST /auth/logout              →  AuthController.logout          │
│    GET  /health/live · /health/ready  →  HealthController           │
│    …                                                                │
│                                                                     │
│  [C] Webhook / JSON callbacks  (signature auth, not JWT)            │
│    POST /stripe/webhook    →  PaymentController.webhook             │
│    Mail feedback arrives on a queue the background worker polls     │
│    …  (no Handlebars rendering; JSON response; no cookie check)     │
└─────────────────────────────────────────────────────────────────────┘
  ↓
┌─────────────────────────────────────────────────────────────────────┐
│  [A] Protected browser pipeline                                     │
│  1. JWT verify + passwordVersion check  (see Figure 3)              │
│     Origin/Referer allowlist validation for state-changing POSTs    │
│  2. Authorize: tier / role / resource ownership                     │
│  3. Validate request body  (Zod schema)                             │
│  4. Call service method(s)                                          │
│  5. Render Handlebars template → 200 HTML                           │
│     (POST → 303 Redirect → GET for all state-changing forms)        │
│                                                                     │
│  [B] Public browser pipeline                                        │
│  1. No JWT required; rate limiting still applies                    │
│  2. Validate request body  (Zod schema)                             │
│  3. Call service method(s)                                          │
│  4. Render Handlebars template → 200 HTML                           │
│                                                                     │
│  [C] Webhook pipeline                                               │
│  1. Validate payload signature  (HMAC or provider SDK)              │
│  2. No cookie, no session, no Handlebars                            │
│  3. Idempotency check  (stripe_events table)                        │
│  4. Call service method(s)                                          │
│  5. Return JSON  200 / 400 / 409                                    │
└─────────────────────────────────────────────────────────────────────┘

┌──────────────────┬─────────────────────────┬────────────────────────┐
│  SUCCESS         │  STALE FORM [A only]    │  NOT AUTHENTICATED     │
│  200 HTML page   │  409 + diff view:       │  302 → /login?         │
│  or 303 redirect │  reload + reconcile     │  return=<orig URL>     │
└──────────────────┴─────────────────────────┴────────────────────────┘

  For POST /media/upload [A], step 4 routes to the image container:

┌─────────────────────────────────────────────────────────────────────┐
│  web container  →  image container  (internal Docker network)       │
│  Sends raw uploaded bytes; receives two processed variants.         │
│  image container has NO access to SQLite or other services.         │
└─────────────────────────────────────────────────────────────────────┘
```

**Caption:** These are Express route handlers for server-rendered pages and required callbacks; not a public REST API. Routes fall into three lanes with different authentication and response rules: protected browser routes use JWT + session validation and render Handlebars HTML with POST-Redirect-GET; public browser routes (login page, health checks) skip JWT; webhook callbacks use payload signature verification instead of cookies and return JSON only. Security controls are layered: AWS Shield Standard at CloudFront handles volumetric DDoS, the app service layer handles per-account rate limiting, and each lane handles its own auth check. The 409 stale-form outcome is an application-level UX reconciliation tool; SQLite ACID transactions provide the actual write safety guarantee.

---

## Figure 5: Read and Write Request Flow

```
════════════════  READ PATH  (e.g.  GET /events/123)  ═════════════════

  Two distinct cases depending on whether the request is authenticated:

  PUBLIC REQUEST  (no session cookie — visitor browsing)
  ↓
┌─────────────────────────────────────────────────────────────────────┐
│  CloudFront default behavior: Managed-CachingDisabled               │
│  HTML always forwarded to Lightsail origin (no edge caching)        │
└─────────────────────────────────────────────────────────────────────┘
  ↓
┌─────────────────────────────────────────────────────────────────────┐
│  Controller → EventService.getEvent(eventId, null)                  │
│  Returns public view; emits Cache-Control: max-age=300              │
│  (browser may cache; CloudFront does not)                           │
└─────────────────────────────────────────────────────────────────────┘

  AUTHENTICATED REQUEST  (session cookie present — logged-in member)
  ↓
┌─────────────────────────────────────────────────────────────────────┐
│  CloudFront forwards to origin (CachingDisabled applies to all HTML)│
└─────────────────────────────────────────────────────────────────────┘
  ↓
┌─────────────────────────────────────────────────────────────────────┐
│  Controller  (JWT verify + passwordVersion check — see Figure 3)    │
│  → EventService.getEvent(eventId, member)                           │
└─────────────────────────────────────────────────────────────────────┘
  ↓
┌─────────────────────────────────────────────────────────────────────┐
│  EventService  (no HTTP types, no req/res)                          │
│  1. queries.eventById.get(eventId)  →  event row                    │
│  2. Authorize: can this member view this event?                     │
│  3. Compute derived fields; filter by member tier/role              │
│  4. Return typed Event domain object                                │
└─────────────────────────────────────────────────────────────────────┘
  ↓
┌─────────────────────────────────────────────────────────────────────┐
│  Controller  (assembles view model, renders template)               │
│  5. Build viewModel  (adds UI flags: canEdit, isOrganizer…)         │
│  6. res.render('event-detail', viewModel)                           │
│  7. Set Cache-Control: private, no-store                            │
│     (personalized — must not be cached at edge or shared)           │
└─────────────────────────────────────────────────────────────────────┘

  Browser: 200 HTML response

════════  WRITE PATH  (e.g.  POST /events/123 — update event)  ════════

  Browser:  POST /events/123  { title, description, expectedVersion: 5 }
  Cookie:   __Host-footbag_session=<JWT>  |  SameSite=Lax + Origin pin block CSRF
  ↓
┌─────────────────────────────────────────────────────────────────────┐
│  CloudFront → nginx → web container                                 │
│  (write requests bypass CDN cache automatically)                    │
└─────────────────────────────────────────────────────────────────────┘
  ↓
┌─────────────────────────────────────────────────────────────────────┐
│  Controller  (JWT verify + passwordVersion + Zod validation)        │
│  → EventService.updateEvent(eventId, data, expectedVersion, member) │
└─────────────────────────────────────────────────────────────────────┘
  ↓
┌─────────────────────────────────────────────────────────────────────┐
│  EventService  (all inside one db transaction)                      │
│  1. queries.eventById.get(eventId)  →  current row                  │
│  2. Stale-form check:  row.version === expectedVersion ?            │
│     Mismatch → throw ConflictError (409)  ← UX reconciliation;      │
│     the entity changed since the form was loaded; show diff         │
│     (SQLite ACID transaction provides actual write-safety)          │
│  3. Validate business rules (date logic, status transitions…)       │
│  4. transaction(() => {                                             │
│       queries.updateEvent.run(newData, eventId)                     │
│       appendAuditEntry({ actionType: 'event.update', … })           │
│       queries.insertOutbox.run(notification)  // if needed          │
│     })  // COMMIT; async ops (S3 etc.) run after commit             │
└─────────────────────────────────────────────────────────────────────┘
  ↓
┌─────────────────────────────────────────────────────────────────────┐
│  Controller  (after successful commit)                              │
│  res.redirect(303, '/events/' + eventId)                            │
│  (POST → Redirect → GET pattern: stops refresh re-posts)            │
└─────────────────────────────────────────────────────────────────────┘

  Browser: 303 → GET /events/123  (fresh read, new version visible)
  Other users see update on next page load (HTML not edge-cached)
```

**Caption:** The read path has two distinct cases at the origin. CloudFront's default behavior uses `Managed-CachingDisabled`, so HTML is not cached at the edge regardless of auth state; the cache decision lives entirely at origin. Authenticated requests must return `Cache-Control: private, no-store` from origin to prevent any browser or downstream cache from storing personalized view models. The write path uses SQLite ACID transactions for write safety; all database work commits atomically. The 409 stale-form path is a UX reconciliation tool: if a form was loaded before another user changed the entity, the controller detects the version mismatch and shows a diff to reconcile, but this is separate from the database-level write safety that SQLite transactions provide.

---

## Figure 6: Development vs Production Environment Parity

```
══════════════════  IDENTICAL IN BOTH ENVIRONMENTS  ═══════════════════

┌─────────────────────────────────────────────────────────────────────┐
│  • Same four Docker containers  (nginx · web · worker · image)      │
│  • Same SQLite schema (schema.sql bootstrap, no migrations)         │
│  • Same db.ts module with all prepared statements                   │
│  • Same service layer code  (identityAccessService, etc.)           │
│  • Same controllers and Handlebars templates                        │
│  • Same test suite; CI contract tests verify stub correctness       │
└─────────────────────────────────────────────────────────────────────┘

════════════  ADAPTER SWITCHES  (controlled by NODE_ENV)  ═════════════

┌─────────────────────────────────────────────────────────────────────┐
│  Adapter                  Production                Development     │
│  ───────────────────────────────────────────────────────────────────│
│  SesAdapter              LiveSesAdapter             StubSesAdapter  │
│  MediaStorageAdapter     S3 (staging/prod impl)     LocalFS impl    │
│  PaymentAdapter          Stripe live/test SDK       Configurable mock│
│  SecretsAdapter          LiveSecretsAdapter (SSM)   StubSecretsAdapter│
│  JwtSigningAdapter       createKmsJwtAdapter (KMS RS256) createLocalJwtAdapter (RS256)│
│  BallotEncryptionAdapter KMS envelope encryption     local-keyed (dev/test)│
│  SafeBrowsingAdapter     LiveSafeBrowsingAdapter    StubSafeBrowsingAdapter│
│  CaptchaAdapter          createLiveCaptchaAdapter (Turnstile) createStubCaptchaAdapter│
│  HttpReachabilityAdapter LiveHttpReachabilityAdapter StubHttpReachabilityAdapter│
│  ImageProcessingAdapter  HttpImageAdapter           HttpImageAdapter│
│  VideoTranscodingAdapter HttpVideoTranscodingAdapter HttpVideoTranscodingAdapter│
└─────────────────────────────────────────────────────────────────────┘

Staging uses the Production column for every adapter except `SesAdapter` and `CaptchaAdapter`, which use the stub on staging (DD §5.3, §5.6): staging runs in production mode but never sends real mail or calls live Turnstile.

═══════════════════════════  NOT SWITCHED  ════════════════════════════

┌─────────────────────────────────────────────────────────────────────┐
│  SQLite database                                                    │
│    Same footbag.db schema and db.ts on local filesystem.            │
│    S3 backup is environment-aware via MEDIA_STORAGE_ADAPTER and     │
│    OperationsPlatformService config; disabled by default in dev.    │
│    Initial schema bootstrap from schema.sql; no migration chain in  │
│    scope (DD §1.1).                                                 │
│                                                                     │
│  Image processing                                                   │
│    Same image container with Sharp — identical re-encoding.         │
│    MediaStorageAdapter routes output to local filesystem in dev.    │
└─────────────────────────────────────────────────────────────────────┘

┌─────────────────────────────────────────────────────────────────────┐
│  Default dev mode: no AWS credentials needed.                       │
│  Hybrid mode: set  AWS_PROFILE  to connect to real AWS services.    │
│  CI runs contract tests against stubs on every commit.              │
│  Pre-release: same tests run against real AWS services.             │
└─────────────────────────────────────────────────────────────────────┘
```

**Caption:** Every adapter has two implementations behind the same TypeScript interface: a production implementation that calls the real AWS service, and a development stub that works without credentials. The SQLite database and all four Docker containers run identically in both environments; only the adapter wiring changes. Contract tests in CI verify that each stub faithfully implements its production counterpart's behaviour. A developer can clone the repo, run `docker compose up`, and have a fully functional local system without any AWS account.


*END OF DIAGRAMS DOCUMENT*
