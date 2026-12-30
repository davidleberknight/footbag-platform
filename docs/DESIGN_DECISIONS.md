# Footbag Website Modernization Project -- Design Decisions

**Document Purpose:**

This document captures technical decisions and rationale so that volunteers can understand why the design is the way it is, what trade-offs were made, and how future changes should be evaluated. Explains why major choices were made and which constraints are intentional. Source of Truth for technical and security design commitments from which the technical requirements follow. 

Scoping note: Numeric values in this document may represent fixed technical constants, deployment/infrastructure resource allocations and thresholds, or implementation notes. For Administrator-configurable operational, security, reminder, pricing, and retention values, normative defaults are defined in the User Stories document and loaded via configuration seeds. DD may describe parameterization, ranges, and ownership, but if a value is Administrator-configurable, DD does not define the normative default. Any numeric value in this document that conflicts with the User Stories normative defaults section is an error; User Stories wins.

Version markers: a section headed `<< V2 SCOPE >>` or `<< V3 SCOPE >>` is design intent for a
post-launch build and is not part of the v1 launch; a section with no marker is v1. Everything
ships at launch except the items on the deferral list, which is decided and recorded in
`V2_SCOPE.md` (private GitHub repo); `docs/USER_STORIES.md` §1.3 summarizes it. This document
follows the allocation rather than setting it.

Current implementation status and accepted temporary deviations are tracked in the maintainers' private tracker. This document is the long-term architecture reference only.

Established practice: where it applies, the design follows the AWS Well-Architected Framework, and elsewhere the established security and technology best practice for each area, such as OWASP guidance for web application security and a vendor's own published guidance for its service or library. Where a decision here is silent or unclear on such a point, that practice is the intent, established from its current published source rather than from recollection. A decision that departs from it says so, with its reason and remaining risk, rather than claiming compliance.

## Table of Contents

- [1. Architectural Foundations](#1-architectural-foundations)
  - [1.1 SQLite Database](#11-sqlite-database)
  - [1.2 Backup Strategy](#12-backup-strategy)
  - [1.3 Transaction Model](#13-transaction-model)
  - [1.4 Development Parity](#14-development-parity)
  - [1.5 Media Data in S3](#15-media-data-in-s3)
  - [1.6 Single Lightsail Instance behind CloudFront](#16-single-lightsail-instance-behind-cloudfront)
  - [1.7 Docker Containers](#17-docker-containers)
  - [1.8 Container Memory Allocation](#18-container-memory-allocation)
  - [1.9 Layered Architecture: Controllers, Services, Middleware, Adapters](#19-layered-architecture-controllers-services-middleware-adapters)
  - [1.10 Code-primary Rule Home with Markdown Overview](#110-code-primary-rule-home-with-markdown-overview)
  - [1.11 Configuration Model](#111-configuration-model)
  - [1.12 Internal-only Subtrees](#112-internal-only-subtrees)
  - [1.13 Curator Content Source of Truth](#113-curator-content-source-of-truth)
  - [1.14 Test-data Harness](#114-test-data-harness)
  - [1.15 Convention and Invariant Gates](#115-convention-and-invariant-gates)
  - [1.16 Multi-repository Structure and Companion-checkout Convention](#116-multi-repository-structure-and-companion-checkout-convention)
  - [1.17 Deploy-time Host Value Ownership](#117-deploy-time-host-value-ownership)
  - [1.18 Migrations and Non-production Databases with a Live Production Database](#118-migrations-and-non-production-databases-with-a-live-production-database)
- [2. Data Model](#2-data-model)
  - [2.1 Schema and Versioning](#21-schema-and-versioning)
  - [2.2 Data Access Pattern](#22-data-access-pattern)
  - [2.3 Soft Deletes](#23-soft-deletes)
    - [Retention policy](#retention-policy)
  - [2.4 Member, Legacy Member, and Historical Person Entity Types](#24-member-legacy-member-and-historical-person-entity-types)
  - [2.5 Immutable Audit Logs with Privacy-safe Fields](#25-immutable-audit-logs-with-privacy-safe-fields)
  - [2.6 Hashtags and Media](#26-hashtags-and-media)
  - [2.7 Encryption at Rest](#27-encryption-at-rest)
  - [2.8 System Member Account](#28-system-member-account)
  - [2.9 Administrator Role Lifecycle](#29-administrator-role-lifecycle)
  - [2.10 Member Name Model](#210-member-name-model)
  - [2.11 Competition History Fields](#211-competition-history-fields)
  - [2.12 Groups, and the Board's Record](#212-groups-and-the-boards-record)
  - [2.13 Administrator Correction of Member-generated Data](#213-administrator-correction-of-member-generated-data)
- [3. Security, Authentication, and Sessions](#3-security-authentication-and-sessions)
  - [3.1 Password Hashing](#31-password-hashing)
  - [3.2 JWT sessions](#32-jwt-sessions)
  - [3.3 CSRF Protection via SameSite Cookies and Origin Pinning](#33-csrf-protection-via-samesite-cookies-and-origin-pinning)
  - [3.4 JWT Token Lifecycle and Configuration](#34-jwt-token-lifecycle-and-configuration)
  - [3.5 JWT Signing with AWS KMS Asymmetric Keys](#35-jwt-signing-with-aws-kms-asymmetric-keys)
  - [3.6 Secrets Management via AWS Parameter Store](#36-secrets-management-via-aws-parameter-store)
  - [3.7 Ballot Encryption with AWS KMS](#37-ballot-encryption-with-aws-kms)
  - [3.8 Account Security Tokens](#38-account-security-tokens)
  - [3.9 Security, Privacy, and Historical Record Governance](#39-security-privacy-and-historical-record-governance)
  - [3.10 Trust-proxy strategy](#310-trust-proxy-strategy)
  - [3.11 Origin-verify shared-secret gate](#311-origin-verify-shared-secret-gate)
  - [3.12 Security header layering](#312-security-header-layering)
  - [3.13 Host header pinning at nginx](#313-host-header-pinning-at-nginx)
  - [3.14 Input Validation Strategy](#314-input-validation-strategy)
  - [3.15 Text Sanitization Pipeline](#315-text-sanitization-pipeline)
  - [3.16 Display Name Homograph Protection](#316-display-name-homograph-protection)
  - [3.17 External URL Validation](#317-external-url-validation)
- [4. Front-End / UI Technology](#4-front-end--ui-technology)
  - [4.1 Server-rendered HTML with Handlebars Templates](#41-server-rendered-html-with-handlebars-templates)
  - [4.2 JavaScript as Progressive Enhancement](#42-javascript-as-progressive-enhancement)
  - [4.3 Explicit UI Restrictions](#43-explicit-ui-restrictions)
  - [4.4 Accessible, Responsive HTML-first Design](#44-accessible-responsive-html-first-design)
  - [4.5 Front-end TypeScript for Interactivity](#45-front-end-typescript-for-interactivity)
  - [4.6 One Type System with Body-font Notation](#46-one-type-system-with-body-font-notation)
  - [4.7 Canonical Responsive Breakpoints](#47-canonical-responsive-breakpoints)
  - [4.8 Stylesheet Convention Gates](#48-stylesheet-convention-gates)
  - [4.9 One Public Rendering Standard](#49-one-public-rendering-standard)
  - [4.10 Search-engine and Crawler Readiness](#410-search-engine-and-crawler-readiness)
  - [4.11 Static-Asset Fingerprinting](#411-static-asset-fingerprinting)
  - [4.12 Bounded Type-Size Ramp](#412-bounded-type-size-ramp)
  - [4.13 Text Width](#413-text-width)
  - [4.14 Link and Disclosure Affordances](#414-link-and-disclosure-affordances)
  - [4.15 Callout and Box Policy](#415-callout-and-box-policy)
- [5. Back-End Services and Patterns](#5-back-end-services-and-patterns)
  - [5.1 Node.js with TypeScript](#51-nodejs-with-typescript)
  - [5.2 Express-based HTTP Controllers](#52-express-based-http-controllers)
  - [5.3 Dedicated Adapters for External Services](#53-dedicated-adapters-for-external-services)
  - [5.4 Outbox Pattern for Emails](#54-outbox-pattern-for-emails)
  - [5.5 Canonical Email Addresses](#55-canonical-email-addresses)
  - [5.6 Dev and Staging Email Preview](#56-dev-and-staging-email-preview)
  - [5.7 Adapter contract parity for security-sensitive paths](#57-adapter-contract-parity-for-security-sensitive-paths)
  - [5.8 Arming Switches](#58-arming-switches)
  - [5.9 Member Action Sources](#59-member-action-sources)
  - [5.10 Admin Work-Queue Task Types](#510-admin-work-queue-task-types)
  - [5.11 Every GET Is Read-only](#511-every-get-is-read-only)
  - [5.12 Every State-changing Action Is Safe to Submit Twice](#512-every-state-changing-action-is-safe-to-submit-twice)
  - [5.13 Background Jobs](#513-background-jobs)
- [6. External Services and Integrations](#6-external-services-and-integrations)
  - [6.1 Stripe Payments](#61-stripe-payments)
  - [6.2 CloudFront CDN](#62-cloudfront-cdn)
  - [6.3 CloudFront Error Pages](#63-cloudfront-error-pages)
  - [6.4 Legacy Archive (old footbag.org)](#64-legacy-archive-old-footbagorg)
  - [6.5 Legacy Data Migration](#65-legacy-data-migration)
  - [6.5a Sealed Legacy Email Archive](#65a-sealed-legacy-email-archive)
  - [6.6 AWS Service Integration](#66-aws-service-integration)
  - [6.7 Static Assets and CDN Strategy](#67-static-assets-and-cdn-strategy)
  - [6.8 Image Processing](#68-image-processing)
  - [6.9 Voting](#69-voting)
  - [6.10 Stripe webhook signing secret environment scope](#610-stripe-webhook-signing-secret-environment-scope)
  - [6.10a PayPal Payments](#610a-paypal-payments)
  - [6.10b PayPal webhook verification and environment scope](#610b-paypal-webhook-verification-and-environment-scope)
  - [6.11 How the `footbag.org` Namespace Is Served](#611-how-the-footbagorg-namespace-is-served)
  - [6.12 Legacy Independence at Go-Live](#612-legacy-independence-at-go-live)
  - [6.13 The Closed `footbag.org` Namespace](#613-the-closed-footbagorg-namespace)
- [7. DevOps](#7-devops)
  - [7.1 Dev/Prod Parity](#71-devprod-parity)
  - [7.2 AWS Lightsail and Credentials](#72-aws-lightsail-and-credentials)
  - [7.3 Docker](#73-docker)
  - [7.4 GitHub](#74-github)
  - [7.5 Local Development](#75-local-development)
  - [7.6 Health Endpoints](#76-health-endpoints)
  - [7.7 Environment Naming Convention](#77-environment-naming-convention)
  - [7.8 Security Patching](#78-security-patching)
  - [7.9 Production Release Gate](#79-production-release-gate)
- [8. Logging, Monitoring & Abuse Prevention](#8-logging-monitoring--abuse-prevention)
  - [8.1 Structured Logging](#81-structured-logging)
  - [8.2 Monitoring and Alerting](#82-monitoring-and-alerting)
  - [8.3 Rate Limiting and Abuse Prevention](#83-rate-limiting-and-abuse-prevention)
  - [8.4 Content Moderation Policy](#84-content-moderation-policy)
- [9. Performance, Cost and Scalability](#9-performance-cost-and-scalability)
  - [9.1 Performance Target Architecture](#91-performance-target-architecture)
  - [9.2 Cost Constraints](#92-cost-constraints)
  - [9.3 Scalability](#93-scalability)
  - [9.4 Backup and Recovery](#94-backup-and-recovery)
  - [9.5 Failure Modes](#95-failure-modes)
  - [9.6 Infrastructure as Code](#96-infrastructure-as-code)
  - [9.7 High Availability and Recovery](#97-high-availability-and-recovery)
  - [9.8 Monitoring and Alerting](#98-monitoring-and-alerting)

# 1. Architectural Foundations

## 1.1 SQLite Database

All application state (except media objects) are stored in a single SQLite database file (footbag.db). All data access occurs through single database module (db.ts) that exports database connection, prepared SQL statements, and transaction helper. Services call prepared statements directly with parameters (see below for the Data Access Pattern). All statements prepared once at startup for maximum performance. Unless explicitly noted for integrity or tamper-resistance reasons, the database enforces structural integrity while application services enforce workflow and business rules, the goal being to keep the database as simple as possible.

Configuration: the platform uses only 5 startup configuration PRAGMAs. Operational PRAGMAs like wal_checkpoint (used at shutdown and before a migration) are executed at runtime and are separate from these 5 startup settings:

- journal_mode=WAL: Write-Ahead Logging for concurrent reads during writes.

- foreign_keys=ON: Enforces referential integrity (prevents orphaned records).

- busy_timeout=5000: Wait 5 seconds when database is locked before timing out.

- synchronous=NORMAL: Safe with WAL mode, provides faster writes.

- cache_size=-64000: Allocates 64MB memory for faster reads.

**Rationale:**

Query Performance: SQL with indexes provides sub-100ms queries vs O(n) file scans. Indexes added reactively when queries exceed 500ms.

Transaction Safety: ACID guarantees replace complex optimistic locking. SQLite serializes transactions automatically.

Data Integrity: Foreign key constraints (ON DELETE NO ACTION) enforced by database. Member grace-period deletion via views prevents accidental exposure of deleted member records.

Simplicity: Single file, 5 PRAGMAs, no cluster, no Litestream sidecar, zero service fees. Inspectable with sqlite3 CLI. One dependency (better-sqlite3).

Operational Simplicity: No database server, no connection pooling, no replication lag. Backup is file upload. Recovery is download + restart (RTO ~5 minutes). Migrations require maintenance window (acceptable for community site).

Cost: about \$1/month S3 backup storage (per the backup decision). No RDS, no per-connection charges, no IOPS fees.

Prepared Statement Performance: Statements compiled once at startup eliminates repeated SQL parsing overhead. Official SQLite-recommended pattern. better-sqlite3 auto-resets statements after execution for immediate reuse.

Single Module Organization: All queries visible in one file. Easy to grep for "WHERE email". Descriptive names enable IDE autocomplete. Manageable for small volunteer team. Repository classes would add value at 500+ queries with large team, but add unnecessary complexity here.

**Trade-offs:**

Single-Writer: One write transaction at a time. Acceptable because expected write volume is low for the community site, read-heavy pages can be served efficiently via caching, and WAL allows unlimited concurrent reads.

SQL Knowledge Required: Volunteers need basic SQL for queries and migrations. Acceptable trade-off for performance and integrity. sqlite3 CLI widely known.

Migrations Require Maintenance: Brief downtime acceptable for community site. Backward-compatible migrations preferred.

Local Database Unencrypted: SQLite file on the instance is unencrypted at rest (S3 backups are encrypted). This is an explicit trade-off for non-regulated data. Mitigations: restrict instance access (SSH/IAM), keep the instance private where feasible, apply OS security updates, limit who can access backups, and rely on encrypted backups and short backup retention.

No Encapsulation: Services access prepared statements directly. Code review catches violations. Acceptable for small volunteer team, risky for large team.

Synchronous Transactions Only: Cannot span async operations. Services must batch database work, commit, then do async. better-sqlite3 design constraint but also best practice for minimizing lock contention.

**Impact:**

Database Module: Single db.ts exports connection with PRAGMAs, prepared statements grouped by domain (members, events, registrations, etc.), transaction helper. Statements ordered: reads, writes, counts. Complex queries include inline SQL comments.

Service Layer: Import db module, call queries.memberByEmail.get(email), wrap multi-step operations in transaction(() =\> {...}). Catch specific error codes, throw meaningful business errors. Never call db.prepare() or write inline SQL.

Schema Design: refer to Data_Model md file.

Minimum Indexes (added when query \>500ms): members(login_email_normalized), members(display_name), events(start_date), events(hashtag), audit_entries(occurred_at), media(member_id), registrations(event_id, member_id).

Monitoring: backup age (alert if \>15 min), consecutive backup failures (alert at three), and generation promotion failures; database file growth is watched through host disk use. The full alert set and its severities are in the Monitoring and Alerting decision's Alert Severities.

Health Endpoints: `/health/live` is a process check. `/health/ready` validates the dependencies required to serve traffic: SQLite connectivity with the schema present, so a missing or empty database is not ready, and container memory pressure (§7.6). Broader readiness coverage (backup freshness, dependency fan-out) remains later-phase operational design.

Recovery: Download the selected S3 snapshot, run `PRAGMA integrity_check`, replace the live file, re-apply the recorded erasures before anything serves it (a replay that does not complete leaves the site stopped), restart services, and verify health plus smoke checks. Target RTO remains approximately five minutes for the common restore case.

Initial schema bootstrap for first public launch comes directly from `schema.sql`. Every database but production is built from `schema.sql`; a schema change reaches production only as a numbered migration, also written into `schema.sql`, with a parity test and a CI check that replays the frozen baseline schema (`database/baseline-schema.sql`, the schema production was built from) and every migration against `schema.sql` holding the two in agreement.

**Follow-on Decisions:**

Schema Design: Data Model document for design standards, and the schema sql code for exact detail.

Complete Statement Catalog: All prepared statements with SQL, parameters, return types (src/db/db.ts)

S3 Backup Configuration: Retry policy, alert thresholds, recovery drill triggers (DEVOPS_GUIDE.md (private GitHub repo))

Migration Procedures: SQL conventions, maintenance mode, rollback strategies (DEVOPS_GUIDE.md (private GitHub repo))

Transaction Boundaries: Which operations require transactions, timeout policies, and temporary-unavailable / busy-handling boundaries (`.claude/rules/db-layer.md` and per-service JSDoc)

Query Performance: Index selection criteria, profiling procedures, optimization triggers (Data Model and DEVOPS_GUIDE.md (private GitHub repo))

Testing Patterns: Test database setup, state isolation, mock strategies (Developer Onboarding document)

**Alternatives Considered:**

JSON Files: Rejected for O(n) query performance, no ACID transactions, no referential integrity, bespoke code instead of using a standard approach.

SQLite + Litestream: Rejected for sidecar complexity, operational overhead. 60-second RPO acceptable for community site.

PostgreSQL on RDS: Rejected for monthly cost, connection management complexity, network latency, DBA knowledge requirement, overkill for community scale.

## 1.2 Backup Strategy

A host systemd timer runs the backup script every five minutes: (1) `VACUUM INTO` writes a consistent snapshot from one read transaction, the write-ahead log included, (2) upload to S3 with retry (3 attempts, exponential backoff), (3) refresh the health timestamp and emit the backup-age and consecutive-failure metrics that drive the staleness and repeated-failure alarms. Before uploading, the script refuses a copy that does not continue the stored history: each snapshot records the newest audit row it holds that the staging test tooling can neither write nor delete, and the newest scheduled job run, which the worker records every few minutes whether or not anyone acts, and a database missing either row recorded on the newest stored snapshot, such as one on a host rebuilt from an older disk snapshot, is not uploaded and counts as a failed run; a restore or rebuild that puts a database in place on purpose declares it once. Each snapshot is written under its own timestamped key, and the recovery window comes from those objects and the lifecycle rules that thin them by age (§9.4), not from object versioning. The backup runs as a host-side script rather than inside the application process so it operates on a quiescent file and is decoupled from container lifecycle.

Transaction timeout: All transactions must complete within 30 seconds, enforced by application code. Code in db.ts wraps transaction execution and throws an error if the timeout is exceeded (defaults to 30000 ms). When timeout occurs, the wrapper executes ROLLBACK explicitly before throwing, ensuring the transaction releases locks immediately. This prevents indefinite database locks and ensures graceful failure for long-running operations.

Container shutdown (SIGTERM): Stop accepting new requests, wait up to 30 seconds for all in-flight transactions to complete (same timeout value for consistency). Any transaction still running after 30 seconds is aborted. Then checkpoint WAL, close connection, and exit gracefully; once the containers have stopped, the host's service unit takes one final backup of the quiescent database.

Requirements:

- A host systemd backup timer writes the SQLite snapshot to the primary backup bucket on the documented cadence (default five minutes, per the backup-script description above). A dead timer or a failing upload stops the backup-age metric from refreshing, so the staleness alarm breaches and a silent backup gap cannot accrue.
- The DR replica bucket has S3 Object Lock enabled in GOVERNANCE mode for the configured retention window, so the application and every ordinary credential cannot delete or overwrite snapshots in the disaster-recovery target. The runtime role holds read access plus one write, scoped to a single prefix outside the replicated backup stream so it can add an object there but never overwrite a replicated one, and cannot delete an object, remove a version, or lift retention in any mode. The replica sits in the same account as the primary rather than a separate one: a second account would add a further layer of separation, but it costs an organisation member account, cross-account replication with destination ownership, IAM on both sides, and permanent operator access separation. That is ongoing complexity a volunteer-run association pays forever, so the single-account arrangement is an accepted trade-off rather than an omission.
- Retention windows are documented per artifact class (hot snapshot, DR replica, log archive). Each class has a single source of truth in DEVOPS_GUIDE.md (private GitHub repo) and matching S3 lifecycle rules; the lifecycle rules and the documented retention table cannot drift.
- No script and no ordinary credential removes a backup for good. Deleting a version is denied on the primary snapshot bucket and both DR buckets to every principal but the operator user, who removes delete markers when restoring a bucket; a backup deleted through the API, rather than by lifecycle expiry, reaches the alarm topic in the bucket's region; and switching off or deleting the host's automatic snapshots raises its own alarm.
- The backup refuses a database that has lost what history says it holds: fewer payments than the newest stored snapshot, or more than a tenth fewer onboarded members or audit rows, is not uploaded and counts as a failed run, until a restore that put it there declares itself.
- Every migration pins the backup taken with the service stopped under `pre-migration/<migration>/`, read back before the migration runs and kept thirty days, so a migration's way back never ages out of the fine-grained stream first. Once production is live, every restore keeps the database it replaces under `quarantine/` for thirty days, whether or not it discards writes: the final backup of that database, or, where the backup refuses it, that database uploaded as it stands, or, where it is too damaged to back up, the raw file and its log.
- A weekly host timer restores the newest cross-region backup to scratch, checks its integrity, its foreign keys and that it trails the live database by no more than a day, and records the pass; an alarm raises when no restore test has passed in eight days.
- The interaction between erasure (GDPR Article 17) and backup is documented: an erased record's identifier is recorded in an erasure log, and a restore from backup re-applies the erasures that the restored snapshot records as due before the restored data is reachable. A deletion requested after the snapshot was taken is not in it, so neither that replay nor the daily retention pass, which reads the same restored state, can recover it. A replay that does not complete leaves the site stopped and backups paused, across a reboot or a deploy, rather than serving or backing up the restored data.

## 1.3 Transaction Model

ACID transactions provide the platform's core write-safety guarantees, but the application still needs explicit handling for temporary contention. SQLite serializes conflicting writers through the configured busy_timeout, yet under load the app can still receive SQLITE_BUSY or SQLITE_BUSY_TIMEOUT. The platform therefore uses BEGIN IMMEDIATE to acquire the write lock early and keeps write transactions short. The application also enforces a 30-second transaction timeout. Transactions must remain fully synchronous: all database work finishes before commit, and any async follow-up work such as email or S3 runs only after the transaction completes.

In this project, better-sqlite3 together with SQLite's configured busy timeout is the primary contention-management mechanism. Application code should not add a second general-purpose retry loop by default. Instead, service-layer database helpers should translate busy or locked database failures into a clear temporary-unavailable service error so controllers can render the standard safe failure path.

The version column on mutable domain tables counts the updates a row has received, incremented on every UPDATE. Counting them is what tells a repeated event on a reused row apart from the original: the club membership notification key is built from the affiliation row's id and its version, so a member who leaves a club and rejoins is sent the second email rather than having it suppressed by the outbox's idempotency index, which refuses a repeated key for as long as the earlier message's row is kept. Concurrent writers are handled by the transaction model above, and a transition that must not be applied twice carries its own guard as a predicate in the statement's WHERE clause, the way the media job worker claims a row by requiring the state it expects to find. Where two people edit one record the later write stands, and the audit ledger is what an overwritten value is recovered from, carrying each changed field's before and after value wherever somebody edited a shared record or another person's. Append-only and ledger tables omit it because a trigger pair blocks every update, so there is no later change for it to count. Junction tables omit it because the application inserts and deletes their rows rather than editing them. Imported and reference catalogues omit it along with the actor columns, because their rows record what a source supplied and carry that provenance in their own source columns; an administrator curating such a catalogue is editing a record of external material, and the audit ledger holds the account of who edited it.

## 1.4 Development Parity

Local development and deployed environments use the same application code, the same fixed SQLite runtime filename (`footbag.db`), the same prepared statements, and the same Dockerized process boundaries. Docker/Compose mounts the host directory that contains the DB into the application working directory at `/app/db`, so the WAL and SHM sidecar files live on the host alongside the main DB file and are shared across the web and worker containers. Backup jobs may be disabled locally, but backup behavior is validated in staging and production.

## 1.5 Media Data in S3

Decision:

Media is stored separately from the SQLite database. The database stores media metadata (gallery name, paths, captions, tags, ownership) in a `media_items` table. Media objects (photo thumbnail and display variants; system-account video bytes and posters per the System Member Account section) are stored in Amazon S3 (production/staging) or local filesystem (development). The media storage adapter provides environment abstraction.

Rationale:

Media data is handled separately from application data, in a dedicated AWS S3 bucket (instead of the SQLite database hosted on the main AWS Lightsail container). Media data is large and will grow over time, and storing it co-located with Lightsail would blow out the host size and therefore the cost; this is why we store media data in S3. Each uploaded photo generates two variants (thumbnail bounded at 600 pixels on the longest edge, display at 800px width) stored as JPEG at 85% quality on S3 (also processed to eliminate possible malware). System-account video bytes go through the curator ffmpeg full-transcode pipeline (see Image Processing) and are stored as the transcoded output alongside a Sharp-processed poster image. Original photo files are discarded after processing.

Separates structured metadata (benefits from SQL queries, transactions, referential integrity) from large binary objects (benefits from object storage scalability, CDN delivery, independent backup/replication). SQLite handles relational data well but is not optimized for large binary storage. S3 provides dedicated photo infrastructure (replication, lifecycle policies, CDN integration) without database bloat. Development filesystem maintains parity without AWS credentials.

Paths are stored as data, not calculated at runtime based on the member id and gallery name used at the time of upload.

CloudFront serves media directly from the primary bucket via the `/media-store/*` cache behavior on the single site distribution. The `/media-store/` URL prefix is dedicated to binary storage and is disjoint from the `/media` user-facing app section so app routes and storage URLs do not share a namespace. The cache-bust mechanism is URL-versioned via a `?v={media_id}` query string (a fresh UUID per upload), and the cache key includes the query string. S3 PUT sets `Cache-Control: public, max-age=31536000, immutable`. Media objects are immutable from any cache's point of view because each emitted URL is unique to its upload; the URL is the cache identity, the S3 key is the storage location, decoupled.

Scope: member-uploaded photo objects and system-account-owned media (photo + video) are stored in S3. Member video remains a platform link (YouTube, Vimeo, TikTok or Instagram per `M_Submit_Video`); only the system member account uploads video bytes (see the System Member Account section and `A_Upload_Curated_Media`). The legacy mirror at archive.footbag.org is a separate static bucket per the Legacy Archive (old footbag.org) section. Pre-loaded system-account content (landing-page demo loops, page illustrations and cartoon images, well-known event photos, and similar curator items used across the platform) is written by an operator-run seeding mechanism that uses the same media storage adapter as interactive uploads. The same mechanism extends to tutorials, historical content, and any future curator categories without additional schema or render-path work. Operational specifics in DEVOPS_GUIDE.md (private GitHub repo).

Local filesystem mounted as Docker volume mirrors production S3 directory structure exactly. The media storage adapter reads identical database paths and constructs local URLs. No AWS credentials required for basic media operations in development. Path literals deferred alongside the adapter and env-var rename.

Backup and Replication:

Photos are backed up separately from database via S3 cross-region replication. The primary media bucket (us-east-1) replicates automatically to a dedicated media disaster-recovery bucket (us-west-2) using One Zone-IA storage class. Delete markers are replicated so account-erasure deletions propagate. Replication is continuous; per-object propagation typically completes within minutes. S3 Replication Time Control (RTC) is not enabled, so there is no formal RPO SLA. No backup job required; S3 native cross-region replication handles this automatically. Bucket names follow the `<env>-media` (primary) and `<env>-media-dr` (DR) Terraform convention; the SQLite-snapshot DR bucket is a separate `<env>-db-snapshots-dr` bucket.

Deletion and Retention: No referential integrity concerns from media deletion because media items are leaf nodes in the data model. When a member deletes their account, their media is automatically hard-deleted, except a HoF or BAP honoree's profile photo. Every deletion of a stored media file also clears that file's `/media-store/` address, with every query-string variant, from the CloudFront cache, so a deleted file stops serving from the edge at once rather than at the end of its one-year cache lifetime. System-account-owned media is not affected by member-erasure (see the System Member Account section).

Access Control:

The media bucket is private. Viewer reads flow exclusively through CloudFront with Origin Access Control (OAC); the bucket policy grants `s3:GetObject` to the `cloudfront.amazonaws.com` service principal with an `aws:SourceArn` condition matching the distribution ARN, and grants nothing else. `s3:ListBucket` is intentionally omitted: with only `GetObject`, S3 returns 403 AccessDenied for both existing-but-forbidden and missing keys when the requester lacks permission, which prevents enumeration of bucket contents.

The application container's IAM grants `s3:PutObject`, `s3:DeleteObject`, `s3:GetObject` on objects, plus `s3:ListBucket` on the bucket. `GetObject` is granted because S3's HeadObject is authorized by `s3:GetObject` per IAM; the application uses HeadObject for existence checks only and never reads object bytes through the SDK. Viewer reads always flow CloudFront → OAC → bucket.

CloudFront OAC is configured with `signing_behavior = always`, which overrides any viewer-supplied `Authorization` header. OAC does not override the `Host` header; for an S3 origin, the cache behavior must omit `origin_request_policy_id` (or use a policy that excludes `Host`) so CloudFront sets `Host` to the S3 origin domain itself. With the wrong `Host`, S3 cannot identify the bucket via virtual-host routing and returns generic `NotFound` before any bucket policy is evaluated. This applies to every cache behavior targeting an S3 origin, not only `/media-store/*`.

Trade-offs:

- Members cannot download original high-resolution photos. (Curator-uploaded video is stored as its transcoded output; the system account is the only uploader of video bytes.)

- S3 dependency in production (mitigated by cross-region backup).

- Slightly more complex deployment than all-in-database (acceptable for storage cost savings and scalability).

- No soft delete for photo data.

Impact:

- The media storage adapter interface defines: `put(key, data)`, `delete(key)`, `constructURL(key)`, `exists(key)`. Content-agnostic; used for photos, system-account video bytes, and posters identically.

- Backup procedures updated to cover media separately from database.

- CloudFront `/media-store/*` cache behavior uses OAC with no origin request policy. Operations in DEVOPS_GUIDE.md (private GitHub repo).

Alternative Considered:

- Storing photos in SQLite as BLOBs: Rejected due to database bloat and therefore Lightsail cost, as the database file is co-hosted.

## 1.6 Single Lightsail Instance behind CloudFront

Decision:

Production runs on a single modest AWS Lightsail instance hosting Docker containers (web app, workers, utilities), fronted by CloudFront for caching and TLS termination.

Rationale:

- Fits the cost ceiling and community-scale traffic profile.

- Greatly simplifies operations for volunteers: no multi-node clusters, no Kubernetes, no autoscaling groups, instead we use common and standard tech.

- CloudFront handles global delivery and offloads read traffic from Lightsail and S3.

- This design is the simplest and cheapest option that meets requirements.

Trade-offs:

- No automatic horizontal scaling; if the Lightsail instance fails, the site is down until restored (no automated failover).

- Capacity planning is capacity of a single instance (plus CloudFront), not a large cluster.

- Session Manager via Systems Manager Hybrid Activations was evaluated for host shell access and rejected. The advanced-instances tier required for Session Manager on non-EC2 nodes costs approximately $5/month per Lightsail instance, and the SSM Agent installation, Hybrid Activations, and IAM/Terraform resources are disproportionate to a single-host volunteer-maintained deployment.

Impact:

- CI/CD and deployment scripts are written around "build a Docker image, deploy to one Lightsail host."

- CloudFront origin configuration points to this instance for dynamic content and static assets, and to S3 buckets for media and archive content.

- Production uses 4GB Lightsail instance with 2 vCPUs, 80GB SSD, 4TB transfer allowance. This will provide adequate headroom for container allocations: 4GB provides sufficient memory for four Docker containers.

- Host shell access uses hardened SSH on two separate paths: each administrator reaches the shared `footbag` account with their own key, and each dev-and-tester reaches only their own named account, on staging only. Ingress to ports 22 and 2222 is Terraform-managed: both admit the administrators' addresses in `operator_cidrs`, and on staging port 2222, which every routine connection uses, also admits each dev-and-tester's own address, read from a parameter per person that onboarding writes and offboarding deletes. Port 22 additionally admits the Lightsail browser console, the way back in. Runtime AWS API access uses an assumed-role chain that is independent of operator shell credentials. The two paths never share credentials.

## 1.7 Docker Containers

Decision:

Application containers are stateless and immutable (except for the database file). All other durable state lives in S3 or AWS-managed services (Parameter Store, SES, Stripe, etc.). The Lightsail instance is treated as replaceable, except for the database file. The primary durable state is the SQLite database file on the Lightsail volume. S3 stores media objects and database snapshot backups (cross-region). The instance is recoverable by restoring SQLite from S3 snapshots.

Rationale:

- Enables simple, robust recovery: destroy and recreate containers (or the entire instance) without worrying about local state.

- Makes dev and prod more similar: containers behave the same across environments.

- Avoids "snowflake" servers with manual tweaks.

Requirements:

- Runtime container images declare a non-root `USER` and the entrypoint runs as that user. Root inside the container is reserved for build-time package installation only. The reverse proxy is the one container this cannot apply to: it runs the upstream nginx image unmodified, whose supervising process starts as root and drops its request-handling workers to an unprivileged account. That container is confined by capability set instead, retaining only the capabilities the supervisor-and-workers model needs: changing file ownership, setting the worker user and group, binding the privileged HTTP port, and signalling its own workers on reload and shutdown.
- Each image build uses a `.dockerignore` that excludes `.git/`, secret files, local env files, and dev-only tooling so build context cannot leak credentials or repo metadata into image layers.
- Compose runs containers with `cap_drop: [ALL]` and `security_opt: [no-new-privileges:true]`. Capabilities are re-added explicitly only where a runtime requirement justifies them, and the justification is captured next to the compose entry.
- Base images, and every remote image a script runs, are pinned by SHA256 digest, not by floating tag, so a hijacked upstream tag cannot replace the base layer between rebuilds or the scanner between runs.
- Native dependencies (e.g. `better-sqlite3`) are prebuilt during the build stage; runtime images do not include `python3`, `make`, or `g++`. The runtime image carries only what the running process needs.
- Every long-running container image declares a `HEALTHCHECK` so orchestration can detect a hung process without relying on TCP-level signals alone.

Trade-offs:

- No caching on local disks across restarts; everything persistent goes through adapters.

- Some performance advantages of local caching are not used.

Impact:

- All writes go through adapters to the database, S3, or external services. No code must assume persistent local files beyond temporary scratch space (or SQLite).

- Infrastructure runbooks treat instance rebuilds as routine, not emergencies.

## 1.8 Container Memory Allocation

Decision:

Container memory limits: Docker memory limits are explicitly set for each container preventing unbounded memory consumption. Authoritative allocation values for each environment are the committed `docker/env/<environment>.env`, which the deploy seeds into the host env; `docker-compose.prod.yml` reads them and falls back to its own defaults for any key that file omits. The following are deployment sizing estimates subject to tuning based on observed production usage. The host survives any container workload: a container that exceeds its budget dies by its own cgroup limit while the host stays responsive. On a host too small to hold every limit simultaneously, the sum of limits may exceed host RAM only where the sole memory-spiking workload is admission-gated on host available memory before it starts and the host carries a disk-backed swapfile; the staging host runs with that explicit residual, and production's limits fit within its RAM.

Initial Production Allocations (Subject to Adjustment):

- nginx: 128MB - Reverse proxy, minimal footprint

- web: 512MB - Node.js app, concurrent request handling, database

- worker: 384MB - Background jobs, sequential processing

- image: 896MB - Sharp library, image processing buffers

- Total: 1,920MB (47 percent of 4GB instance)

These numeric allocations are deployment-time container resource sizing values for the AWS/Lightsail runtime and are implemented in runtime configuration (the committed per-environment env file the deploy seeds onto the host, read by `docker-compose.prod.yml`). They are not Administrator-configurable application parameters. The numbers provided in this document are all deployment sizing estimates and may be tuned in runtime configuration based on observed usage.

Rationale:

- **nginx** minimal allocation: handles origin HTTPS termination (CloudFront to origin) and reverse proxying; viewer TLS terminates at CloudFront. Reverse proxy performs simple request routing, and static file serving. Minimal memory footprint. 128MB provides adequate headroom for nginx process (approximately 50MB) plus connection buffers. 

- **web** needs concurrency headroom: Node.js/Express application handles business logic and concurrent HTTP requests. 512MB accommodates runtime (approximately 50MB), dependencies (approximately 80MB), application code (approximately 30MB), and 20-30 concurrent requests (approximately 100MB) with approximately 200MB headroom for spikes. SQLite database file is small initially and grows slowly, so it adds little to the memory envelope.

- **worker** is smaller due to asynchronous processing: Background jobs process sequentially or with limited concurrency. Email sending, nightly backups, do not require high memory. 384MB sufficient for runtime and job processing. 

- **image** is largest because the ceiling must hold a bounded image decode and a co-resident transcode at once. Sharp's cost is pixels times bytes per pixel rather than file size, so the decode is bounded by an input cap of 4096 by 4096 rather than by the 25MB upload cap: at two concurrent uploads, each decoding its thumbnail and display variants in parallel, the worst case is four decodes at four bytes per pixel, about 268MB. That pixel cap is derived from the container ceiling rather than the ceiling from it, and the remainder of the 896MB is the Node runtime, in-flight upload buffers, and the encoder child's working set, which is the one workload here that spikes: no video bytes are held whole, since the source streams to a disk temp file and ffmpeg runs file to file, so peak memory is the encoder's working set as set by the output height ceiling and the x264 tuning. Encodes are admitted one at a time and refused while host memory is below a floor. A host that cannot hold the combination scales the memory limit, the upload concurrency cap, and the encoder tuning down together, which is what the small host does. 

Trade-offs:

- Fixed allocations may not match actual usage: Initial estimates based on typical workload patterns, not load testing. Production monitoring required to validate and adjust allocations.

- Over-allocation risk: If containers use significantly less than allocated memory, instance is under-utilized. Acceptable for operational stability.

- Under-allocation risk: If containers exceed limits, Docker kills the process (OOM). The kill is contained by design: limits, admission control, and host swap are arranged so the host itself keeps running.

- Requires careful monitoring and adjustment during early production operation.

- No dyamic allocation: Manual configuration updates required.

Impact:

- docker-compose.prod.yml specifies memory limits for each container using the `deploy.resources.limits.memory` directive, with per-environment values supplied through the host env the deploy seeds from `docker/env/<environment>.env`.

- Container will be killed (OOM) if exceeds allocated memory. Health checks and restart policies ensure container restarts automatically, and the host survives the episode: no single container's ceiling can exhaust what the host and its swap can supply.

- A container monitor on the host reads each container's working-set memory against its limit every minute and sends it to the CloudWatch agent.

- Alerts configured: Warning at 80 percent container memory, critical at 90 percent.

- Regular review of container memory utilization during first 6 months post-launch to validate allocations and adjust if needed.

## 1.9 Layered Architecture: Controllers, Services, Middleware, Adapters

Decision:

The platform uses a four-layer separation. Each layer has a specific responsibility. A function's signature, imports, and file location follow the layer it belongs to, not its semantic association with other code. Controllers call business services directly and return HTML (for browser requests) or JSON (for webhooks/AJAX). There is no separate REST API layer between HTML controllers and services. Only webhook callbacks use REST. All high-stakes write-path business services carry a file-header JSDoc documenting their contract (ownership, required patterns, invariants, persistence, side-effects).

Layers:

1. Services (`src/services/`); pure domain logic.

   - Functions take domain arguments (ids, strings, DTOs) and return domain values. No `Request`/`Response`/`NextFunction` parameters.
   - Never read cookies or headers. Never set cookies, redirect, or emit status codes.
   - Own business rules, validation, authorization checks, and page-model shaping.
   - One service file per domain, named `src/services/<domain>Service.ts`.

2. Middleware (`src/middleware/`); Express cross-cutting handlers.

   - Signature: `(req, res, next) => void` or `(err, req, res, next) => void`.
   - Apply across multiple routes: authentication, logging, CSRF checks, origin pinning, error handling.
   - May co-locate HTTP-layer constants they own (cookie names, cookie maxAge) because those are HTTP concerns.

3. Controllers (`src/controllers/`); per-route HTTP glue.

   - Parse `req.body`/`req.params`/`req.query`, orchestrate service calls, decide response type.
   - Own `res.cookie(...)`, `res.redirect(...)`, `res.render(...)`, `res.status(...)` calls.
   - Thin: controllers do not own business rules, route-domain interpretation, or page-model shaping beyond trivial glue logic. When a page varies by authentication state or viewer role, the controller passes viewer context to the service and the service returns the appropriately shaped response. Controllers must not mutate service-returned view models based on auth state.
   - One controller file per domain, named `src/controllers/<domain>Controller.ts`.

4. Adapters (`src/adapters/`); external-service implementations behind typed interfaces.

   - Encapsulate SDK calls (AWS, Stripe, etc.) so services never import `@aws-sdk/*` or similar directly.
   - Paired structure: one interface plus one or more implementations selected by configuration.
   - Naming convention: `<Backend><Purpose>Adapter` for implementations; `<Purpose>Adapter` for interfaces.
   - File organization: one file per adapter at `src/adapters/<purpose>Adapter.ts`, containing the interface, all implementations (as factory functions, not classes), and a synchronous singleton getter `get<Purpose>Adapter()` that selects the configured implementation. Services import the getter and the interface from this single file; controllers do not. A service that depends on an adapter exposes either (a) a factory function in the service module that resolves the adapter at construction time, or (b) a module-level singleton service. Controllers receive the constructed service and never call `get*Adapter()` themselves. This keeps adapter-selection knowledge inside the service layer where dev/prod parity is enforced.
   - Test hook: each adapter file also exports `reset<Purpose>AdapterForTests()` which clears the singleton so test suites can exercise fresh wiring per file.

Why this separation matters:

- Dev/prod parity. Adapter interfaces are the single swap point between dev and production behavior. The same interface is used by services in both environments, so service code is identical across environments and tests exercise the same path production runs. When adapter implementations are defined inline inside service files, this boundary erodes: services start importing SDK types directly, the adapter seam becomes harder to enforce as new services arrive, and dev/prod parity stops being a structural guarantee.

- Long-term clean code. Clear layer boundaries make it obvious where new code belongs. A new pure helper goes in services. A new Express middleware goes in middleware. A new external-service integration goes behind an adapter interface. Contributors do not have to guess.

- Testability. Services are pure: no HTTP mocking required. Middleware is narrow: tests inject `(req, res, next)` mocks. Controllers are thin and delegate, so integration tests exercise them end-to-end. Adapters are swapped for deterministic stubs in dev and test.

Anti-patterns:

- Placing a pure helper inside `src/middleware/` because it relates conceptually to middleware (e.g., a JWT-minting helper next to the JWT-validating middleware). A function's layer is determined by its signature, not by its semantic neighborhood. Pure functions belong in `src/services/`.

- Defining adapter implementations inline inside a service file. Adapters belong in `src/adapters/`; services import the typed interface.

- Reading `req`/`res` inside a service. Services receive their dependencies as arguments from controllers.

- Reading `process.env` inside a service or any `src/` module outside `src/config/env.ts`. See the Configuration Model section.

- Mixing HTTP constants (cookie names, cookie maxAge) into service files. HTTP constants belong in the HTTP layer (controllers or middleware).

Rate-limit positioning:

Rate limiting in this codebase is an in-memory bucket service (`src/services/rateLimitService.ts`), not a middleware. A rate-limited service method calls `rateLimitHit(key)` and throws `RateLimitedError` when the bucket is exhausted; controllers map that error to HTTP 429. Rate-limit keys are often request-shape-derived (per-account, per-target-row, per-IP, per-session); controllers pass those key inputs into the service, and enforcement lives with the action being limited. A per-route blanket middleware rate limiter is not used.

Rationale:

- Services contain all business logic and route/domain interpretation.
- Thin controllers reduce drift, simplify testing, and keep request handling predictable.
- Adapter boundaries enable dev/prod parity, SDK evolution, and per-environment testing.
- Named middleware prevents per-route auth/logging/rate-limit drift.
- A single request path through the system reduces cognitive load and better fits the project's service structure.

Trade-offs:

- No public REST API (except for required webhook callbacks).
- Requires discipline to prevent convenience logic from creeping across layer boundaries.

Impact:

- Single controller per domain entity or public section (Member, Event, Club, HoF, Home, ...).
- Services remain pure domain logic with no HTTP knowledge (no request/response objects in service signatures).
- Controllers return HTML pages (via `res.render()` or `res.redirect()`) for browser navigation, JSON for webhooks/callbacks.
- Controllers should not become the place where page contracts are assembled.
- Adapters live in `src/adapters/` and are selected by configuration at service instantiation time.
- JavaScript validation runs client-side; forms submit via traditional POST with full-page navigation.

## 1.10 Code-primary Rule Home with Markdown Overview

Decision:
Rules for page rendering and service ownership live at their strongest enforcement site. Page-rendering rules with no mechanical anchor live in the path-scoped view-layer rule and in each page service's file-header JSDoc; cross-cutting view design intent lives in §4.

Rule home precedence:

1. Mechanical enforcement (drift-impossible): TypeScript types in `src/types/` and `src/services/serviceErrors.ts`; DB triggers, CHECK constraints, and named UNIQUE indexes in `database/schema.sql`; CI convention gates in `scripts/ci/assert_conventions.sh`; test factories with coverage thresholds; PreToolUse hooks in `.claude/hooks/`.
2. Code-adjacent rule docs: file-header JSDoc on every high-stakes write-path service (Owns / Does not own / Required patterns / Persistence / Side effects / Service shape) and on every public-page service (audience, rendering contract, and sensitive-page invariants for the routes it serves), updated in the same change as the code; path-scoped `.claude/rules/*.md` files auto-attached to Claude when working in matching paths (including `view-layer.md` for view and stylesheet work); per-subtree `CLAUDE.md` files.
3. DESIGN_DECISIONS.md: design intent and cross-cutting invariants with no code anchor (anti-enumeration, member-vs-historical-person distinction, audit append-only, this decision).
4. Distributed public-rendering homes (no standalone catalog): the cross-cutting view standard (page contract, reusable primitives, CSS-vocabulary structure, visual standard) in path-scoped `.claude/rules/view-layer.md`; each page's rendering contract, audience, and sensitive-page invariants in the owning service's file-header JSDoc; the route list in `src/routes/publicRoutes.ts`; durable view design intent in DESIGN_DECISIONS.md §4; non-negotiable privacy invariants in DATA_GOVERNANCE.md and `database/schema.sql` triggers.

Controllers remain thin HTTP adapters. Templates remain logic-light rendering surfaces. Page shaping, route-domain interpretation, and page-specific read-model assembly belong in services or page-model builders owned by the service layer. Home is the one intentional composition-page exception to the generic public page contract.

When a service contract changes, the service file's JSDoc updates in the same change. The path-scoped rule file updates only if the change touches a cross-cutting rule. Any new public surface is admitted by adding it to the appropriate rule home in the same change.

Rationale:
- Rules co-located with the code they describe drift less; one-file edits are more disciplined than two-file edits.
- Path-scoped rule files auto-attach in the AI context only when working in matching paths, reducing token cost compared to always-loaded catalogs.
- Long-form markdown catalogs preserve human-readable audit value at higher abstraction levels.
- Mechanical enforcement catches drift that prose rules cannot enforce.

Trade-offs:
- Per-service rules live at the source file in each service's file-header JSDoc; a reader assembles the cross-service picture from the individual service files.
- Multiple rule homes require contributors to know where each kind of rule lives. The precedence above is explicit.

Impact:
- New mechanical rules go into `scripts/ci/assert_conventions.sh` as grep gates.
- Per-service rules live in each service's file-header JSDoc; cross-cutting invariants live in DESIGN_DECISIONS.md §3–§4, the path-scoped rule files, or schema triggers.
- High-stakes write-path services (identity, member, event, club, media, curator, membership tiering, active player) carry the full ownership file-header JSDoc. Read-only page services (history, hof, bap, x-square, golf, sideline, consecutives, rules, ifpa, freestyle, net, legal) carry a page-contract file-header JSDoc stating the audience, rendering contract, and sensitive-page invariants for the routes they serve.

## 1.11 Configuration Model

Decision:

Configuration has two types with distinct lifecycles and distinct code entry points.

Deploy-time configuration (environment variables) is loaded once at process startup from the host environment into a single typed `config` singleton via `src/config/env.ts`. The singleton is constructed at module load, validated fail-fast, and `Object.freeze`d to prevent mutation. Every module in `src/` reads configuration through `config`; no module reads `process.env` directly. Changing a deploy-time value requires restart.

Runtime-mutable configuration (admin-tunable thresholds, windows, retention periods, pause flags, pricing) is stored in an append-only effective-dated `system_config` table, exposed through the `system_config_current` view, and read at request time via `src/services/configReader.ts` (`readIntConfig(key, fallback)`). Changing a runtime-mutable value is an admin operation; new rows supersede old rows with an `effective_start_at` timestamp; old rows are immutable. Changes take effect without restart.

Rules:

- No `process.env` reads in `src/` outside `src/config/env.ts`. Tests may set `process.env` via `tests/setup-env.ts` before importing config-consuming modules.

- Required env vars use `requireEnv()` in env.ts and throw at startup if missing. Optional env vars have explicit typed defaults inside `loadConfig()`.

- Production-critical env vars have stricter guards than simple non-empty checks (for example `SESSION_SECRET` rejects values containing `changeme` or shorter than 32 characters; `JWT_SIGNER` and `SES_ADAPTER` must be explicit in production with no fallback default).

- `config` is `Object.freeze`d after construction.

- No inline hardcoded thresholds for admin-tunable values in application code. Read via `readIntConfig`.

- `system_config` is append-only; change a value by inserting a new row, never `UPDATE`. Read via the `system_config_current` view only.

- No secrets in `system_config`. Secrets either live in env vars (dev: gitignored `.env`; production: host env file such as `/srv/footbag/env`, root-owned 0600) or are accessed via §3.6 KMS/Parameter Store mechanisms.

- Normative defaults. Defaults for required env vars live in `src/config/env.ts` (or are required explicit in production). Defaults for `system_config` keys are defined in USER_STORIES "Configurable Parameters" and must be seeded into the database during initial database creation.

Rationale:

- Single validation point at startup; no scattered fallbacks or silent defaults for deploy-time config.
- Type-safe access via `AppConfig`.
- Fail-fast on misconfiguration catches issues at deploy time, not at first request.
- Separating deploy-time from runtime-mutable config keeps admin operations that do not require redeploy distinct from values that do.
- Testability: tests inject env vars before module load via `tests/setup-env.ts`; runtime config reads from a test-seeded SQLite view.

Trade-offs:

- Two loader paths (env.ts + configReader) instead of one. The separation is worth the overhead because deploy-time and runtime-mutable config have genuinely different audit, rotation, and operational workflows.
- Admin-tunable thresholds are DB reads on each use; cached where performance matters but not globally memoized (would defeat runtime mutability).

Impact:

- Services and controllers import from `config` (env.ts) or call `readIntConfig(...)` (runtime config). Never `process.env`.
- Secrets-handling rules (§3.6) apply to env-var secrets; system_config is not a secret store.
- SESSION_SECRET is the canonical example of an env-var secret that lives in the host's `/srv/footbag/env` outside Git. See the Secrets Management via AWS Parameter Store section.
- This section governs how the application reads a deploy-time value; who owns that value on the host it is read from, and how it gets there, is the Deploy-time Host Value Ownership decision (§1.17).

## 1.12 Internal-only Subtrees

Decision:

Temporary internal tooling lives under a dedicated subtree at `src/internal-<purpose>/**` with a matching view tree at `src/views/internal-<purpose>/**`, kept separate from the permanent product surface in `src/services/**`, `src/controllers/**`, and `src/views/**`. Permanent role-gated admin tooling is product code and lives in the ordinary trees under the established `admin` naming, separated from member-facing surfaces by the admin authorization gate rather than by file location. The separation is orthogonal to the dev/staging/production adapter parity model defined in §1.9 and §5.3.

Rationale:

- A distinct subtree signals at a glance whether code serves the public product or serves operator/maintainer needs. Nothing in `src/services/` or `src/controllers/` is silently internal-only.
- Every file in such a subtree carries a retirement banner naming the subsystem it dies with, so the scope is mechanically greppable at retirement time rather than reconstructed by hand, and the banner is what proves the scope empty after removal.
- Keeping internal-only code out of `src/services/` keeps the permanent product service surface free of internal-only tooling. Internal-only code is documented in its relevant runbook.
- Admin tooling is permanent product code and is separated by authorization, not by file location: it exists in every environment and is reachable only through the admin gate, which a subtree boundary would restate without enforcing. QC tooling is separated by subtree because it is excluded from production and deleted wholesale at retirement, which a file-location boundary makes mechanical.

Trade-offs:

- Two parallel subtree roots (permanent product vs internal-only) to maintain. Minor, and is the point of the separation.
- A QC tool that survives retirement moves out of the subtree and into the ordinary trees. Acceptable: it is a deliberate lifecycle transition and should not be silent.

Impact:

- Role-gated admin tooling lives in the ordinary trees, named `admin<Surface>Controller`, `admin<Surface>Service`, and `src/views/admin/<surface>/`.
- New internal-only tooling lands under its own `src/internal-<purpose>/**` on first commit. Do not merge such an addition into the main trees with intent to move later.
- Integration tests for internal-only routes continue to live in `tests/integration/` alongside other route tests. Test-file paths do not mirror the src-layer separation today; if a convention for that is adopted later, it is a test-layout decision, not a change to this rule.
- Internal-only subtrees are not part of the permanent product service surface; permanent product services are, and the high-stakes write-path ones carry the file-header JSDoc convention.

## 1.13 Curator Content Source of Truth

Decision:

Curator content has two source-of-truth phases tied to the platform lifecycle.

Before go-live, curator content is sourced from `/curated/`, a directory tree in the application repository, with one JSON sidecar per item. The seeder (`scripts/seed_fh_curator.py`) is the only path from `/curated/` to the platform DB and S3. The DB and S3 are derived materializations: either can be wiped and rebuilt from `/curated/` by re-running the seeder. This is what lets curator content be authored, reviewed in git, and seeded before any persistent DB exists. The `/curated/` sidecars are themselves produced by an upstream pre-go-live data-prep layer (curator staging, discovery, and promotion inputs); that layer and the sidecars it emits are authoring inputs only.

After go-live, the persistent production DB is the source of truth. The admin UI writes curator content directly to the DB (and S3 for binaries), the same pathway member uploads use; the seeder is not run against the production DB, because its reconcile and orphan-cleanup model would treat admin- and member-created rows that have no sidecar as deletable. Durability after go-live is the standard DB backup and restore path, not `/curated/` replay. The entire pre-go-live input layer, the upstream data-prep CSVs and the `/curated/` sidecars alike, is no longer consumed once the DB is persistent; before go-live, `/curated/` is a development-only authoring surface: committed to git and read by the seeder on the workstation that builds the database, and it retires with the seeder at cutover. What reaches a host is that database and the media bytes the seeder produced. This source-of-truth pattern, committed authoring inputs seeded into a derived database before go-live and the persistent database as the source of truth after, is reused beyond curator media: the email templates and the freestyle dictionary follow the same pre-go-live-curate-then-cut-over-to-the-database model, and the Legacy Archive follows the same two phases with its production bucket in place of the database. All pre-go-live data-load Python (the legacy-data and freestyle pipelines and the curated media curation and email template curation seeders, with their loaders, build scripts and tests) is pre-go-live migration tooling. Developers run its tests in the local run; continuous integration does not, to keep it fast. Python remains only as developer and CI tooling: small parsing scripts in CI checks and operator scripts, never application code. No TypeScript in the application is generated, and curator data lives in the database, not in code. At cutover the production database becomes the sole source of truth and all content is edited in the running application; the migrated content is never again authored in CSVs or rebuilt locally. The pipeline code and its tests are deleted once the final production load is signed off, leaving TypeScript as the platform's one application language.

The DB schema carries no filesystem coupling in either phase; admin edit and delete locate the sidecar that produced a given `media_items` row at runtime by matching the row's `(video_platform, video_url)` against sidecars on disk.

Rationale:

- Curators must be able to author and review curator content before any platform DB instance exists, and against any future DB rebuild. Sidecars in git decouple the editorial process from the DB lifecycle.

- Binary assets (photo bytes, video bytes) cannot live in git or in the DB. The sidecar holds metadata; S3 holds the bytes; the DB row is the index that joins them at render time. The seeder uploads bytes to S3 and writes the row.

- Before go-live, treating `/curated/` as the source of truth means curator changes are versioned, diffable, and reviewable in git: a bad edit is recoverable by `git revert`, and a lost DB is recoverable by replay. After go-live, curator content is durable through the same DB backup and restore path as all other persistent data.

- Admin UI write paths (upload, edit, delete) are self-sufficient against the current phase's source of truth. Before go-live, on a developer machine, they write the `/curated/` sidecar and the seeder reconstitutes the DB row; on a deployed host the database write is the whole operation, since the authoring tree is a developer-machine surface; those edits exercise the screens and are not durable, because the next database deploy and the cutover load replace them, so durable curation before go-live is the developer-machine write-back to committed files, which every curation screen performs. A freestyle save lands as one JSON file per saved item under `freestyle/inputs/curator_saves/`, naming its target and only the fields the curator overrode, with a null marking a deliberate clear; the final freestyle loader applies these files after every other input and reports each base value it overrides. The file is written before the database transaction, and a failed file write refuses the save. After go-live the DB write is the contract: the admin UI writes the `media_items` row directly, with no dependency on a subsequent seeder run.

- Before go-live, where `/curated/` is the committed working tree (dev), curated writes are restricted to real maintainer accounts: the curator service refuses curated and FH-owned-gallery writes from the seeded test personas (the switchable dev-harness identities), so a test persona cannot mutate the versioned source-of-truth sidecars. Staging and production write curated content to the DB and object store rather than the working tree, so the restriction does not apply there and any admin may curate.

- Sidecar identity for URL-reference items is `(videoPlatform, videoUrl)`. The seeder's filename rule is `<primarySlug>_<sha1(videoUrl)[:8]>.meta.json`, which lets the service locate a sidecar from a row by globbing for the hash suffix and verifying the URL match. No schema column duplicates this filesystem layout.

Requirements:

- `/curated/{category}/*.meta.json` is the canonical write target for URL-reference content. File-paired sidecars (`<source-stem>.meta.json` siblings of photo/video binaries) carry the same role for the file-paired curator items.

- The seeder is idempotent and runs only against a disposable DB (dev, CI, or a pre-go-live staging rebuild), never against the persistent production DB. Re-running against unchanged inputs produces zero net DB writes; orphan rows (whose sidecar was removed from `/curated/`) are deleted on the next run. Orphan cleanup is scoped to system-member-owned, sidecar-derived rows, so a run can never delete member-owned media.

- A destructive run against a persistent database is refused mechanically, not procedurally: a persistent database carries an operator-written marker inside itself (a `system_config` row, key `post_cutover`), and every destructive seeder and loader checks it through one shared guard at database-open, before any mutation, with no bypass flag. Because the marker lives in the database, it travels with every snapshot and restore, refusing cases no environment variable, path allowlist, or host-file marker can see (a restored production snapshot on a developer machine); those other guards remain as defense in depth. A copy of production is the one exception: the copy resets the marker and carries its own copy marker instead. Every data-replacing production deploy also requires the Terraform-owned production-live marker parameter to read exactly "false", and refuses independently when the target database already holds real member accounts.

- Admin edit and delete on a sidecar-backed row resolve the sidecar at runtime; if the sidecar is missing on disk, edit fails (corruption guard) and delete proceeds best-effort with the DB row removal logged in audit.

- Read paths must not assume sidecar reads are cheap. List-view shaping reads only DB-resident fields; per-item sidecar reads happen only at the edit form (one row).

Trade-offs:

- Edit and delete pay an O(n) filesystem cost (a directory glob plus one to a few JSON parses) for sidecar resolution. Negligible at the corpus scale (hundreds of sidecars at most); the alternative of a schema column would couple the DB to filesystem layout and risk staleness when sidecars are moved or renamed outside the seeder.

- Operator must re-run the seeder after committing curator changes to see the full DB state on systems where the inline update did not run (for example, a freshly cloned environment, a different host). The admin UI surfaces this with a banner.

- Three sidecar shapes coexist: file-paired sidecars (sibling of a photo or video binary), URL-reference sidecars (standalone, no binary), and gallery sidecars (standalone, declare a `member_galleries` row plus its criteria-tag and exclude-tag sets, one file per gallery under `/curated/galleries/`). All three are validated by the seeder; `src/lib/curatorUrlSidecar.ts` owns URL-reference sidecar I/O and `src/lib/curatorGallerySidecar.ts` owns gallery sidecar I/O. The system avatar is the one no-sidecar exception: any binary under `/curated/avatars/` is treated as an avatar by location alone (the seeder forces `is_avatar = 1` and the `#by_<owner_slug>` uploader marker; a sidecar in `/curated/avatars/` is rejected as a misconfiguration).

Impact:

Before go-live the admin UI, the seeder, and the gallery render paths share one mental model: `/curated/` is authoritative; everything else is derived. After go-live the persistent DB is authoritative and the admin UI is the curator lifecycle surface; `/curated/` is the pre-go-live authoring and seed source. New curator content types follow the phase-appropriate write path.

## 1.14 Test-data Harness

Decision:

The src/testkit/ subtree provides a composable test-data
harness with two layers: a composition primitive that builds a
member plus all supporting rows (tier grant, legacy-claim linkage,
historical-person link, club affiliations and leadership, onboarding-
wizard progress, payment history, mailing-list subscriptions, audit
trail) from a single structured spec; and a maintainer-curated canonical
catalog of named personas with coverage annotations. Two browser-facing affordances support
manual use: a POST route that issues a session cookie for any persona, and
a listing view of all loaded personas whose buttons post to it. The
harness is permanent test infrastructure: it is active in development
and staging, excluded from the production image at build time, never
enabled at runtime in production, and never source-deleted at cutover.
Both affordances are gated to development and staging by
config.footbagEnv with a production hard-guard, audit-log every
issuance, and contain any persona-password literals via the §3.2
single-source pattern.

Staging additionally carries the real footbag.org dataset alongside this
synthetic harness, loaded by the `--all-data` deploy, so onboarding matching,
legacy claims, and historical-person pages are exercised against real records;
the synthetic persona catalog powers the deterministic route-by-persona
authorization matrix that real data does not replace. That real dataset is
protected as it is in production, by the application's own authentication and the
public-versus-member visibility model; TESTING.md owns the detailed protection
model and the tester procedure.

Rationale:

- Without a shared composition primitive, every test slice reinvents
  the row-building logic for the same member-plus-supporting-rows
  shape. Drift between test fixtures, dev-shortcut seeds, and the
  canonical reference set is inevitable.
- A factory-style composition primitive lets test fixtures and dev-
  shortcut seeds invoke the same code. A persona's shape is identical
  whether instantiated in-process for a Vitest test or seeded in-
  database for a browser session, so behavior verified by a test
  reflects behavior reachable from a browser.
- The two-layer split separates concerns. The primitive owns row-
  building. The canonical catalog owns the maintainer-shared reference
  set with coverage notes that document which testing dimensions each
  persona exercises.
- Two browser affordances (switch route plus listing view) cover both
  expert use (a POST naming the persona slug, as scripts and tests send) and discovery use (paid
  testers who do not read code browse the listing to find personas).
- Browser cookie issuance uses the same JWT primitive as the production
  login path (§3.2), not a parallel auth-bypass mechanism. The harness
  chooses which member to act as; the cookie itself is real and
  verified by the same middleware production uses.
- Single-source containment of persona-password literals keeps the
  literal out of the production image and grep-confirmable to a single
  file. Personas seed only in development and staging, so their
  detection markers are zero-residue in any production database by
  construction.

Requirements:

- Composition primitive reuses the row-building primitives already
  used by tests/fixtures/factories.ts. No parallel row-building code
  path.
- Canonical catalog persona entries carry coverage notes that
  enumerate the testing dimensions the persona exercises (tier, admin
  role, legacy state, club state, payment history shape, etc.).
- Both browser affordances are active in development and staging and
  refused in production, gated by config.footbagEnv with a production
  hard-guard.
- Every cookie-issuance writes an audit entry marked
  action_type='testkit.persona_switch'. Its actor_type is 'system':
  the audit vocabulary admits only system, member, and admin, so the
  persona origin is carried by the action_type namespace rather than
  by a bespoke actor type.
- Detection markers (file-path prefix, reason_code value, audit
  action_type) are grep-able; because personas seed only in
  development and staging, the markers are zero-residue in any
  production database.

Trade-offs:

- The harness adds dev-environment DB state at boot. Acceptable: the
  cost is bounded (one row per persona times supporting rows), seed
  cost is one-time per dev-DB reset, and the alternative is per-test
  fixture re-derivation that recurs every test run.
- Per-developer extension layer can diverge across developers over
  time. Acceptable: the layer is explicitly gitignored, paid-tester
  workflows reference the canonical catalog only, and divergence
  cannot pollute the shared reference.
- Catalog grows monotonically as the testing surface expands.
  Acceptable: a new test slice adds one persona, not a new fixture
  mechanism. The catalog doubles as a coverage matrix that surfaces
  gaps.

Impact:

- Test fixtures and dev-shortcut seeds share one row-building
  primitive. Future changes to the schema for member, tier_grant,
  legacy_member, historical_person, club_affiliation, etc. update one
  primitive, not two.
- Paid testers receive a discoverable inventory of personas via the
  listing view rather than a code-reading task.
- Future test slices (onboarding, legacy claim, clubs, anti-
  enumeration, search, events, donations) add personas to the
  canonical catalog instead of inventing fixture rows. Coverage grows
  monotonically.
- The harness is excluded from the production image at build time and
  never enabled in production; its detection markers are
  grep-confirmable as zero-residue in any production database. It is
  not part of the cutover-removal surface.

## 1.15 Convention and Invariant Gates

Decision:

Layer-boundary rules and data invariants that can be checked mechanically are enforced at merge by a convention gate (`scripts/ci/assert_conventions.sh` and its delegated checkers), not left to human review. Every check declares what it reads, and one that cannot find it reports that it did not run rather than passing over an empty scope; only a tree that declares itself a fixture may skip, which is what lets the rules themselves be proved red and green inside throwaway repositories. The gate covers template discipline (no branching on raw domain enums, no multi-variable URL assembly, no inline data-island serialization, no unescaped `{{{ }}}` output outside the view-layer allow-list), controller discipline (no direct SQL execution, no direct cookie emission outside the cookie helpers), data-layer discipline (positional SQL parameters only, the canonical UTC timestamp form, presence of every documented append-only trigger, the standard metadata columns on every mutable domain table or a declared family and reason for a table that carries fewer, and an UPDATE that stamps every metadata column its table carries), service discipline (failure audit rows route through the operational-error helper), test discipline (a test seeds rows through the shared factories rather than a hand-rolled INSERT, exempting a table the suite itself creates as a fixture, and, per statement, one whose subject is the database refusing a row; no committed unconditional skip in either the TypeScript or the Python suites, a conditional one being the sanctioned form (and a capability skip additionally refusing to stay silent where the verdict is taken); no row identified by ordering on a timestamp; no assertion decided by an unfrozen clock or unseeded randomness, unless its bound is derived from a budget the code under test declares and says so; no per-test timeout equal to the configured default, which changes nothing and reads as though the case had needed it; temp paths carrying the swept prefix; synchronous spawns carrying the shared bound; and the setup's isolation of AWS credentials and of the rest of the machine left intact, no spawn handed an environment built from scratch in place of the isolated one), audit-log discipline (every `action_type` is a lowercase dotted `domain.event`, and every such literal appears in the data model's action_type catalogue, so the inventory that calls itself authoritative cannot drift from the code), supply-chain discipline (every GitHub Actions reference pinned to a commit SHA), artifact discipline (no tracked archive and no Terraform state in any form, detected by magic bytes wherever the file sits and whatever it is called), migration discipline (a migration file is additive: it drops nothing, renames nothing, edits the schema table not at all, and writes no rows, unless the statement itself declares what it is doing, `-- CONTRACTION:` for a schema removal and `-- DATA CHANGE:` for one that touches rows), comment hygiene (no doc-path references or delivery-epoch labels in code or template comments), deploy-image discipline (every runtime read resolving under the repository root has a matching Dockerfile COPY, every runtime image normalizes the modes of the repository paths it copies, and no copied path is left unreadable by the image's non-root account), and the visual-token and template restrictions of §4.8. Checks that require judgment, or that range over a growing unenumerable set such as service file-header JSDoc accuracy and completeness, are not gated; they are carried by the reviews: the extended doc sync audit for service-header and document accuracy and for the accuracy, against their code, of the operational files the go-live documents name, the adversarial bug-hunt review for defects.

Rationale:

- These rules are easy to state and easy to violate by habit. A mechanical gate catches drift that review misses, because a raw-enum branch, a stray `datetime('now')`, or an inline `JSON.stringify` renders fine while quietly breaking authorization shaping, sort correctness, or island escaping.

- Each gated rule maps to a written layer rule or data invariant with a concrete failure mode, so the gate encodes design intent, not style preference.

- A gate keyed on a hand-maintained list of covered files gives false confidence: a new file that should be covered but is never added to the list passes silently. Such checks belong in the bug-hunt review, which reasons by category over every file in the scope it hunts.

- Enforcement at merge keeps the conventions authoritative without relying on every contributor remembering each rule.

Requirements:

- A new mechanically-checkable layer rule or data invariant enters the gate when it lands, paired with the rule or design decision it enforces.

- A gate rule fails closed with an offending `file:line` and a message naming the canonical site to fix.

- A rule that cannot be checked without judgment, or whose covered set grows unenumerably, is enforced by the bug-hunt review rather than added to the gate.

- The local convention gate and `./run_all_tests.sh` pass before any push.

Trade-offs:

- The gate rejects expedient one-off violations, forcing the canonical pattern even for a single use.

- Each gate rule carries a small false-positive risk that is scoped out with explicit exclusions when the rule is introduced.

Impact:

- Code that branches on a raw enum in a template, assembles a multi-variable URL in a view, executes SQL from a controller, emits a cookie outside the helpers, writes a non-canonical timestamp or a named SQL parameter, drops a documented append-only trigger, records a failure audit row without the operational-error helper, writes a non-namespaced audit `action_type`, or references a GitHub Action by a mutable tag, fails CI and must be expressed through the canonical pattern.

- Service-contract documentation correctness is owned by the extended doc sync audit, which flags any write-path service missing or drifting from its file-header JSDoc.

## 1.16 Multi-repository Structure and Companion-checkout Convention

Decision:

The project is built from three git repositories the team maintains: this public application repository, a private dev-tester repository where developers and testers file bug reports for the maintainer to triage, and a private maintainers' operations repository holding the authoritative work tracker (GitHub Issues), private planning, the private and sensitive project data, the operations documentation (`DEVOPS_GUIDE.md` for operating runbooks, `AWS_OPERATIONS.md` for the canonical AWS reference, and `VAULT_GOVERNANCE.md` for vault governance and continuity), and PII-free operational evidence. One legacy-data refresh script additionally reads a read-only clone of the legacy footbag.org site as a migration fact source; it is not a repository the team maintains. Every companion checkout is reached from the application repository only through gitignored repo-root symlinks whose names are canonical and identical on every machine: `footbag_legacy_repo` for the legacy clone, `footbag_private_repo` for the operations checkout, and `footbag_dev_tester_repo` for the dev-tester clone. Tooling that must name the operations repository on GitHub reads the machine-local `FOOTBAG_PRIVATE_REPO` environment variable. The dev-tester repository, which every developer and tester uses and whose name reveals nothing, is named in the committed harness settings as `FOOTBAG_DEVTESTER_REPO`, so every checkout has it with no per-machine step. References are one-way: the private repositories may cite public files and commits; no committed public file carries the operations repository's name or owner, a machine path, or a private repository's issue numbers.

Rationale:

- Privacy follows classification: PII, member data, credentials, and sensitive coordination live outside the public repository, which stays fully standalone.
- Active work has exactly one authoritative home, preventing the two-status-homes failure mode. Accepted implementation deviations are tracked there too, as closable work items, so no standing status ledger accretes in either repository.
- Maintainer machines lay repositories out differently; a repo-root symlink gives every tool one stable path with zero committed locality, and the environment variable does the same for GitHub-side reads.

Requirements:

- The symlinks are gitignored; committed files never reference a machine path or the operations repository's identity.
- The legacy clone is read-only (the harness deny-lists Edit and Write under its symlink); the credential vault is never committed to any repo (it lives in access-controlled external storage), consistent with the existing secrets-custody rule.
- The public repository builds and tests with no companion checkout and no `FOOTBAG_PRIVATE_REPO` value present; a tool that reaches for an absent companion reports one actionable line, then skips. **Applying infrastructure and the full data load are the deliberate exceptions.** Every environment's Terraform values file lives in the private checkout and is reached through a symlink, so no environment is applied without it: an apply that proceeded without the environment's own values would apply defaults to real infrastructure. Every data rebuild except the development reset and the public-inputs staging rebuild refuses without it, because the membership roster, the vetted legacy-data CSVs and the recorded account rulings live there, and a build without them is wrong in ways nothing afterwards reports. A staging deploy needs neither, so a dev-and-tester with no private checkout can deploy code, ship a local database, or rebuild staging from the committed public inputs alone. That public-inputs rebuild lacks the real legacy members, the roster-based enrichment, the account rulings and board flags, and every member row staging held. It says so before it runs and again as the last thing it prints, and it is refused for production. Only a maintainer's full rebuild restores what it replaced. That refusal and these limits are the intent, not a gap.
- The links are made by script, never by hand-typed commands: the dev-tester link by `scripts/setup-dev-workstation.sh`, which every developer runs, and every other link by `scripts/setup_private_repo.sh`. The latter wires the root link and each environment's values-file link, and links each operator-only secrets file when the private checkout carries it, skipping and naming it when absent. It never replaces a real file with a link and never creates a link whose target does not exist.

Trade-offs:

- Private planning is deliberately undiscoverable from the public repository; contributors are routed to the maintainer contact.
- Each maintainer machine wires its local items (the links, by the linking script, and the environment variable) once, at onboarding.

## 1.17 Deploy-time Host Value Ownership

Decision:

Every deploy-time value in a deployed environment's host env file has exactly one declared owner. There are two, and the dividing question is whether an operator could legitimately want the other value on a running host without a code change.

Terraform publishes a value as a Parameter Store parameter, and every deploy syncs it onto the host. It takes two forms. An arming switch reads `armed` or `dark`, and the deploy derives the matching adapter selector from it. An identifier is read from the resource it names and written onto the host unchanged, so a rename travels with the resource and no literal is repeated anywhere. Parameter history is the audit trail, and a value written out of band reverts on the next apply.

The committed per-environment container environment file declares values that are never an operational choice. The deploy applies that file whole, setting what it lists and clearing what it omits, so the file is the value's source and a host edit does not survive a deploy.

No deploy-time host value is established by a seed that runs only when its line is absent, and none is left to a hand edit at bootstrap. A value whose only writer fires on absence belongs to whoever last edited the host, which is the condition this decision exists to remove.

One class is deliberately not held anywhere but the host: a secret generated on the host for a channel that never leaves it, such as the worker-to-web authentication key. Its owner is the deploy, which regenerates it when absent, and that regeneration is what makes its loss recoverable without a store. The credential vault holds no copy for the same reason.

One value is the host's own record of which environment it is. The first bring-up step writes it once, and every deploy and host script then checks it rather than writes it, refusing a host whose record is missing or differs. It cannot come from the committed per-environment file, which that record selects, and a deploy that wrote it would stamp the workstation's answer onto whichever host it reached.

One class carries personal data that can be neither committed nor written into Terraform: the dev and staging admin allowlist. Its owner is the maintainers' deploy, which sends it from the private operations checkout and writes it whole on each such deploy, an empty file clearing it. A deploy from a machine without that checkout leaves the host's value as it is, and the deploy refuses to write it to a production host. The host's value is therefore always the private file's last delivered content, never a hand edit or an absence-only seed.

Rules:

- Terraform owns a value when an operator could legitimately want the other value without a code change, or when the value names a resource Terraform creates. The committed per-environment file owns it otherwise.

- A value established by a seed that fires only on absence is owned by whoever last edited the host. That is not an owner, and no value is delivered that way. A host-generated secret regenerated on absence is not this case: the deploy owns it, and regeneration is its recovery path.

- Where a switch derives an adapter selector, a boot whose switch and selector disagree fails at startup rather than resolving to a preference.

- Both halves of the deploy carry the same set of syncs and reconciliations, pinned by a test rather than by review.

- A value with no owner is a defect, tracked as one rather than recorded here.

Rationale:

- A value nothing reconciles drifts silently and permanently, and the drift is least visible exactly where it matters most: an adapter selector set to its non-protective value boots as cleanly as one set to its protective value, so an environment shipping without a protection reports healthy.

- Splitting ownership by whether an operator could want the other value puts an audit trail where operational choices are made, and keeps constants of the code beside the code, reviewed with it.

- Deriving a selector from a switch keeps exactly one value authoritative. Two independently settable values that are required to agree is a state machine whose wrong state is reachable by hand.

Trade-offs:

- Two owners rather than one. A single owner would force either a Terraform apply to change a constant of the code, or a code change and a deploy to flip an operational choice that should carry an audit trail.

- Flipping a switch costs a values-file change, an apply and a deploy, which is slower than editing a host. That cost is the point: the slow path is the one that leaves a record.

- Drift is detected by the host verifier, which compares every value against its owner, rather than by AWS Config or AppConfig. With one host per environment and the arming switches as the only values that change at run time, those services would add cost and failure modes without catching anything the verifier misses.

Impact:

- Every value, with its owner, its source, whether it is required and why it exists, is declared once in the host-value catalogue (`scripts/lib/host-values.sh`). The deploy's sync and preflight, the verifier and the bring-up view read it, so a value cannot be owned in one place and forgotten in another.

- Switch-owned: payments, outbound email, URL screening, and outbound URL reachability. The first two are stubbed below production whatever their switch says, because money and mail must not leave a lower environment; the second two run for real in every deployed environment, so their switch is the only thing that decides and the deploy derives their selectors everywhere.

- File-owned: the media storage selector, the secrets resolver, the JWT signer, the captcha selector, and the host constants: the proxy hop count, the database directory and path, the AWS region and the runtime profile.

- Terraform-published identifiers: the media and snapshot bucket names, the JWT signing key alias, the two mail configuration-set names, both feed topics and queues, and the sender identity. The site's base address is published the same way, computed from the custom-domain, record and notice flags so it always names the public name that reaches the platform. Terraform also publishes values that are neither a switch nor an identifier and the deploy syncs them the same way: the log level, and the archive address and its login-redirect flag.

- The archive signing values follow the same test as everything else once the legacy archive is built: the cookie signer selector is a constant of each environment and is file-owned; the key-pair identifier names a CloudFront resource and is a Terraform-published identifier; the cookie domain is published by Terraform only while the archive's custom domain is on, because a browser accepts a parent-domain cookie only from a host under that domain.

- The Configuration Model decision governs how the application reads a deploy-time value; this one governs how the value reaches the host it is read from.

## 1.18 Migrations and Non-production Databases with a Live Production Database

Decision:

Once production is live, its database is the only source of truth, and a schema or data change reaches it only through a committed migration (the migration ledger in the data model and the database layer's own rules hold the file-level rules). Every such change makes one round trip: a developer writes the code and the migration against the public snapshot described below; CI proves it on a database built from `database/schema.sql` with the test factories; staging rehearses it on a fresh copy of production; and production runs it through the migrating deploy. Before production is live, the data-load pipeline and the curated-content seeders build every database, production included, and none of this applies.

Every non-production database is a copy of the live production database. One approved, tested operator script makes the copy on the production host from a snapshot, building a fresh database at production's migration level table by table: it removes every credential and every payment-provider identifier and keeps everything else, member personal data included. The copy goes to staging inside AWS and nowhere else: developer machines run on the test factories, the synthetic personas and a build of public data, and real-data debugging and migration rehearsal happen on staging. CI builds its own data through the test factories and never receives a copy. Staging stops being built by the data-load pipeline and the curated-content seeders once copies replace them. Developer machines build their public data from the committed inputs until those are retired, and from then on from a public snapshot: an allowlisted extract, made on staging from its fresh copy before the personas are added, of what an anonymous visitor can read on the site, with the non-personal configuration a local site needs and the editorial notes kept with public records. It names people as the site publishes them, and holds no account, contact, credential, payment or non-public personal field. It is never committed or published on GitHub: an invited developer fetches it from AWS, and anyone else works on the test factories and the synthetic personas. An erasure or correction reaches it at its next refresh. The script may run before production is live to prove this loop; a copy taken then carries the pre-go-live load.

Rationale:

- Production is where curated content is authored and where members act, so any other source drifts from it. A copy arrives with production's current content, schema and migration ledger, so a migration rehearsed on staging meets the data it will meet in production.

- One script for every environment is the smallest mechanism the project can keep working: no seed files, no committed content exports, and no second code path kept in step with each migration.

- Access control protects the personal data a copy carries. The repository is public, but a copy lives only on staging inside AWS, reached only by a named identity holding the dev-and-tester role or a higher one, on recorded host sessions; the holders are invited, trusted members of the community, who copy no staging data off the host and paste none into an AI tool, and the dev-and-tester role cannot read staging's backups or uploaded media. At this project's scale that control is proportionate; masking personal fields would cost realism and upkeep for little added protection.

- Credentials and payment identifiers are removed because no non-production use needs them and they are where real harm lies: a copied password hash, one-time token or Stripe identifier is a working key or a link to real money.

- Email and payments are stubbed below production by configuration, by the deploy and by IAM, so a copy carrying real addresses cannot mail or charge a member.

Requirements:

- The script follows a classification of every table and column as keep, drop, rewrite or mask, and a test fails on any table or column the classification omits, so a new column cannot reach a copy unclassified. The mask action is available and unused; a field moves to it by changing its classification.

- Removed: password hashes (replaced by a value that can never verify), account tokens, vote receipt token hashes, unsent email bodies and their recipients, and every Stripe identifier. Encrypted ballots and the vote eligibility snapshot are not copied.

- Unstripped data never leaves the production host; only the cleaned database moves.

- The go-live markers carried in the database are reset in the copy, and no scheduled job acts on a copied row as though it were production's.

- Synthetic test personas are added to every copy. While a copy can hold real member accounts, the development test routes (persona switch, test mailbox, claim builder) serve synthetic personas only: the copy builder writes a copy marker into every copy, and the test routes read it, so the restriction travels with the copy itself.

- Staging receives production's media files and the Legacy Archive by a bucket sync inside AWS. Developer machines hold no media files. The one production data a developer machine may hold is a copy of the Legacy Archive, for work on the archive: its pages carry old member contact details, so it is fetched only by script, under a named identity, onto an encrypted disk outside the checkout, as one standing copy that each run brings up to date with production, moving only what changed and never overwriting an edit not yet published. Publishing one edited page is not such a copy: the script fetches that page to compare it and deletes it once the publish is proved. The development media mount answers a missing file with a placeholder that says so.

- A download a developer keeps, and any file a script must keep on the computer, goes in one folder in the home directory, `~/footbag-project-dev`, outside every checkout: public data in `public-site-data/`, private copies in `private/`. Two things go elsewhere: evidence a production readiness run exports goes in the private operations checkout, gitignored; and credentials, installed tools, Claude Code's session records and downloads that can be fetched again stay in the places `scripts/ci/home-paths-allowlist.txt` approves, each with its reason. Before a private copy a person asked for is first made, the script states what it is, where it comes from, its full path and when it is deleted, and takes a typed yes that no flag supplies. Pages downloaded for a named edit are deleted once their push to production is proved, and the push report is kept for a rollback; the standing archive copy keeps its pages. One command lists every private copy on the machine and deletes it.

- A database copy is replaced, never patched: a refresh takes a new copy. A copy of the Legacy Archive, on staging or a laptop, is brought up to date in place, moving only what changed.

- Every migration is rehearsed on a fresh staging copy before it runs on production. Production refuses a migration unless staging recorded applying the same bytes to a copy of production; an operator skips the rehearsal only by declaring it with a reason, which the deploy's closing report states.

- Migrations are fix-forward: a wrong migration is corrected by a later one, and the backup the migrating deploy pins before it runs is the way back for the data. A release older than the database is refused when it lacks a migration that removed something older code reads, unless the operator declares it as an emergency rollback.

Trade-offs:

- Real-data debugging happens on staging rather than on a developer's own machine, which is slower than working on a local copy.

- An erasure in production reaches staging's copy only at its next refresh.

- Uploaded photos and videos are absent on developer machines, and curated content there lags production.

Impact:

- When production goes live, the privacy-governance requirements in 3.9 and the processors statement in the data-governance document are restated to say where member data may live.

- The development media mount gains a placeholder for missing files.

# 2. Data Model

## 2.1 Schema and Versioning

Decision:

Standard metadata columns (for example id, created_at, created_by, updated_at, updated_by, version, and deleted_at, where applicable) are required on mutable domain tables following consistent naming conventions. Immutable, append-only, and certain junction and reference tables intentionally omit some or all mutable-table metadata columns, for example, version, updated_at, and updated_by are omitted from append-only ledger and audit tables. Base tables (with _base suffix) contain all records for their entity, including soft-deleted rows where that entity uses soft-delete semantics. Public views filter deleted_at as required for soft-deleted entities. Entity-specific lifecycle exceptions (for example clubs using status-based archival instead of deleted_at, and media, news items, and deletable events using hard delete) are documented in their respective decisions. Tables use TEXT for UUIDs and timestamps (ISO-8601 format) for portability and human readability. Every stored timestamp is UTC; how a timestamp is displayed is the "Times" rule under Global Behaviors in the user stories.

Rationale:

- Provides uniform metadata structure across mutable domain tables, enabling consistent tooling: migrations, audits, queries, debugging. The stamp answers from the row itself when it was created and last changed and by whom, which is the first question an admin screen, a migration, and a debugging session each ask; the audit ledger holds the account of what each change was, and the two are read together. The version field counts the updates a row has received, incremented on each update, which is also what gives a notification key its uniqueness when the same row carries a repeated event (see the Transaction Model decision).

- Supports schema evolution without bespoke data migrations for each change.

- The platform holds no per-member time zone and converts no stored time to a viewer's clock: converting would need either a stored preference or client-side rendering, and the second breaks the rule that a page works without scripting.

Trade-offs:

- Slight overhead, even for small or simple entities.

- Contributors must understand the metadata pattern to manipulate entities safely.

Impact:

- The domain data model defines tables with these standard columns. Data Model document specifies complete schema including column types, indexes, foreign keys, and constraints. Migrations create base tables and views following this pattern consistently.

## 2.2 Data Access Pattern

Decision:

All data access occurs through a single database module (db.ts) that exports the database connection, a collection of statement-group objects whose properties prepare SQL on first access, and a transaction helper function. Services import this module and execute queries by calling getters that resolve to prepared statements, then invoking `.all/.get/.run` with parameters. `db.prepare()` is only ever called inside a getter or a function body, never at module top level, so importing the database module against an unmigrated database does not fail at import time.

The database module prepares all SQL statements during initialization: member queries (find by email, find by ID, create, update, delete), event queries (find upcoming, find by ID, search by filters), registration queries, media queries, audit log queries, and all other data access operations. Each prepared statement is exported with a descriptive name that clearly indicates its purpose.

Services import the database module and call prepared statements directly, passing parameters as needed. For multi-step operations requiring atomicity, services use the exported transaction helper function which wraps operations in BEGIN/COMMIT with automatic ROLLBACK on error.

Statement Naming Convention: Names follow consistent pattern for discoverability: entityByField for single-record queries (memberByEmail, eventById), entitiesByField (plural) for multi-record queries (eventsByOrganizer, mediaByHashtag), createEntity for inserts (createMember, createEvent), updateEntity for updates (updateMemberTier, updateEventStatus), deleteEntity for deletion operations, whether soft (deleteMember) or hard (deleteMedia, deleteEvent, deleteNewsItem).
 All names use camelCase. Queries returning counts use countEntitiesByField pattern (countRegistrationsByEvent). Boolean queries use hasEntity or isEntity pattern (hasMemberVoted, isEventPublished).

Parameter Binding: All queries use positional parameters (?) rather than named parameters for simplicity and consistency. Parameters are bound using better-sqlite3's automatic parameter binding: .get(param1, param2) for single row, .all(param1, param2) for multiple rows, .run(param1, param2) for modifications. Array parameters are spread: .all(...arrayOfParams). This follows SQLite best practices for SQL injection prevention and performance.

Error Handling: better-sqlite3 throws SqliteError with code property matching SQLite extended result codes. Services catch specific error codes and handle appropriately: SQLITE_CONSTRAINT_UNIQUE indicates duplicate key (a backstop: a repeated submit is caught earlier by the already-holds check of Every State-changing Action Is Safe to Submit Twice; any other duplicate maps to 409 Conflict), SQLITE_CONSTRAINT_FOREIGNKEY indicates referential integrity violation (map to 400 Bad Request or handle as business logic error), SQLITE_BUSY indicates timeout waiting for lock (mapped to a temporary-unavailable service error and rendered as 503; the project adds no second application-level retry loop), SQLITE_FULL indicates disk full (map to 507 Insufficient Storage), SQLITE_IOERR indicates I/O error (critical alert). Services never catch and ignore database errors. Unhandled errors propagate to controller layer where they are logged and mapped to 500 Internal Server Error.

Transaction Semantics: Transaction helper uses IMMEDIATE transaction mode (BEGIN IMMEDIATE) to acquire write lock immediately, preventing SQLITE_BUSY errors during transaction execution. Transactions do not span async operations - all database operations within transaction execute synchronously. better-sqlite3 does not support async functions in transactions because transaction would commit before async operations complete. Services structure transactions to batch all database operations, then perform async operations (email, S3 upload) after transaction commits. Transaction timeout is 30 seconds (enforced at application level), after which transaction is rolled back and error thrown.

Statement Reset: better-sqlite3 automatically resets prepared statements after execution. If a statement throws, it is automatically reset and remains usable. Each getter access compiles a fresh statement; statement objects are not retained across requests.

Example: memberByEmail: db.prepare('SELECT \* FROM members WHERE email = ?')

A service uses these prepared statements directly, wrapping multi-step operations in transactions with proper error handling. The complete pattern: prepared statements with consistent naming exported from central module, services calling them with positional parameters, transaction wrapper ensuring atomicity, and specific error handling for common database constraint violations.

Rationale:

Decoupled Module Load: Lazy preparation decouples application module load from database schema readiness. Tests, migration tooling, and any future code path that imports the database module before applying schema do not crash at import time. The single rule "no top-level `db.prepare()`" is uniformly applied across statement groups and dynamic-SQL helpers, removing the masking that per-test database isolation provided previously.

Simplicity and Transparency: All queries live in one file. Opening db.ts shows every query the application can execute. No hidden abstractions, no magic, no framework complexity. Volunteers can grep for "WHERE email" and immediately find relevant queries. Consistent naming convention makes queries discoverable through IDE autocomplete.

Small Project Appropriate: For a community site with 50-100 total queries, a single organized file is manageable and easier to navigate than dozens of repository files. Repository classes add organizational value when you have hundreds of queries and many developers, but create unnecessary complexity for small teams.

Direct Access: Services call prepared statements directly with no intermediate layers. No class instantiation, no dependency injection, no method dispatch overhead. Just import and call.

Self-Documenting: Descriptive statement names serve as documentation. queries.memberByEmail is immediately clear. The SQL is visible right next to the name for anyone who needs to understand the query. Naming convention eliminates ambiguity: singular names return one record, plural names return arrays.

SQL Injection Protection: Positional parameters (?) with bound values provide complete SQL injection protection. better-sqlite3 handles parameter escaping automatically. Services never concatenate strings into SQL.

Error Clarity: Catching specific SQLite error codes (SQLITE_CONSTRAINT_UNIQUE, SQLITE_BUSY, etc.) enables precise error handling and meaningful error messages to users. Generic catch-all error handling obscures root causes and prevents proper recovery.

Transaction Safety: BEGIN IMMEDIATE mode prevents common concurrency bugs by acquiring write lock immediately. Synchronous-only transaction restriction prevents bugs where async operations cause transactions to commit prematurely. 30-second timeout prevents runaway transactions from blocking other operations.

Testing Simplicity: Tests import the same db module. For integration tests, point at test database. For unit tests that need mocking, the module can be mocked at the import level using standard Node.js testing tools.

Trade-offs:

Per-access SQL Compilation: Lazy preparation re-runs `db.prepare(SQL)` on every getter access. better-sqlite3's prepare is a C-level operation and no statement is used in a hot loop, so the per-request cost is small. Boot-time SQL validation that eager prepares provided is recovered by an explicit test that walks every getter against the current schema.

Single File Growth: As the application grows, db.ts could contain 100+ prepared statement definitions. This remains manageable for small projects but would become unwieldy for large applications with 500+ queries. At that scale, splitting into repository modules would be appropriate.

No Encapsulation: Services directly access database connection and prepared statements. There is no enforcement preventing services from calling db.prepare() and writing ad-hoc SQL. This is acceptable for small volunteer teams where code review catches violations, but would be risky for large teams.

Global State: The database module exports singleton instances (connection and prepared statements). This is simple and performant but means tests must carefully manage database state. No issue for applications with clear test setup/teardown procedures.

Synchronous Transactions Only: Transactions cannot span async operations (HTTP calls, S3 uploads, email sending). Services must complete all database work, commit transaction, then perform async operations. This is a better-sqlite3 design constraint but also a best practice - keeping transactions short minimizes lock contention.

Positional Parameters Only: Using positional (?) rather than named (:param) parameters means parameter order matters. Developer must ensure parameters passed in correct order. Named parameters would be more readable for queries with many parameters, but positional parameters are simpler and consistent across all queries. Trade-off favors simplicity.

Manual Error Code Handling: Services must know SQLite error codes (SQLITE_CONSTRAINT_UNIQUE, etc.) and catch them explicitly. More verbose than ORM-style exceptions, but provides precise control over error handling and recovery. Better for debugging and operational troubleshooting.

Impact:

Database Module Implementation: Single db.ts file exports database connection configured with required PRAGMAs, exports object containing all prepared statements with descriptive names following naming convention, exports transaction helper function using BEGIN IMMEDIATE. Module initialization prepares all statements synchronously at startup. Module is ~200-500 lines for typical application with 50-100 queries.

Service Layer Usage: Services import database module and call prepared statements: queries.memberByEmail.get(email), queries.createMember.run(data), transaction(() =\> { ... }). Services wrap error-prone operations in try-catch blocks, catch specific SQLite error codes, throw business logic errors with meaningful messages. Services never call db.prepare() directly or write SQL inline.

Query Organization: Statements grouped by domain within the exports object (members, events, registrations, media, audit logs, etc.). Comments separate sections for readability. Statements ordered logically: reads before writes, simple before complex. Complex joins include inline SQL comments explaining logic.

Error Handling Pattern: Services catch SqliteError, inspect error.code property, handle known error codes (SQLITE_CONSTRAINT_UNIQUE → meaningful business error, SQLITE_BUSY → temporary-unavailable service error, rendered as 503, SQLITE_FULL → critical alert), propagate unknown errors to controller layer. Controllers log all database errors with safe context only: query name, operation, correlation ID, and redacted parameter summaries (never raw PII, secrets, tokens, emails, or payment details).

Transaction Pattern: Transaction helper executes BEGIN IMMEDIATE, runs provided function synchronously, commits on success or rolls back on error. Services wrap multi-step operations requiring atomicity: create registration + log audit entry, update member tier + log tier change + create payment record. Services never put async operations (await fetch, await sendEmail) inside transaction callback. All async operations occur after transaction commits.

Testing Strategy: Integration tests import db module and execute against test database (:memory: or temporary file). Setup creates schema, seeds test data. Teardown closes connection and deletes file. Unit tests that need to mock database use test doubles or module mocking (jest.mock, sinon). Each test resets database state for isolation.

Monitoring and Debugging: All database errors logged with error.code, query name, and parameters (sanitized). A busy or locked database is retried by the shared SQLite retry helper and, when retries run out, surfaces as a transient-outage error the caller can retry.

## 2.3 Soft Deletes

Decision:

User-facing "delete" operations follow one of three lifecycle patterns depending on the entity type:

1. **Grace-period deletion** (members only): sets a deleted_at timestamp. The account is immediately and permanently inaccessible; the platform offers the member no way to reverse it, and a member who deleted in error asks IFPA outside the platform. Database views for members filter WHERE deleted_at IS NULL, making this transparent to queries. After the grace period, a background job purges PII while retaining the anonymized row for referential integrity. The period exists so an administrator can reconcile audits and payments before the personal data is gone, not as a window for the member to return in.

2. **Status-based archival** (clubs only): sets status = 'archived'. No deleted_at column is used. Club records are never removed from the database.

3. **Hard delete** (events that `EO_Delete_Event` allows to be deleted, news items, media, and all association/link rows): the record is immediately and permanently removed. An event that has taken a registration is canceled instead, and events with published results are preserved permanently.

Foreign keys use ON DELETE NO ACTION for entities under the grace-period deletion pattern (members) to prevent accidental hard deletes while the grace period is active. Hard-delete entities are structured as leaf nodes or are handled via explicit application-level cascade logic at deletion time.

Rationale:

- The grace period lets administrators reconcile audits and payments before PII is permanently purged.

- Historical record for members is preserved as an anonymized row even after PII purge, maintaining referential integrity for audit logs, event results, and payments.

- Hard delete is appropriate for entities with no restore story and no referential integrity concerns (deletable events, news items, media). Association/link rows are always hard-deleted, with changes captured in the audit log. Operational logs and ledgers are append-only and not deletable.

Trade-offs:

- Database views handle grace-period deletion for members with deleted_at filtering, eliminating the need for explicit WHERE deleted_at IS NULL in every member query.

- Hard-deleting events and news items simplifies the cleanup job and eliminates grace-period configuration for those entities at the cost of no admin undo for those deletions (confirmation dialogs are the safeguard).

Requirements:

- The retention-cleanup job runs on the documented cadence and is part of the standard runtime, not an optional add-on. It permanently purges PII from soft-deleted member rows past the configured grace period, hard-deletes rows whose retention window has elapsed, and records each pass on its job-run row; purging a member's personal data also writes that member's audit row.

Impact:

- Controllers and services apply each entity's defined lifecycle action: grace-period deletion via deleted_at for members, status = 'archived' for clubs, and immediate hard delete for deletable events, news items, and media.

- A background job can enforce retention policies and/or permanently remove entities after the configured window according to business rules.

- SQLite UNIQUE treats NULLs as distinct; therefore UNIQUE(email, deleted_at) does not prevent multiple active rows. Enforce active uniqueness with partial unique indexes on canonical normalized values (e.g., lower(email) WHERE deleted_at IS NULL), and define reuse rules explicitly.

- Reuse rules must be explicit: email addresses remain reserved during the account grace period and may be reused only after personal data is purged. Standardized event/club hashtags are reserved permanently and are never reused by another event or club. Enforce active uniqueness with partial unique indexes on canonical normalized values (e.g., lower(email) WHERE deleted_at IS NULL AND personal_data_purged_at IS NULL), and enforce permanent hashtag uniqueness via normalized unique indexes.

### Retention policy

Member personal data: retained for a configurable grace period (Administrator-configurable default 90 days, parameter key: member_cleanup_grace_days) after soft delete, then purged from primary storage. Purge sets credential and contact fields (email, phone, passwordHash) to NULL. For non-nullable identity/location columns retained for referential integrity, the application overwrites values with anonymized placeholders (not original data). Exception: members with HoF or BAP flags keep the record the honor publishes after purge: slug, `displayName`, `bio`, country, profile photo, both archival identity links, and their claim on the legacy account. Credential and contact fields are still nulled, the legal name is still replaced with a placeholder, and other required retained identity/location fields are anonymized as needed. The member row is retained as an anonymized record for referential integrity and audit history.

- Deceased members: memberStatus="deceased" disables login immediately; private contact information is permanently removed after a configurable grace period (parameter key: `deceased_cleanup_grace_days`; in case of error), while historical contributions and honor data (HoF, BAP) are preserved.

- Unfinished accounts: a prospective member's account (registered, onboarding not finished) idle for a configurable period (parameter key: `unfinished_account_cleanup_days`, default 90) is hard-deleted with every row it owns. It holds no shared row, because everything reaching beyond the account is held on its onboarding task rows until onboarding completes, so nothing is anonymized or kept, and no audit row is written about it.

- Membership discipline: a record of an IFPA board decision under Article X of the IFPA bylaws is kept until one year after the member's personal data is purged, the bylaws' window for challenging the decision, then deleted by a daily job. A barred-address hash, the keyed hash of an expelled member's login address that registration refuses, is kept indefinitely, because an expulsion does not end; it holds no address. The hash key is derived from the session secret, as the other keyed hashes are.

- Club records: Club records are never permanently deleted and do not use the deleted_at soft-delete pattern. Club archival is performed by setting status = 'archived'. The deleted_at column is not present on the clubs database table. A club persists whether or not it has co-leaders, and a successful leadership claim or a new current affiliation returns an inactive club to `'active'`; archiving is final.  

- Media, news items, and deletable events: hard-deleted under the hard-delete pattern above, with no grace period; events with published results are never deleted. Deleted media persists in backups until backup retention expiry (operational constraint).

- Audit logs: a daily job deletes rows older than `audit_retention_days` (never less than seven years); entries name people by id and exclude IP addresses, under Immutable Audit Logs with Privacy-safe Fields.

- Infrastructure logs: the CloudTrail record is kept 365 days in its bucket and 90 in its log group; CloudFront access logs 90 days; production application logs 90 days and nginx logs 30 (staging 30 and 14); each host's system journal 90 days, within 1 GB. They carry operator and viewer IP addresses, and the trail can record the parameters of AWS calls, including an address an administrator releases from the email suppression list. They leave only by expiry; an erasure does not reach them. This is a documented exception to the logging rule in the data governance rules.

- Financial records: retained as required for reconciliation/compliance, but after deletion windows, personal identifiers are removed/anonymized where feasible while keeping transaction integrity.

- Member-to-historical_person link: `members.historical_person_id` is a nullable foreign key with ON DELETE NO ACTION; historical_person rows are never deleted. The link is held through the grace period and cleared at the PII purge, except for HoF and BAP honorees, per the reversion rule in Member, Legacy Member, and Historical Person Entity Types; once cleared, person-context pages render from the historical_person record only.

## 2.4 Member, Legacy Member, and Historical Person Entity Types

Decision:

The platform represents people using three distinct entity types stored in three tables: `members` (authenticated accounts), `legacy_members` (imported old-site accounts from the legacy data dump), and `historical_persons` (archival identity records of past participants sourced from event data and club data). These entity types have different primary keys, different URL namespaces, and different privacy and capability rules. Three FK linkages (rule 3) express the identity overlaps between them; unlinked rows in `legacy_members` and `historical_persons` remain archival read-only records.

Rules:

1. Three entity types. The identity model uses three distinct tables, one per entity. A given real-world person may correspond to rows in any combination of the three, via the FK linkages in rule 3.

   - `members` = authenticated accounts on this platform. Identified by `members.id`; addressable by `members.slug`. Hold credentials, tier, profile fields, optional avatar, mailing-list subscriptions.

   - `legacy_members` = imported archival records of old footbag.org user accounts (from the legacy data dump; an id it does not cover stays a seeded stand-in). Identified by `legacy_members.legacy_member_id` (the old-site account id). Read-only after import, except to clear the personal fields of a person who asks for erasure; never deleted, except a seeded stand-in the account rulings collapse into another account; hold no live credentials. Persist as the permanent audit record of a legacy account even after a current member claims it.

   - `historical_persons` = archival records of past participants sourced from event data and (future) mirror club-roster extraction. Identified by `historical_persons.person_id`. Read-only; never deleted; hold no credentials. Contact information, if present, is admin-surface only and never publicly rendered.

2. URL namespaces. Two general person URL namespaces exist:

   - Member profile URL: `/members/{slug}`.

   - Historical-person URL: `/history/{personId}`.

   Every general-purpose person link in any service MUST go through `personLink.personHref`, which dispatches: `/members/{slug}` when the viewer can open that member's profile, otherwise `/history/{personId}` when the viewer can open that page, otherwise null, and the name is plain text. No service constructs person URLs directly.

   Discipline-specific pages render person-related aggregates (event results, partnerships, records, etc.) as SECTIONS on the canonical person page (`/history/{personId}` or `/members/{slug}`), not under their own discipline-scoped person namespaces. Discipline-specific URL namespaces own discipline CONTENT only: events, aggregated team/partnership lists, record tables, trick catalogs, section landings, and informational pages. They do NOT include per-person deep-dive URLs; per-person data belongs on the canonical person page as sections, not under parallel discipline-scoped person URLs.

3. Linkages. Three FK relationships express the identity overlaps between entity types. All three are nullable; `ON DELETE NO ACTION` throughout. Rows in `historical_persons` and `legacy_members` are never deleted, apart from a seeded `legacy_members` stand-in the account rulings collapse.

   - `members.historical_person_id` → `historical_persons(person_id)`. Non-NULL = this member claims that historical identity. Partial UNIQUE index enforces at most one live member per historical person.

   - `members.legacy_member_id` → `legacy_members(legacy_member_id)`. Non-NULL = this member has claimed that legacy account. Partial UNIQUE index enforces at most one live member per legacy account.

   - `historical_persons.legacy_member_id` → `legacy_members(legacy_member_id)`. Non-NULL = the mirror/dump named this historical person with that legacy account id (archival provenance). Partial UNIQUE index enforces 1:1.

4. Claimed historical persons redirect to member profile. When `members.historical_person_id` is non-NULL for a given historical person, the canonical URL is the member's `/members/{slug}`. `GET /history/{personId}` for a claimed historical person redirects to `/members/{slug}` when the viewer can open that profile; a visitor stays on the history page of an ordinary member, which names no account. The redirect is temporary, because a claim can be undone.

5. Reversion on account deletion. When a member's PII is purged (after the grace period per the Soft Deletes section), the application, in one transaction: (a) sets `members.historical_person_id = NULL` and `members.legacy_member_id = NULL` on the anonymized row; (b) clears the claim pointer on the corresponding `legacy_members` row by setting `claimed_by_member_id = NULL` and `claimed_at = NULL`, returning that legacy account to the claimable pool. Subsequent `personHref()` resolution reverts from `/members/{slug}` to `/history/{personId}`. A HoF or BAP honoree is exempt from both: the honor is for life, so the links and the claim survive the purge and their record goes on resolving to `/members/{slug}`. Returning an honoree's legacy account to the pool would offer their identity, and the honors that come with it, to the next person who shares the name.

6. Historical persons confer no member capabilities. A row in `historical_persons`; whether claimed or unclaimed; does NOT confer authentication, inclusion in member search, contactability, profile ownership, mailing-list subscriptions, or any current-member privilege. See the Security, Privacy, and Historical Record Governance section and DATA_GOVERNANCE.md §3. A `historical_persons` row also carries its own admin-settable `is_deceased` flag, independent of `members.is_deceased`; its effect on claiming is specified in `M_Claim_Legacy_Account` and `A_Mark_Member_Deceased`.

7. Imported legacy accounts live in `legacy_members`, never in `members`. Legacy migration imports old footbag.org user-account rows into the `legacy_members` table (§4.14b of DATA_MODEL). `legacy_members` rows are permanent archival records; they are never deleted, apart from a seeded stand-in the account rulings collapse. They do not grant authentication and are not visible on current-member surfaces. When a current member completes the claim flow (§6.5 and the `IdentityAccessService` entry in SC) for a legacy account, the application sets `legacy_members.claimed_by_member_id` and `claimed_at`, copies merge-eligible fields to the claiming `members` row (fill-if-empty merge semantics; the live account always wins for login and auth fields), and (if the legacy account's `legacy_member_id` matches a `historical_persons.legacy_member_id`) also sets the claiming member's `historical_person_id`. The `legacy_members` row itself is not mutated at claim beyond the two claim-state columns.

Rationale:

- Prevents the conceptual slippage where "historical person" and "member" get conflated, which would leak member-only capabilities (contactability, search inclusion) onto archival records.

- Gives `personHref()` a single documented contract: general person URL dispatch. Every person link in any service obeys the same dispatcher.

- Aligns deletion-reversion behavior with the URL dispatch rule so a claimed-then-unclaimed member's links work correctly without ad-hoc per-service logic.

- Reuses the HP-vs-member pattern consistently: one person → one canonical URL → all data about them rendered as sections on that single page. Prevents per-discipline duplication of person-centric data across parallel URL namespaces.

## 2.5 Immutable Audit Logs with Privacy-safe Fields

Decision:

The audit log (`audit_entries`) is the accountability record of governance- and security-significant changes: what changed, who did it, when and why. One policy governs it.

- What is audited: a state change that an administrator, a member or the system makes to a member's account, standing, money or content, to a club or curated record, or to the platform's configuration, where the trail is needed to reconstruct who did what, when and why: grants, overrides, role changes, deletions, claims, disputes, payments, corrections, moderation, configuration.

- What is not: a read (Every GET Is Read-only); an act that changed nothing (a repeat, a no-op, a prompt, a pending state); a fact a dedicated table already records, unless a named reader needs the audit row; anything concerning a person who is not a member. The named readers are the claim-evidence view, the payment history and refund totals, the quiet-club check, and the check that recognises a repeated submit. A started checkout is recorded because it is a payment event, not a pending state. A claim that changes no tier leaves its tier-ledger row and no tier entry here. The allowlist that makes a registrant an administrator writes entries for a person not yet a member; it exists only outside production. A prospective member's onboarding answers, claim evidence included, are written in the transaction that completes onboarding, so they enter the log only once the person is a member. A scheduled job's trail is its `system_job_runs` row.

- Fields: when it happened, actor type and actor member id, action type, entity type and id, a category derived from the action type through one map, an optional reason, and metadata. The actor is whoever really acted: a tier a member bought, and the Active Player period it ended, name the buyer, although the system writes them when the payment settles. A row for something no person did names no member as its actor.

- Values: a change to any existing record keeps each changed field's value before and after, and a removal keeps what was removed, because a change is reviewable and reversible only from what the value was. The one exception is a member's edit of their own profile, registration, media or posts, which names the changed fields only: those values are the member's own, and the log outlives an erasure.

- Personal data: people are named by member or entity id. No row holds an IP address, a user agent, a name, a raw or masked email address, a secret, or free text a member typed while acting on their own record. The deliberate exceptions: the values above, which include a member's words an administrator removed; account-claim evidence, which names an email address only as a keyed hash; and a curated record's competitor names, which are already public and which a deleted record leaves nowhere else. An administrator's stated reason for an act is kept as the row's reason. A note typed when closing a work-queue item is not such a reason: it stays on the queue item, and the row records the decision. An operational-failure row records the error's class, never its message.

- Retention: the daily cleanup deletes rows older than `audit_retention_days` (default 2555 days, seven years); nothing else updates or deletes a row, and account erasure does not reach a row inside that window.

- Reading: administrators read the log through the viewer, its monthly summary and its export. The export takes a required date window of at most 90 days and returns every row in it. A member's own data export lists, by type and time only, the entries in which they are the actor or the subject.

Rationale:

- Audit log database table (append-only, never edited) simplifies governance and investigations.

- Member IDs are necessary for administrative reconciliation and dispute resolution.  
  Audit logs intentionally exclude IP data; actor identity is recorded via authenticated account context (member id) rather than network identifiers.

- Naming people by id keeps a row meaningful after erasure clears the name everywhere else.

- Leaving out non-events and duplicates keeps the log a record of change, so the viewer, summary and export stay readable and complete.

Trade-offs:

- Seven-year retention increases storage costs (acceptable for compliance).

- Immutability is enforced by database triggers that refuse every update and every delete except the retention purge. Off-host, the log is preserved inside the encrypted database snapshot backups, which the cross-region disaster-recovery bucket protects with S3 Object Lock in governance mode, which no ordinary credential can lift.

- Values an administrator's correction keeps outlive an erasure for up to seven years: the accepted cost of a reviewable correction.

Impact:

- Every change the policy names as audited writes an entry; the policy lists what does not.

- Audit schema includes full actor context for investigations.

- Audit log display surfaces must render the 'reason' field (and any free-form admin-authored text) with Handlebars default escaping. Raw HTML rendering (triple-stache, SafeString, or client-side innerHTML) of admin-authored audit content is forbidden.

- The admin viewer, its filters and its export are specified in `A_View_Audit_Logs`; reading or exporting the log records nothing (Every GET Is Read-only). Beyond routine debugging and fact-finding, the viewer supports review of privileged actions, including an admin acting on their own or a targeted member's record, and reconstruction of what happened and when.

- Integrity rests on the application-level append-only triggers and the locked off-host backups above.

## 2.6 Hashtags and Media

Decision:

Events and clubs must define unique, standardized hashtags. These are validated at creation to prevent collisions. Member-uploaded media tagged with a standard hashtag auto-links to corresponding event/club galleries on page load, leveraging this convention. Users may also invent new hashtags, and these may be discoverable by other members. Also, the \#tutorial hashtag will receive special attention for member-created educational media. The User Stories document provides the rest of the detail for these use cases.

Hashtag-driven coupling extends to freestyle tricks and persons in addition to events and clubs. Trick slugs (e.g. `#ripwalk`) are stored as freeform tags (`tags.is_standard=0`); uniqueness is inherited from `freestyle_tricks.slug PRIMARY KEY` and the no-rename commitment makes the slug a stable canonical identity for life.

A trick takes the bare token: its slug, its hashtag body (the text after `#`), and its detail-page URL segment are one identical lowercase underscore token. A set, an operator or modifier, and a trick family have no hashtag of their own; each one's page links to a curated gallery where one exists. The concrete forms are specified in `V_View_Trick_Reference_Videos`, and the redirect of a modifier or operator to its own page in `V_View_Trick_Detail`.

A person is credited by a player hashtag, `#player_{person_slug}`, whose slug is a member's own slug or a historical-person record's folded name; it is freely creatable, never creates an identity, and one matching neither is an ordinary hashtag; the uploader hashtag `#by_{member_slug}` is system-applied and names who uploaded. Records have no separate hashtag namespace; record-attributed media is reachable through its parent trick's gallery. No foreign key exists from `media_items` to domain tables; domain coupling is tag-based. An event's or club's cover photo is the one pointer the other way, `cover_media_id` on `events` and `clubs`, honoured only while that photo still carries the entity's hashtag, so the hashtag still decides what belongs to an event or club. `tags.standard_type` remains scoped to events and clubs.

Every other slug and hashtag body the site or the historical pipeline makes from text comes from one folding rule, held as one committed copy of the Unicode CLDR Latin-ASCII transliteration table that the server, the browser scripts and the pipeline all read: transliterate, lowercase, drop apostrophes, and turn any other run of characters into one underscore. Text holding a letter or digit with no a to z form is refused rather than shortened. Every server-side check on a typed hashtag or slug goes through one module, and a person is shown a folded value before it becomes permanent. Every name search compares by the same table, through one function; it also accepts the German and Nordic two-letter spellings (Mueller for Müller) and leaves other scripts as typed. Trick slugs are curated by the freestyle dictionary and keep their own form; mailing-list names are email-style and outside the rule.

Alias hashtags for tricks canonicalize to the parent trick's slug at write time on every curator path (admin UI, seeder, migration script); `tags` and `media_tags` therefore carry canonical slugs only, and `freestyle_trick_aliases` is the single source of truth for the alias-to-canonical mapping.

Rationale:

- Unique hashtags provide unambiguous linking between media and entities.

- Member self-tagging leverages community participation.

- Suggested hashtags at creation time guide correct tagging (it is possible to build an auto-fill feature using AJAX as an optional extra usability detail).

- A hashtag token ends at the first non-word character, so a hyphen would split `#double-leg-over` into `#double`; the underscore keeps a multi-word trick one searchable token. Members find media by typing the hashtag, so the slug, the stored media tag, and the hashtag must be the identical underscore token for that search to be uniform.

- One folding rule makes one name yield one token everywhere: a member's player hashtag matches a historical record's, an event hashtag the pipeline makes matches what a person types, and a preview shows exactly what is stored. The CLDR table is the recognised transliteration standard, so letters such as ß and Æ are spelled out rather than lost.

Trade-offs:

- Hashtag uniqueness validation enforced by database.

- Auto-linking query on every page load adds latency.

- Mis-tagged media won't appear in correct galleries (user education required).

- Text in a non-Latin script cannot be a hashtag or slug; a display name may still use any script.

- Underscore URL segments are not the SEO-standard word separator (search engines read a hyphen as a word break and an underscore as a joiner); accepted so the URL segment, the slug, and the searchable hashtag remain one identical token.

Impact:

- Event/club creation validates proposed hashtag uniqueness.

- Media upload accepts multiple freeform tags.

- Gallery page load scans media by hashtag to build display list.

- Popular hashtag views and the Browse page use aggregated hashtag statistics computed by background job.

- Standardized event and club patterns, and the validation every hashtag passes, are specified in the user stories' Global Behaviors (hashtags, and security and validation).

## 2.7 Encryption at Rest

Decision:

S3 buckets that hold application data (database snapshots, member-uploaded media, curated media, error pages) use SSE-S3: server-side AES-256 encryption with S3-managed keys. The local SQLite database file on the Lightsail instance is stored unencrypted as an explicit deployment trade-off; mitigations include restricted instance access, least-privilege IAM, OS hardening, and encrypted S3 backups with defined retention.

Rationale:

- The platform's data is community membership data, not financial or regulated records, and card data never touches the platform because Stripe holds it; SSE-S3's AES-256 at-rest encryption meets the protection requirement for this data class.
- The payloads that require strong confidentiality are encrypted above the storage layer and do not depend on S3 encryption: ballots use application-level KMS envelope encryption (§3.7), passwords are argon2id hashes, and operator secrets live in SSM SecureString. S3 object encryption is defense-in-depth for the residual data, not the primary control for any secret.
- A customer-managed KMS key would add an independent decrypt-authorization gate, a per-decrypt CloudTrail trail, and an operator-controlled key-disable switch, but those gains are small in this deployment: the single runtime role needs both S3 read and key decrypt, so the gate adds no separation here, and per-object audit granularity is diluted once the bucket-key feature needed to control KMS cost is enabled.
- SSE-KMS would add failure modes that work against volunteer-maintainable simplicity: a disabled or misconfigured key takes media rendering and database restore offline, and it interacts poorly with the cross-region replication the backup design relies on, where a key must exist in each region with decrypt and encrypt grants on the replication role and a misconfiguration silently breaks the disaster-recovery copy.

Requirements:

- Every S3 bucket holding application data sets a default-encryption rule that selects SSE-S3 (AES-256), so any object written by any client lands encrypted at rest with no application-side encryption code.
- Public access is blocked on every application-data bucket; object access is granted only to the runtime assumed role and approved administrator principals.
- Customer-managed KMS keys are reserved for the cases that need non-exportable key custody or application-level secrecy: session-JWT signing, ballot encryption (§3.7), and SSM SecureString parameters. The environment's SecureString key also encrypts the two notification topics in the primary region, the alarm topic and the mail feedback topic, and its key policy grants the mail, monitoring and EventBridge services use of the key so they can publish into them. The alarm topic's sibling in the recovery region carries only notices AWS generates and holds no customer key, since the key lives in the primary region. A second primary-region alarm topic holds no customer key for the same reason: it carries only the alarms that report that key disabled or the alerting path changed, so disabling the key cannot silence its own alarm.
- Every bucket, without exception, carries a bucket policy denying any request where `aws:SecureTransport` is false. Encryption at rest and encryption in transit are separate obligations and this is the second one: the framework names the bucket policy as the mechanism, and a posture where every client happens to use TLS is not the same as one where plaintext is refused. It costs nothing, because every access path is already TLS, and `scripts/ci/check_bucket_baseline.sh` fails a tree where a bucket lacks it, alongside its encryption configuration and its public access block. One consequence is load-bearing rather than incidental: CloudFront reaches an origin-access-control bucket over HTTPS only while `signing_behavior` is `always`, so downgrading that setting on any distribution would start taking 403s from S3.
- The Terraform state bucket is governed by this decision too. It holds no application data, but it is the account's densest concentration of secret material: state records resource attributes in plaintext, so any secret a provider generates or reads back lands in it. It takes SSE-S3, the transit deny, versioning and a public access block like every other bucket. Superseded state versions expire after 90 days, except the newest twenty of each state file, which are always kept because lost or damaged state is recovered from them. Two stronger controls were considered and declined. A customer-managed key would add a second gate, but the operator identity that reads state holds full administrative access today, so the same principal would hold the bucket and the key — the identical reasoning that declines customer keys above, and the answer changes once that identity is scoped down. Object-level access logging was declined because nothing in this account consumes such a log, and a log with no reader is a cost and a false assurance rather than a control; the answer changes when a detection or query pipeline exists to read it.

Trade-offs:

- There is no per-object access record on the application-data buckets: S3 server access logging is enabled on none of them and CloudTrail records management events only, so a read of an object by a permitted principal is recorded nowhere; GuardDuty's S3 protection analyses object-level events for anomalous reads, writes and deletes and raises a finding, but keeps no record of them. Incident response therefore rests on IAM and bucket-policy scoping, on CloudFront access logs for the viewer read path only, and on CloudTrail management events; the per-decrypt audit trail and operator key-disable containment that a customer-managed KMS key provides are forgone, and so is any object-level record that would substitute for them.
- Decrypt authorization is governed by S3 and IAM permissions alone, without a second key-policy gate independent of bucket access.

Impact:

- Terraform sets `apply_server_side_encryption_by_default` with `sse_algorithm = "AES256"` on each application-data bucket; new application-data buckets inherit the SSE-S3 default.
- Cross-region replication of media and snapshots carries no KMS key dependency, keeping the disaster-recovery and restore paths free of key-availability failure modes.
- Local SQLite remains unencrypted on the Lightsail volume; the property the platform relies on is "no plaintext leaves the host", satisfied by the SSE-S3 backups plus host-access controls.

## 2.8 System Member Account

Decision:

The platform maintains a single unauthenticatable system member account, distinguished by `members.is_system=1`, used as the owner of platform-published content. The system-member row is a regular `members` row in every other respect: same render path, same hashtag rules, same gallery rules, same moderation flow. There is no parallel "system content" subsystem.

Rationale:

The platform publishes content not attributable to any individual member, including landing-page demo loops, page illustrations and cartoon images, well-known event photos, freestyle trick reference videos, record clips, and similar curator items. The same ownership construct extends to future categories such as tutorials and historical content. There is no parallel curator subsystem; all curator-attributed media reuses the unified `media_items` family, distinguished from member content only by `uploader_member_id = system_member_id` and the auto-applied `#curated` tag. A regular member account with one distinguishing flag reuses every existing content pathway -- render, search, moderation, hashtag discovery, gallery linkage. A video a page features in a fixed spot (a demo loop, a featured clip) is a curated media item rendered from the store, never a static file or a link written into page code. A non-member ownership construct would require parallel implementations of all of these for marginal gain.

Single-row enforcement means there is one identity to reason about, not a class of system accounts. Schema-level singularity prevents proliferation of "special" accounts each with custom rules.

Unauthenticatable by data shape: zero credentials. No login flow can produce a session for the system account because no row matches an email-lookup query and there is no password to verify.

The system-member row is brought into existence by operational seeding, not by any web-UI action. The same operational mechanism pre-loads system-account-owned content for go-live. Admin web-UI interaction is required only for post-go-live interactive uploads (see `A_Upload_Curated_Media`). This separation matters: pre-go-live content can be seeded before any admin user exists, and staging reset/rebuild does not require an admin step.

Post-go-live, content the system account owns is written by admins acting on its behalf. Admins log in as themselves; the controller writes `uploader_member_id = system_member`. The admin-actor-of-record is not stored on the resulting `media_items` row, but the audit log records admin actor, timestamp, and affected entity for any subsequent investigation. This matches existing admin-action audit conventions (see `A_Moderate_Media`, `A_Override_Member_Data`).

Requirements:

- Exactly one row in `members` has `is_system=1`. Enforced by partial UNIQUE index on `members(is_system) WHERE is_system=1`.

- The default `display_name` is `Footbag Hacky`. The system-member row is created by operational seeding (`scripts/seed_fh_curator.py`); no admin web-UI action is required to instantiate the row.

- The system-member row has all credential fields NULL (`login_email`, `login_email_normalized`, `password_hash`, `password_changed_at`) and `personal_data_purged_at` NULL. Enforced by a third branch on the members credential CHECK.

- The system-member row is exempt from member-erasure flows; the account-deletion service skips `WHERE is_system=1`.

- The system-member row participates in the same public surfaces as any other member: authenticated member search, its member profile (`/members/{slug}`) and any linked historical-person page (`/history/{personId}`), avatar, and gallery/bookmark ownership on `/media`. No system-account-specific render rule exists.

- Code never references the system account by literal display_name. All lookups go through `is_system=1` or the resolved member id. Display name is mutable via `A_Override_Member_Data`.

Trade-offs:

- The members credential CHECK gains a third branch ("alive without credentials"). The alternative (sentinel email + unrecoverable password hash) leaves more bug surface and does not represent the design intent in the data shape.

- The admin-actor-of-record is not visible on individual `media_items` rows after upload. The audit log is the authoritative record.

- An admin rename of the system account's display_name may break inbound links to the old `/members/{slug}` URL if the slug regenerates. Volunteer-maintainability trade-off: admin reviews slug stability at rename time. This is a member-system property, not specific to the system account.

- The system account appears on the same public surfaces as any member rather than via a special-cased render path. This is intentional: volunteers and visitors do not need to learn a system-account-specific render rule.

Impact:

- New schema: `is_system` column + partial UNIQUE index.

- Members credential CHECK gains a third branch.

- The seeded mascot account (Footbag Hacky) carries `is_system=1` with NULL credentials.

- Account-erasure service includes a single guard skipping `is_system=1`.

- A new admin US (`A_Upload_Curated_Media`) describes the interactive admin act-as upload path.

- Bulk seeding of pre-loaded system-account content (operational tooling) is written against the same ownership construct.

## 2.9 Administrator Role Lifecycle

Decision:

The administrator role on `members.is_admin` is granted through two paths: the steady-state in-app path (`A_Manage_Admin_Role`) and an out-of-band bootstrap path used only at platform inception or when no usable admin remains. Both paths produce identical per-row DB write and audit shape; they differ in actor identity, source of the target identity, and the environment-specific mechanism that expresses operator intent for the bootstrap path.

Rationale:

- The steady-state path is the lifetime path: an admin selects a member, may give a reason, and the system writes `is_admin=1`, the role's Tier 2 invariant where the target holds less, and an `audit_entries` row with `actor_type='admin'` recording the tier movement.

- The bootstrap path covers the chicken-and-egg case: no app UI can produce the initial admins because no admin can authorize them. The grant therefore crosses the role boundary set in the "Role and boundary matrix" section of DEVOPS_GUIDE.md (private GitHub repo): a System Administrator with host or AWS-console access acts on behalf of the system to provision initial Application Administrators.

- Bootstrap expresses operator intent through environment-isolated mechanisms. Dev and staging use a workstation-supplied email allowlist (gitignored on the workstation; injected as `FOOTBAG_DEV_INITIAL_ADMIN_EMAILS` by the deploy pipeline) that auto-promotes matching registrations. Production uses a single-shot SSM-stored claim token consumed via an in-app endpoint by an already-registered member. The two mechanisms share no env vars and no code paths beyond the shared service primitive that writes the resulting `is_admin=1` plus Tier 2 grant.

- The audit log is the authoritative grant trail in both cases. Steady-state grants record `actor_type='admin'`; bootstrap grants record `actor_type='system'`. The action_type is mechanism-specific so audits can be partitioned per source: `admin.bootstrap_grant` for the production SSM-token path, and `admin.dev_register_allowlist_grant` for the dev/staging email-allowlist.

Requirements:

- Two grant paths exist: in-app `A_Manage_Admin_Role` (steady state) and out-of-band bootstrap (the first admin, and recovery when no usable admin remains). No third path.

- Both paths write, in one transaction, `is_admin=1`, an `audit_entries` row, the `admin-alerts` subscription, and, where the target holds less than Tier 2, a `member_tier_grants` row establishing the role's Tier 2 invariant; a target already at Tier 2 or Tier 3 keeps the tier they hold. One rule and one implementation serve every grant path, so no path turns away a grant it would then have to enable by hand through a tier override. Bootstrap uses `actor_type='system'` for both the admin flag and the tier grant, with the mechanism-specific action_type described above; steady-state uses `actor_type='admin'`.

- Dev and staging bootstrap is an email allowlist matched at registration time. Source: an operator-local file in the maintainers' private operations checkout, reached through the canonical repo-root symlink because it carries maintainer email addresses, parsed by the deploy pipeline into the `FOOTBAG_DEV_INITIAL_ADMIN_EMAILS` env var written to `/srv/footbag/env` on the target host. A deploy from a machine without that checkout leaves the host's value as it is. The env-config layer fails fast at boot if the var is set on a production host, and the deploy pipeline refuses to write the value to a production host. The runtime mechanism lives in `src/dev-bootstrap/runtime.ts`.

- Production bootstrap is a single-shot SSM-stored claim token. Source: `/footbag/production/app/bootstrap/admin_token` as a SecureString parameter, generated and stored by a System Administrator at initial provisioning or for a recovery, together with the one member who may claim it, the reason and a 24-hour expiry. That member, logged in, submits the token at `/admin/bootstrap-claim`; the endpoint reads the SSM value via `SecretsAdapter`, performs constant-time comparison, writes the `is_admin=1` plus Tier 2 grant plus audit row atomically, then deletes the SSM parameter as cleanup. The named member and the expiry close the bootstrap even if the deletion fails: only that member can use the token, and only for 24 hours. The grant does not depend on there being no admin, because an admin who can no longer serve still holds the role, and that is when recovery is needed. A refused claim grants nothing and leaves the token for the operator. A second claim attempt returns the same response shape regardless of token validity.

- Revocation is steady-state only via `A_Manage_Admin_Role`. There is no bootstrap revocation path: recovery only adds an admin, so a mistaken recovery removes nobody and a failed one leaves the site as it was.

- The bootstrap mechanism's input is operator-supplied at runtime and is never committed to the repository. Canonical docs, plans, code, and tests refer to the input by role only.

- Admin entitlement implies tier entitlement. Tier predicates (`hasTier1Benefits`, `isTier2Plus`, `isTier3`) short-circuit to `true` when `members.is_admin = 1`, regardless of whether a `member_tier_grants` row exists for that member. The atomic Tier 2 write on the grant path is the source of truth for the invariant; the predicate short-circuit makes the invariant explicit at every downstream gate site (curator media operations, member-owned gallery writes, member upload) so an admin acting in their admin capacity is not 403'd by a missing tier-grant row.

Trade-offs:

- Losing every usable admin requires SysAdmin re-bootstrap rather than self-service recovery. Acceptable because it is a recovery scenario and the audit-row mitigation is identical to inception.

- Environment-isolated bootstrap mechanisms cost one additional code surface (SSM-token claim endpoint) compared to a single shared mechanism. Acceptable because the alternative is sharing a privileged env-var allowlist across dev/staging/production, where an operator typo or workstation-file leak could land an unintended admin on production.

Impact:

- `A_Manage_Admin_Role` (US §7.6) covers the steady-state grant flow and is enforced in the app.

- Dev/staging bootstrap mechanism is operator-facing; the workstation file and deploy-pipeline plumbing are documented in AWS_OPERATIONS.md (private GitHub repo).

- Production bootstrap mechanism is operator-facing; the SSM-token provisioning and claim flow are documented in DEVOPS_GUIDE.md (private GitHub repo).

- The bootstrap grant satisfies the "could be done also by a System Administrator (a developer role not a user role)" clause in US §7.

## 2.10 Member Name Model

Decision:

Registration collects the legal name as two recorded parts, `family_name` (required) and `given_names` (optional), plus `display_name` (optional, defaulting to the two assembled). The family name is recorded rather than guessed from the last word of one string, because that guess is wrong for a member with two surnames, a name particle, or a family name written first, and the family name is the private matching anchor every claim path gates on. It is the required half for the same reason. The display name must end with the recorded family name after suffix stripping, and the slug is held to that name's final word, because a profile URL carries no spaces; the comparison folds both sides to letters and digits, since a slug carries nothing else. The display name and its slug are permanent to the member and change only through an audited administrator correction. The field rules and registration copy belong to `V_Register_Account`, `M_Edit_Profile` and `A_Override_Member_Data`. Imported legacy account rows (`legacy_members`) carry a single name string, are never split, and are exempt from the surname constraint; the surname on that side of any comparison is still derived from the whole name.

Rationale:

- Claim matching depends on a reliable surname signal on live accounts; an unconstrained display name would break the primary non-email anchor.
- The community expects real identities on member profiles, while a display name allows preferred forms (diminutives, alternate spellings) without severing the surname link between the two fields.
- Legacy data predates the model; an imported `real_name` is the best-available name from the export and may be a display name or a username. Retrofitting the constraint onto imports would fabricate data.
- A slug the member cannot change keeps inbound links and person-link dispatch stable; the administrator correction is the deliberate, reasoned and audited exception to that stability.

Requirements:

- `legacy_members` rows are exempt; the import preserves names as delivered.
- Member-declared former surnames (stored as declared anchors, always private to the member and admin) extend the surname-matching surface across all claim paths; the first-name nickname table (`given_name_variants`) covers first-name equivalences only, never surname changes. A curated whole-name variant row (`name_variants`) may reach a candidate whose surname differs; the claim step then offers to record that surname as a declared former surname, so the surname rule still decides the claim, and corroboration still binds every old account.

Trade-offs:

- A member whose surname legally changed uses the declared-former-surname affordance rather than a divergent display name.
- Suffix-stripping surname extraction is heuristic; unusual compound surnames may need the admin help path during claims.
- A slug the member cannot change trades rename flexibility for link stability. An administrator correction buys the rename back at the cost of the old address, which is why it is an administrative action and not a self-service one.

Impact:

- Registration and `M_Edit_Profile` enforce the constraint; the user stories own the acceptance criteria and copy.
- The claim step matches on the member's recorded surname and middle names plus declared former surnames.
- Imported rows carry a name-quality asymmetry that claim-candidate surfaces present as-is.

## 2.11 Competition History Fields

Decision:

`members` carries `first_competition_year` (nullable, member-editable) with its display toggle, and `show_competitive_results` (default on). These toggles govern the member-profile surface only: published results remain on event and history pages per the data-governance policy for the historical record. Display rules and copy belong to `M_Edit_Profile` and `M_View_Profile`.

Rationale:

- Members deserve agency over the profile presentation of their competitive history without erasing the historical record: the toggle hides the profile section, never the underlying published results.
- The competition data is incomplete, so a record that starts later than the member's year proves nothing; an older published result in a record the member confirmed as theirs does.

Requirements:

- When a claim is applied, a blank `first_competition_year` is filled from the earliest year the claimed competition record shows. A year the member gave stands unless the record shows an older one: then the record's year replaces it, the member's year is set aside, and undoing the claim puts it back. A year from an old footbag.org account only fills a blank.

Trade-offs:

- The member can change the year after a claim, so it may disagree with the historical record; the profile displays the member's value.

Impact:

- Profile rendering branches on the toggles and on owner-view; the onboarding `personal_details` task collects `first_competition_year` and `show_competitive_results`.

## 2.12 Groups, and the Board's Record

<< V2 SCOPE >> Native groups and committees are version-two scope. This section is design intent
for that build and is not part of the v1 launch. Board standing itself, set by an administrator,
is v1.

Decision:

A group is a governance, working-group, or social entity with a roster, distinct from a club. The mechanism is general and data-driven: an administrator creates a group, and no group is named in code. The IFPA Board of Directors is identified by its `type` rather than by a slug and is the only group that may carry that type. How many groups IFPA needs is IFPA's ruling and not the platform's: the platform carries any number as data and builds nothing further for a second or a tenth. Which groups exist, and how board standing relates to the board's roster, are specified under Group Membership in the user stories.

Two rules follow, and they are what this decision is for.

**A group's record is complete by construction.** The platform accepts no inbound mail and a group's mailing list sends from a no-reply identity, so every message to a group is composed on the platform and kept there; messages are append-only, and a correction is a further message. How members compose, reply and read is specified under Group Membership in the user stories.

**Nothing is aged out.** Messages, threads, and ended roster rows with their offices and terms are retained indefinitely, so both the composition of the board at any past date and the argument behind any decision remain recoverable. The single exception is account erasure clearing a sender identity, which leaves the message itself standing.

Rationale:

The board's business is official rules debate, and IFPA's own governance is what the platform is recording. A board is a deliberative body: the decision is not the whole record, and asynchronous action between meetings is defensible only when the deliberation and the assent behind it are written down. Practice in this space, from board portals to the long argument between mailing lists and forums, points the same way: a record scattered across mailboxes is not a record, and the organisation that needs one keeps it where everyone entitled to it can read it.

Deriving nothing and copying nothing means the group page, the mailing list, and later the ballot all read the same roster rows.

A group deliberately has no inbound address, no message moderation, no file sharing, and no switch for whether its archive is kept: a record that can be turned off is not one.

Trade-offs:

- A member's reply by mail reaches nobody. That is the cost of a complete record, and every group message says so in plain words (`M_Email_Group`).

- The general mechanism is built for one group at first. It is a table, a roster and a page rather than a product, and the alternative, hard-coding the board, would have cost more the moment IFPA kept a second body.

- Retaining everything means a group's discussion accumulates without bound. At IFPA's scale that is measured in megabytes over decades, and the alternative loses exactly the material the record exists for.

Impact:

- `groups` and `group_member_affiliations` per the data model, including the partial unique index admitting only one board group and the one-current-row-per-member-per-group index.

- A change to board standing commits its flag, tier grant, roster row, and audit entry in one service transaction. The coupling is not a trigger, so all of them commit or none do.

- `email_archives` gains a nullable self-reference carrying thread structure. Group mail rides the existing outbox, sender worker, suppression and deliverability path unchanged.

- The group audience resolver replaces its not-yet-built invariant error with the roster read, filtered to verified and deliverable mailboxes like every other audience.

- Voting is a later build than groups, so the ballot that reads the voting marker is not built when the board roster ships. The marker is recorded on the roster from the moment it ships, before any ballot reads it: who holds a vote on the board is part of the board's record whether or not the platform is yet the place a vote is cast.

## 2.13 Administrator Correction of Member-generated Data

Decision:

An administrator can correct any member-generated record that the person who wrote it cannot put right themselves. The purpose-built surface is the first remedy wherever one exists: a member edits their own profile, a co-leader edits their own club, an organizer edits their own event. Once production is live an administrator can put right any wrong fact in the application, except in the four classes below.

An administrator path matters most where one of six things is true:

- The member cannot act. They have died, they cannot reach their own account, or the role that would act is vacant. A club with no co-leader is the worked example: the leaderless state is tolerated by design, the club still lists publicly with its details, and there is nobody left to correct them.
- The member is not permitted to act. The field is locked because its consequences reach past the person holding it. A display name and a profile URL are permanent after registration, a membership tier is a grant rather than a preference, Active Player standing is conferred by other people's vouches and attendance, and honours, director standing and the administrator role itself are never self-served.
- The thing is shared and belongs to nobody. A club's hashtag is nobody's to fix, so no member can fix it for themselves.
- The content is public and harmful and the act is removal rather than rewriting. This is moderation, and it reaches an author who is present and unwilling as readily as one who is gone. Deleting a registration that breaks the registration rules is its account-level form.
- A dispute between members needs a neutral decision. A report sets a reporter against an uploader, and an identity claim sets two members against one record.
- The platform itself left the row wrong. That is repair rather than correction, and it touches no member-generated data.

Every administrative write onto somebody else's record carries an audit row recording each changed field's value before and after, the administrator's identity, and the timestamp. A reason is optional, at the administrator's discretion, and mandatory in three cases only. The first is an act that takes something from a person or refuses them something, where the notice to them carries the reason so they can put it right or contest it. The second is a serious act whose reason is the only record of why it was done: replacing a login email, taking a claimed record off an account, taking away a lifetime honor or the administrator role, correcting a competition result, or changing a system parameter, dues included. The third is a board discipline decision, because the bylaws require the member to be given the reasons. Marking a member deceased collects no reason at all, because a note about a named person's death would be stored where no erasure path can reach it and read back nowhere.

Two limits on administrative action are specified in the administrative stories, each of which names the decisions and fields it covers: no administrator decides a case they are the subject of, and a member's own words are removed or redacted, never rewritten under their name. A small administrative team makes the first more necessary rather than less, because the alternative is a privileged role with no check on it at all.

A historical result is corrected only on published evidence, which the correction names; a person's word is not evidence.

Four classes sit outside this decision for structural reasons rather than as limits on administrative authority:

- Append-only ledgers, whose immutability is enforced by trigger pairs at the database: the audit log, the erasure log, the payment and subscription status transitions, and the Active Player vouch. A ledger records what happened, so the remedy for a wrong entry is a later entry, and where the entry had an effect, that effect is corrected on the record it landed on.
- Payment records, corrected through reconciliation, because the payment provider rather than this platform holds the truth of what money moved.
- Imported historical data before go-live, corrected at its source and rebuilt, because a correction made in the application is destroyed by the next load; after go-live the production database is its source of truth and it falls under this decision.
- Vote and ballot records, which carry their own integrity model.

Rationale:

- The administrative team is small and has no database access as an operating assumption. Every data problem must have a remedy inside the application, or it has no remedy at all.
- A correction made on someone else's behalf is reviewable and reversible only from a trail that says what the value actually was. That is why administrative corrections record values, not just field names.
- The stories' authorship limit is what keeps the trail honest. A record that has been corrected says so; a sentence rewritten under its author's name does not.

Trade-offs:

- Recording a member's former value in an immutable ledger means it outlives an erasure that clears it everywhere else. That is the accepted cost of accountability for administrative action, and it is why a member's own edits of their own record keep no values.

Impact:

- A feature that gives a member, leader, or organizer a new field is complete when that person can maintain it themselves. Where one of the six tests applies, the feature carries its administrator surface rather than deferring it.
- Correction surfaces live in the ordinary trees under the established admin naming, behind the admin gate, per the internal-only subtree decision.

# 3. Security, Authentication, and Sessions

## 3.1 Password Hashing

Decision:

Member passwords are hashed using a modern slow algorithm (argon2id) with a per-user salt and safe cost factor. No server-side pepper is used.

Rationale:

- Slow hash with per-user salt is a well-understood protection against offline attacks.

- At this project's community scale, the incremental benefit of a pepper does not justify the extra operational complexity and risk (e.g., losing the pepper would invalidate all passwords).

- Passwords are also protected by IAM restrictions and HTTPS.

Requirements:

- Submitted passwords are length-capped at 128 characters before hashing so a multi-megabyte password body cannot drive argon2id into a denial-of-service path.
- argon2id parameters (memory, iterations, parallelism) are pinned in code constants and recorded in the stored hash via a version tag, so older hashes can be re-derived to current cost on next login without ambiguity.
- The hash-algorithm version (`password_hash_version`) is distinct from the session-invalidation counter (`password_version`, §3.2): the former changes only when the hashing parameters or algorithm change, the latter increments on every password reset or change. They are never conflated.

Trade-offs:

- Password protection rests on argon2id's parameters, with no second secret to custody or rotate.

Impact:

- Member data includes only salted hashes and metadata (e.g., hashVersion).

- Migration to stronger parameters or a different algorithm would be managed via versioning and rehash-on-login logic, not via introducing a pepper.

## 3.2 JWT sessions

Decision:

An authenticated session is represented by a JSON Web Token (JWT) issued at login and at completion of the email-verify and password-change flows; completing a password reset issues none, and the person logs in with the new password. The token travels in the `__Host-footbag_session` cookie. Cookie attributes set at issue: `HttpOnly`, `SameSite=Lax`, `Secure`, `Path=/`, host-only scope (no `Domain` attribute, so the cookie returns only to the host that issued it; the archive's own signed cookies carry the parent-domain scope co-residency needs, per Legacy Archive (old footbag.org)), `Max-Age` equal to the configured session lifetime (86400 seconds by default, expressed in seconds at the wire; the Express helper passes milliseconds). The name and every one of those attributes are unconditional, on every transport and in every environment, and no other cookie name is ever read. The `__Host-` name prefix is enforced by the browser rather than by the server: a cookie so named is discarded unless it carries `Secure`, carries no `Domain` attribute, and has `Path=/`. That is the defense host-only scope cannot supply on its own, for two reasons: cookie scope is evaluated against a request's destination host rather than against whoever set the cookie, and the `Cookie` request header carries only names and values, so the application cannot distinguish a cookie it set from one another host planted. Without the prefix, any other `footbag.org` name, including one still served by another operator, could set a parent-domain cookie of the same name that shadows the real session and silently substitutes its own identity for the member's. Deriving either the name or `Secure` from the request, the environment, or `NODE_ENV` would be fail-open, since losing that signal would silently restore the shadowing surface; browsers exempt `localhost` from the HTTPS requirement for `Secure` cookies, so the unconditional form holds in development as well. No per-session server-side state is maintained; the JWT's RS256 signature, produced by a non-exportable AWS KMS key in production (or a local PEM keypair in dev and test) per JWT Signing with AWS KMS Asymmetric Keys, authenticates the credential on every request.

The system does not support targeted revocation of one JWT while leaving other JWTs for the same member valid. The available revocation operations are:

1. Per-device cookie deletion at logout.
2. Global invalidation of every JWT issued before a password change, via increment of `members.password_version`. The authorization middleware compares `member.password_version` against the JWT's `passwordVersion` claim on every authenticated request; a mismatch rejects the token immediately. The password-change response also re-issues a fresh JWT to the originating browser so the member is not logged out on the device that performed the change. The replacement token is signed before the increment commits, and the increment, its audit row, and the confirmation-email outbox row commit as one transaction, so a signing failure or a refused enqueue ends the request with nothing changed rather than committing an invalidation whose replacement session can no longer be issued. A notification the template registry suppresses, or an account with no deliverable address, commits without mail rather than failing the change, but records the missing notification as an operational failure in the same transaction, so a password that changed with nobody told is never silent.
3. KMS key rotation, which makes every JWT signed with the prior key fail verification once the host loads the new key.

Three cookie surfaces:

| Cookie | Issuer (code path) | Integrity | Lifetime | Payload |
|---|---|---|---|---|
| `__Host-footbag_session` | `issueSessionCookie` in `src/lib/sessionCookie.ts` | RS256 signature; private key in AWS KMS (production) or a local PEM (dev and test), per JWT Signing with AWS KMS Asymmetric Keys | 24 hours by default, administrator-configurable via `jwt_expiry_hours` | JWT claims: `sub` (member id), `passwordVersion`, `role` hint, `member` (minted for a member; decides only re-issue, never access), standard `iat`/`exp` (JWT Token Lifecycle and Configuration) |
| `footbag_flash` | `writeFlash` in `src/lib/flashCookie.ts` | HMAC produced by `cookie-parser` using `SESSION_SECRET` as the signing key | 60 seconds | Opaque string in the form `<kind>` or `<kind>:<payload>` (§5.2) |
| CloudFront signed cookie for `archive.footbag.org` | Main app at session issue and at session re-issue, for a member only (per Legacy Archive (old footbag.org)) | RSA signature verified by CloudFront against a trusted-signer key group | Equal to the session JWT lifetime, so a single re-issue cycle covers both | CloudFront access policy (resource, expiry) |

The three cookies use three different integrity mechanisms because each protects a different surface: 24 hours of authenticated capability on the main domain (so the signing key is non-exportable HSM-backed RS256), a 60-second one-shot display notice on a single host (low stakes, so a per-host HMAC is sufficient), and edge access control for the archive subdomain (verified inside CloudFront with no origin round-trip, which rules out HMAC and requires public-key verification). The environment variable `SESSION_SECRET`, despite its name, does not sign the session JWT. It is the `cookie-parser` signing key for display-state cookies (any cookie set with the `signed: true` option, such as the flash cookie), and the root from which three purpose-labelled keys are derived: the unsubscribe-token key, the claim-address hash key, and the account-exists notice key.

Rationale:

- No per-session server-side state. A separate session store (Redis, Memcached, or a per-session row in SQLite) would add a stateful component alongside the `members` table, each with its own HA, failover, and backup story. JWT-as-session removes the additional store entirely; the per-request DB read for `passwordVersion` and current-state authorization values is the only stateful work, and it touches the `members` row that is needed anyway.
- One DB read per authenticated request, not two. The JWT's `sub` claim is the member id, so the middleware loads the member row directly. A token-keyed session store would require a second lookup keyed by a random session id.
- Immediate global revocation without a distributed token blacklist. `passwordVersion` is a single integer in the member row; the comparison runs on the same DB read already performed for authorization.
- Role and tier claims, if present, are routing hints only. Authorization queries the current values from the DB row on every authenticated request, so a stale `role: admin` claim in a token issued before a demotion cannot grant admin capability after the demotion lands.

Requirements:

- `Secure` is always set on the session cookie, and is never conditioned on `req.secure`, the `X-Forwarded-Proto` header, `NODE_ENV`, or anything else. The cookie's `__Host-` name requires it, so a conditional flag would mean a conditional session: on any request where the condition failed, the browser would refuse the cookie outright. Browsers exempt `localhost` from the HTTPS requirement for `Secure` cookies, which is what lets the same unconditional attribute set serve local development. The archive's three CloudFront signed cookies do derive `Secure` from the request, since they are presented to a different host whose transport this request does not determine.
- Integrity for the session JWT comes from the JWT signature (JWT Signing with AWS KMS Asymmetric Keys). The cookie is not additionally HMAC-signed via `cookie-parser`. `SESSION_SECRET` signs display-state cookies and roots the purpose-labelled keys named above; the session JWT does not consume it.

Trade-offs:

- A single JWT cannot be revoked in isolation while other JWTs for the same member remain valid. Revocation is coarse: per-device cookie deletion (logout), global via `passwordVersion` increment, or KMS key rotation.
- The JWT payload ships on every authenticated request, so the payload must stay minimal. A new claim is added only when the value is hot-path (e.g., `passwordVersion`) and cannot be cheaply re-read from the DB.

Impact:

Per-request validation flow (`src/middleware/auth.ts:authMiddleware`):

1. Initialise `req.isAuthenticated = false` and `req.user = null`.
2. Read the `__Host-footbag_session` cookie, and no other name (§3.2). Absent: return without setting `req.user`; the request proceeds as unauthenticated.
3. Verify the JWT signature against the cached public key from KMS (production) or the local PEM (dev and test). Verification failure: return without setting `req.user`.
4. Load the member row by `claims.sub`. Row missing: return without setting `req.user`.
5. Compare `member.password_version` with `claims.passwordVersion`. Mismatch: return without setting `req.user`.
6. Attach `req.user = { userId, slug, role (derived from member.is_admin), displayName }` and set `req.isAuthenticated = true`.

`req.user` carries identity only. Downstream code that needs current-state authorization values (tier, Active Player status, soft-delete flags) queries the DB on the same request; those values are not duplicated into `req.user`. Active Player status, tier, role, and any future per-member flag take effect on the next request after the underlying DB row changes; no JWT rollover is required.

Alternatives considered:

Server-side session store (Redis, Memcached, or a per-session DB table). Rejected: introduces a second stateful component alongside SQLite, each with its own HA, failover, and backup posture. The single-instance Lightsail topology has no second stateful component and gains an operational class of failures (replication lag, cache eviction, store-vs-DB consistency drift) by introducing one. Immediate global revocation is already covered by the `passwordVersion` mechanism, which does not require a session store.

Opaque session token with a DB lookup keyed by the token. Rejected: doubles the per-request DB read load (token-row lookup, then member-row lookup) with no security improvement over JWT-as-session. The JWT carries `sub` directly, so the token-keyed first lookup is unnecessary.

Long-lived "remember me" cookie alongside the short session JWT. Rejected: a second credential with its own integrity mechanism, its own re-issue path, and its own revocation story doubles the credential surface. Near-expiry JWT re-issue (JWT Token Lifecycle and Configuration) provides the same "stay logged in during active use" behaviour with one credential.

In-memory revocation list (token blacklist). Rejected: requires either a per-instance list that must be pruned on a schedule (memory leak otherwise) or a distributed store (the same central session store this section is designed to avoid). `passwordVersion` provides global revocation as a DB read already on the per-request path.

Custom session token format (non-JWT, e.g. branca, signed JSON). Rejected: would require an in-house verification implementation and an in-house rotation mechanism. JWT plus KMS gives signed-credential semantics with a public-key verification path that does not call KMS per request, and a `kid` header naming the signing key, so a token outliving its key is refused.

## 3.3 CSRF Protection via SameSite Cookies and Origin Pinning

Decision:

Cross-site request forgery is defended by three layers operating together: `SameSite=Lax` on every cookie the application issues, strict HTTP verb discipline (no state change over GET), and `Origin`-header pinning on every state-changing request enforced by `requireOriginPin` middleware in `src/middleware/requireOriginPin.ts`, mounted before `authMiddleware` so a cross-site POST is rejected at the perimeter before any session work runs. Synchronizer tokens are not used.

Cookie integrity for display-state cookies (the flash cookie defined in §5.2; any future preferences cookie) is provided by `cookie-parser`'s HMAC signed-cookie mechanism, keyed by the environment variable `SESSION_SECRET`. Cookie integrity is a distinct concern from CSRF: CSRF prevents an attacker from causing the victim's browser to submit the victim's cookies cross-site; HMAC integrity prevents the victim (or anyone with access to the cookie jar) from rewriting cookie contents the server will later read back.

Rationale (CSRF, three layers):

- `SameSite=Lax` blocks cross-site state-changing requests at the browser. A form, fetch, or XHR initiated from another origin does not carry the session cookie, so the request lands at the server unauthenticated. Browser support spans Chrome 80+, Firefox 69+, Safari 13+; every browser within the platform's supported baseline.
- HTTP verb discipline (GET handlers are side-effect-free; mutations use POST, PUT, PATCH, or DELETE) closes the cross-site image, link, and redirect vectors. A cross-site `<img src=footbag.org/dangerous>` cannot trigger a state change because GET handlers do not change state.
- `Origin`-header pinning closes the same-site subdomain surface that `SameSite=Lax` does not cover. Cookie scope is evaluated against a request's destination host, not the page that initiated it, so the session cookie reaches the platform on a request made from any `footbag.org` subdomain whether or not it carries a `Domain` attribute; and sibling subdomains are same-site, since a site is the registrable domain, so `SameSite=Lax` does not isolate same-site subdomain POSTs. The middleware rejects with 403 any state-changing request whose `Origin` header does not match the canonical `PUBLIC_BASE_URL` origin exactly. The `Origin` header is a forbidden-header-name in the CORS specification: no client-side script can override it via `fetch()` or `XMLHttpRequest`. Browsers send `Origin` on every cross-origin state-changing request and on same-origin state-changing requests as well.

Rationale (cookie integrity):

- A display-state cookie is read back by the server on the next request and its content drives a server-rendered branch (which banner to show, which kind of flash to surface, what payload to display), so it carries HMAC integrity and the server acts only on display-state values it set itself.
- HMAC via `cookie-parser` is sufficient at this scale: per-host secret (`SESSION_SECRET`), single-domain cookie scope, and a 60-second lifetime. KMS-signed JWT integrity (JWT Signing with AWS KMS Asymmetric Keys) is reserved for the session credential, which grants 24 hours of authenticated capability and justifies the KMS round-trip on every session-issue path. KMS round-trips on every banner emit would multiply per-request latency for no comparable gain.
- The flash cookie's `HttpOnly` attribute plus `SameSite=Lax` scope plus HMAC integrity together make it (a) unreadable to script on any origin, (b) unsendable from any cross-site context, and (c) unwriteable to any value the server did not produce. The receiving GET handler can therefore trust the kind and payload without re-validating who the user is.

Requirements:

- Every cookie the application issues carries `SameSite=Lax`. There is no `SameSite=Strict` or `SameSite=None` cookie in the application's surface.
- GET handlers change no stored state, as Every GET Is Read-only specifies. Mutations use POST or another non-safe method; a state change over GET is a defect.
- Every state-changing browser request (POST, PUT, PATCH, DELETE) must carry an `Origin` header matching the canonical `PUBLIC_BASE_URL` origin exactly. A mismatched `Origin` is rejected with 403 by `requireOriginPin`. A missing `Origin` falls back to `Referer` validation against the same origin; a request missing both is rejected with 403. The fallback exists for legitimate user-agent configurations that strip `Origin` but not `Referer`.
- JSON-only routes (webhooks; explicitly-designated JSON-only progressive-enhancement endpoints) additionally enforce `Content-Type: application/json`. This blocks a cross-site HTML form that smuggles JSON via `enctype="text/plain"`, which would otherwise bypass the same-origin check that browsers apply to non-simple Content-Types.
- Server-to-server endpoints that legitimately omit `Origin` are explicitly exempt from the Origin check, and each documents its own authentication scheme. Every exemption is an exact route except the `/ipc` namespace, which is exempt whole because it is machine-only and every route in it requires the shared secret. The exact routes are the Stripe webhook, which authenticates by its signature check, and one-click unsubscribe, which authenticates by its signed token.
- Display-state cookies are emitted only through helpers in `src/lib/*Cookie.ts` with `signed: true`. Helpers set the cookie attributes (`httpOnly`, `sameSite`, `secure`, `path`, `maxAge`); controllers and middleware do not hand-roll cookie options. Services do not write or read cookies; flash is an HTTP-layer concern.

Trade-offs:

- Verb discipline must be maintained at the source level: a GET handler that mutates state bypasses the entire defense. Integration tests (`tests/integration/csrf.test.ts`, `tests/integration/csrf.origin-pin.test.ts`) cover the surface, and `tests/integration/csrf.sweep.test.ts` sweeps every deployed mutation route so a route added later cannot escape the perimeter unasserted; a regression that adds a mutating GET would surface there.
- A small fraction of legitimate user-agents strip both `Origin` and `Referer` (privacy plugins, `file://` pages, certain redirect chains) and cannot submit state-changing forms. Accepted given the protected surface (community site, not a public API).
- The defense does not protect against same-origin XSS on `footbag.org` itself. The Content Security Policy (§3.12), input sanitization (§3.14), and text-sanitization pipeline (§3.15) are the layers responsible for that surface.

Alternatives considered:

Synchronizer tokens (per-form hidden token tied to the session). Rejected: requires every state-changing form to embed a token via the view-model and every state-changing POST handler to validate it. The plumbing crosses the controller-service-template boundary that §1.10 keeps narrow, and adds a per-request DB or session-store lookup to validate the token. `SameSite=Lax` plus Origin pinning covers the same attack class without per-form ceremony and without the additional lookup.

Double-submit cookie pattern. Rejected: the pattern depends on the property that an attacker cannot set a cookie on the target origin. `SameSite=Lax` already guarantees that property at the browser level for every supported user-agent. Adding a second cookie and a server-side comparison adds plumbing for a guarantee already in place at the layer below.

Custom request-header check (e.g. `X-CSRF-Token` set by JavaScript). Rejected: requires JavaScript on every state-changing form, which conflicts with the JS-optional public surface (§4.2). The "no cross-site script can forge this header" property comes from Origin-header pinning without the JS dependency. The wizard, the contact form, and every other form continue to work with JavaScript disabled.

`SameSite=Lax` alone, with no Origin pinning. Rejected: `SameSite=Lax` does not isolate same-site subdomain POSTs, because sibling subdomains share the registrable domain and are therefore same-site; the session cookie's host-only scope does not change this, since a cookie is sent on the strength of a request's destination rather than its initiating page. Origin pinning closes that subdomain CSRF surface.

KMS signing for display-state cookies. Rejected for the flash cookie: every banner-emitting POST handler would pay a KMS round-trip to sign a 60-second-TTL cookie. The flash cookie carries one banner on one browser for 60 seconds, so HMAC via a per-host secret is sufficient. KMS remains required for the session JWT, which carries 24 hours of authenticated capability.

Unsigned display-state cookies. Rejected: the receiving GET handler branches its rendered output on the kind and payload values read from the cookie. A user able to rewrite the cookie (via DevTools, a malicious browser extension, or any client-side tampering path) could inject a banner of their choice, a kind value the server did not produce, or a payload that takes an unintended branch in the handler. HMAC integrity rejects any cookie value the server did not produce, including any tampered re-encoded version of a previously valid cookie.

## 3.4 JWT Token Lifecycle and Configuration

Decision:

The session JWT (§3.2) has a 24-hour lifetime by default (`exp = iat + 86400` seconds), administrator-configurable through the `jwt_expiry_hours` parameter and read at every issue, so a change reaches the next sign-in without a redeploy. The rationale below is for that default. The signing key is an AWS KMS asymmetric RSA-2048 key in production and a local PEM keypair in dev and test (JWT Signing with AWS KMS Asymmetric Keys). The JOSE header carries `alg: RS256` and `kid`, which carries the configured key alias; a token signed by a replaced key fails signature verification against the current public key and is refused. The payload carries `sub` (member id), `passwordVersion`, `role`, `member` (whether the token was minted for a member; it decides only when to re-issue, never access), and the standard `iat` and `exp` claims. The platform does not issue refresh tokens; instead, the authorization middleware re-issues the session JWT in place when the existing token is within 6 hours of expiry, or when a member presents a token not minted for a member (one minted mid-onboarding), replacing the cookie with a freshly-signed token carrying the configured lifetime on the same response that performed the check. The re-issue window is fixed, so a configured lifetime at or below six hours re-issues on every authenticated request rather than once per session. A token allowed to expire without an intervening authenticated request is not renewed; the next request lands unauthenticated and the user must authenticate again. The session cookie's transport attributes are defined in §3.2 and not restated here.

Rationale (24-hour TTL):

- A 24-hour token ages out within a day without operator action, and is long enough that a member visiting on consecutive days does not see a login prompt on every visit. The community-site visit pattern (occasional, low session density) does not justify the operational cost of multi-day sessions.
- The TTL must be short enough that the per-request `passwordVersion` lookup remains the primary revocation mechanism. Longer TTLs would let stale tokens accumulate and shift more revocation pressure onto `passwordVersion` resets and KMS key rotation.

Rationale (6-hour refresh trigger):

- Re-issuing on every authenticated request would multiply the KMS `Sign` load by the full authenticated-request volume. Re-issuing only inside the last 6-hour window of the 24-hour TTL caps that load at roughly one re-issue per active session.
- A 6-hour window is large enough that a member returning after a few hours stays logged in, and small enough that a member who stays inactive overnight sees a clean re-authentication on their next visit.
- The trigger is computed from the JWT's `exp` claim against current server time, not from any shared cache or per-instance state.

Rationale (no separate refresh credential):

- A refresh token is itself a credential. Adding one introduces a second integrity mechanism, a second cookie or storage location, a second rotation cadence, and a second revocation path. Each addition is an additional surface for bugs and a longer-lived credential whose theft extends every other compromise. The in-place re-issue achieves the same "active session stays active" outcome with one credential.

Trade-offs:

- A member who returns 24 hours and 1 minute after their last authenticated request is re-prompted. Acceptable for a community site; would not be acceptable for an application with long-running editorial workflows where forced logout discards in-progress work. The platform has no such workflow.
- KMS `Sign` cost scales with re-issue frequency. The 6-hour trigger keeps the cost bounded; tightening the window (e.g., refresh on every request) would defeat the cost-bounding rationale.

Impact:

JWT payload, emitted at sign time:

- `sub`: the member id, matching `members.id`.
- `passwordVersion`: the snapshot of `members.password_version` at sign time. Compared against the live DB value on every authenticated request; mismatch rejects the token (§3.2).
- `role`: `"admin"` if `members.is_admin` is set, otherwise `"member"`. Carried for audit-log readability and template hints. Authorization is read from the DB row on every request, not from this claim.
- `iat`, `exp`: standard JWT timestamps in seconds. `exp = iat + jwt_expiry_hours × 3600` (86400 at the 24-hour default).

JWT header, emitted at sign time:

- `alg`: `RS256` (RSASSA-PKCS1-v1_5 over SHA-256).
- `kid`: the KMS key alias in production; a fixed local identifier in dev and test. Names the signing key, so a token whose `kid` is not the current key's is refused at verify time.

Session refresh:

- Trigger: an authenticated request whose JWT satisfies `exp - now < 6 hours`, or a member's request presenting a token not minted for a member, is treated as a refresh candidate.
- Action: the middleware signs a new JWT carrying the current values of `passwordVersion` and `role` read from the same DB row that satisfied the per-request authorization check; sets the cookie via `issueSessionCookie` with a fresh `Max-Age` of the configured lifetime; and proceeds with the request.
- Non-action: any other authenticated request is not refreshed; the existing cookie is left in place.
- Failure mode: an expired token fails the per-request signature/passwordVersion verification (§3.2) before the refresh check runs. There is no "expired-but-refreshable" state; an expired token always lands unauthenticated.

Key rotation:

- The signing key carries a `kid` in every JWT header. The verifier caches the one current public key in process, fetched from KMS `GetPublicKey` at startup and refreshed every 24 hours.
- A rotation replaces the signing key outright: the new key signs from the moment the host loads it, and a token signed by the prior key fails signature verification against the new public key, so every active session ends and members sign in again. The prior key is scheduled for deletion, with a thirty-day window in which the deletion can be cancelled.
- The verifier never calls KMS `Sign` and never calls `Decrypt`. Only `GetPublicKey` on cache miss. Steady-state verification is in-process RS256 against the cached public key.

Password-change atomicity:

- A password change updates `members.password_hash` and increments `members.password_version` in a single SQLite transaction. The same transaction also writes the password-change audit row.
- After commit, the response re-issues the session JWT (carrying the new `passwordVersion`) to the originating browser. Every other JWT outstanding for that member now carries a stale `passwordVersion` claim and is rejected on its next authenticated request (§3.2).

Alternatives considered:

Longer TTL (7-day or 30-day session). Rejected: no UX gain for the platform's visit pattern. A member visiting weekly already crosses a 7-day boundary; a 30-day TTL adds nothing for that member.

Separate refresh tokens with a dedicated refresh endpoint. Rejected: a refresh credential is itself a credential, with its own format, cookie, rotation cadence, and revocation path. Each is an additional surface for bugs. A long-lived refresh credential is a longer-blast-radius theft target. In-place re-issue covers the same UX with one credential.

Refresh on every authenticated request. Rejected: multiplies the KMS `Sign` cost by every authenticated page view. The 6-hour trigger bounds the cost at roughly one re-issue per active session and preserves the UX without the per-request KMS load.

Authorization decisions read from JWT claims (no per-request DB read). Rejected: a JWT issued before a tier change, role change, or soft-delete would carry stale authorization values for up to 24 hours. Reading from the DB row on every authenticated request makes role changes, tier changes, and soft-deletes take effect on the next request without waiting for the JWT to roll over.

Stateless JWT with no `passwordVersion` claim. Rejected: a session could not be ended for one member before its 24-hour expiry except by KMS key rotation, which logs every member out. `passwordVersion` is a per-member invalidation lever that does not require a token blacklist or a global key rotation.

No `kid` in the JWT header (single static signing key). Rejected: `kid` carries the configured key alias, and the verifier refuses a token whose `kid` is not that alias before checking its signature, so a token stamped for another key is never checked against the current one; a token signed by a replaced key under the same alias fails signature verification against the current public key.

## 3.5 JWT Signing with AWS KMS Asymmetric Keys

Decision:

The session JWT (§3.2, JWT Token Lifecycle and Configuration) is signed with `RS256` (RSASSA-PKCS1-v1_5 over SHA-256) using an AWS KMS customer-managed asymmetric RSA-2048 key. Every session-issue and re-issue path calls KMS `Sign` to produce the signature: login, email-verify completion, password-change response, and the near-expiry refresh defined in JWT Token Lifecycle and Configuration. Verification uses the corresponding public key, fetched from KMS `GetPublicKey` and cached in process with a 24-hour refresh; a steady-state verification never calls KMS. The JOSE header carries `kid`, the configured key alias; a token signed by a replaced key fails signature verification against the current public key and is refused. The `JwtSigningAdapter` interface (`src/adapters/jwtSigningAdapter.ts`) lets production wire to KMS and dev and test wire to a local PEM keypair; both implementations produce identically-shaped tokens.

Rationale:

- Private key material never leaves the KMS HSM, so no reusable signing key exists to carry off the host, and signing ends when the runtime credentials are revoked or the KMS key is disabled. A symmetric secret shipped to the container (the HS256 alternative below) would be withdrawn only by key rotation, not by credential revocation.
- Verification is fast and runs entirely in process. The hot path (every authenticated request) does in-process RS256 verification against a cached public key; the KMS round-trip cost is paid only at startup and on key-rotation events. The verify-side cost profile is comparable to HMAC despite the asymmetric algorithm.
- The `kid` header carries the configured key alias. Verification accepts one key at a time: a token whose `kid` is not the configured one is rejected, in both the KMS-backed adapter and its local counterpart, and a token signed by a replaced key fails signature verification against the current public key. Rotation is therefore a flag day by design — every active session ends the moment the host loads the new key, and members sign in again. That is the ruled trade rather than an omission. Rotation here is a deliberate operator action, taken for cause, the signing key is asymmetric and so unsupported by KMS automatic rotation in any case, and in the case that matters most, a suspected key compromise, ending every session at once is the wanted behaviour rather than one to work around. Holding several public keys through an overlap window would remove the logout at the cost of a two-phase rotation and a verification path that must decide which of several keys to trust; that was considered and declined.

Requirements:

- The KMS key policy grants the runtime IAM role only the specific actions it needs: `kms:Sign`, `kms:GetPublicKey`, and `kms:DescribeKey`. Alongside that statement the key policy keeps an account-root statement matching the one AWS writes into every default key policy, declared explicitly in the Terraform, and keeping it is deliberate. Naming `arn:aws:iam::<account>:root` as a principal is not a grant to the root user; it is what delegates authorization for the key to account-level IAM. Remove it and every IAM policy naming the key becomes inert, leaving only the principals the key policy names explicitly. The runtime role's own IAM policy grants `kms:Sign` and `kms:GetPublicKey` on the signing key as a second path to the same permission, and the runtime role's grant to decrypt SSM SecureString parameters has no key-policy counterpart at all, so it resolves through the delegation alone. The least-privilege control on the signing key is therefore the narrow explicit runtime-role statement, not the absence of the root delegation.
- The signing key is rotated for cause, never on a clock: there is no cadence, no interval and nothing to fall behind on. Any reason is valid — a suspected exposure, an operator leaving, a key that has been somewhere it should not — and time passing is not one. Rotation timing is therefore not alarmed and could not usefully be: an alarm on a date would need a key-age metric no part of the system publishes, which would either sit permanently in insufficient-data or report a figure nothing maintains. The control is the documented rotation procedure and the reason that invokes it, not a monitor. What IS alarmed is failure rather than schedule: a key that stops working takes authentication down, and the KMS error alarm catches that.
- The adapter interface is invariant across implementations: `KmsJwtAdapter` (production) and `LocalJwtAdapter` (dev and test) produce JWTs with identical JOSE header shape and identical claim shape. An integration test asserts shape parity (`tests/integration/adapter-parity.test.ts`).
- Startup-time `GetPublicKey` failure fails the container fast (the process exits non-zero before serving requests). After startup, a `GetPublicKey` failure when the cached key is refreshed is logged at error level and the affected verification returns "unauthenticated"; the process does not crash on a single missing-key event.

Trade-offs:

- KMS key deletion is irreversible and would force a mass re-authentication. AWS gates key deletion behind a 7-to-30-day pending-deletion window, which is the period in which an accidental deletion can still be cancelled. An audit alarm on the trail fires as soon as a key is disabled or scheduled for deletion, inside that window, and `scripts/kms-key-status.sh --cancel-deletion` cancels the deletion and re-enables the key; a rotation date is not alarmed, since that needs a key-age metric no part of this system publishes. An accidentally-deleted key forces every active session to re-authenticate; this is a known cost of the non-exportable property.
- KMS `Sign` is billed per signing operation. The 6-hour refresh window (JWT Token Lifecycle and Configuration) bounds the cost at roughly one re-issue per active session. Very high session turnover would increase KMS spend, but the cost is predictable and easy to model from authenticated-request volume.

Impact:

Adapter contract (`src/adapters/jwtSigningAdapter.ts`):

- `signJwt(claims, ttlSeconds?)` returns a serialized JWT, building the header itself. Production: KMS `Sign` with `SigningAlgorithm: RSASSA_PKCS1_V1_5_SHA_256`. Dev and test: in-process RSA signature against the local PEM keypair.
- `verifyJwt(token)` returns the verified claims or `null`. Production: RS256 verification against the one cached current public key, refusing a token whose `kid` names another key. Dev and test: the same RS256 verification against the local public key.
- `kid`, a read-only property, is the active signing key's identifier; embedded in every emitted JWT header.

Sign-side call sites (controllers and middleware that issue or re-issue a session JWT):

- `authController.postLogin` (login).
- `authController.postVerify` (email-verify completion).
- `identityAccessService.changePassword` (re-issue with the new `passwordVersion`; the controller sets the cookie).
- `authMiddleware` (re-issue inside the 6-hour refresh window per JWT Token Lifecycle and Configuration).

Verify-side call sites:

- `authMiddleware` on every authenticated request, against the cached public key.

Startup behaviour:

- At startup the verifier calls `GetPublicKey` for the active `kid` and populates the in-process cache. The container refuses traffic until the cache is populated. Production: the call uses the runtime assumed-role credentials. Dev and test: the local PEM is read from disk at the path named by `JWT_LOCAL_KEYPAIR_PATH`.

Alternatives considered:

HS256 with a symmetric shared secret (e.g. `JWT_SECRET`). Rejected: a symmetric secret shipped to the container is withdrawn only by operator-driven rotation, not by credential revocation; KMS asymmetric keeps the signing key non-exportable.

Local-only RSA keypair on disk in production. Rejected: the private key would sit in the filesystem and its backups, and has no rotation primitive comparable to KMS key disable. The `LocalJwtAdapter` is used in dev and test only.

Per-request KMS `Verify` (no cached public key). Rejected: every authenticated page view would pay a KMS round-trip plus the network latency to the KMS regional endpoint. Caching the public key in process pays the KMS round-trip once per startup and once every 24 hours, not once per request.

Envelope encryption (encrypting the JWT payload, not just signing it). Rejected: the JWT payload carries non-sensitive claims (member id, role hint, `passwordVersion`, timestamps) and must be readable by the verifier in process. Encryption would require KMS `Decrypt` on every authenticated request, defeating the per-request-KMS-free property and adding nothing the signature does not already provide.

Ephemeral signing keys (a new keypair per process, public key registered with a discovery endpoint). Rejected: would require an in-house service-discovery mechanism for public keys keyed by `kid`, adding a new operational surface. KMS already serves as that discovery mechanism (`GetPublicKey` returns the public key for the given `kid`) without an additional service.

ECDSA (e.g. P-256 with ES256) instead of RSA-2048. Rejected: RSA-2048 with RS256 is the most widely-tooled JWT signing algorithm and is fully supported by AWS KMS. ECDSA would offer smaller signatures at comparable security but at the cost of a less widely-tested verifier path and a less standard JWT shape. No operational driver to prefer the smaller signature.

In-house JWT signing (not via the `JwtSigningAdapter`). Rejected: production-versus-dev parity (per Dedicated Adapters for External Services) requires a single interface with two implementations. Inlining the KMS calls into controllers would duplicate JWT shape logic and would prevent the local-PEM dev path that keeps dev and test running without AWS credentials.

## 3.6 Secrets Management via AWS Parameter Store

Decision:

Sensitive credentials (e.g., Stripe API keys, Stripe webhook secret, administrative bootstrap tokens) are stored in AWS SSM Parameter Store as SecureString parameters and retrieved via SecretsAdapter on first use, then cached for the life of the process. Cryptographic operations that must not allow key exfiltration use AWS KMS (JWT signing and ballot encryption). No secrets are stored in source code, Dockerfiles, committed environment files, or version control.

In production, the workload reads Parameter Store by using the runtime assumed role. The host-level source credential/config material used to assume that role is root-owned and is not the authoritative runtime principal.

Rationale:

- Lightsail has no EC2 instance profile. Parameter Store reads require activating an AWS runtime credential path (long-lived IAM-user keys in `/root/.aws/credentials`, root-owned and mode 0640 inside a 0750 directory owned by a dedicated credential group, used as a source profile to assume the runtime role, or SSM Hybrid Activation); on EC2 an instance profile handles this automatically. The group read is what lets the unprivileged web and worker containers, which are joined to that group, resolve the profile without the file being handed to the service account outright; the deploy mounts the directory into them read-only. The host env file `/srv/footbag/env` carries only the runtime profile name (`AWS_PROFILE`) and other non-secret config, never the access keys themselves. The Lightsail credential-path cost is accepted for secrets where rotation-without-redeploy or multi-consumer access justifies it.
- Encryption at rest under the environment's customer-managed KMS key (transparent to application).
- IAM access control with a least-privilege runtime assumed role.
- Parameter versioning enables rollback and controlled rotation.
- Simple API (GetParameter) with values cached in memory after retrieval.
- AWS-native service (no additional infrastructure to maintain).

The web runtime role holds read-only Parameter Store access on its own environment's prefix, plus delete on the first-admin bootstrap token alone, with no cross-environment scope. The ballot tally path runs under a distinct role with `kms:Decrypt` on the ballot key, which the web runtime role does not hold. Every SecureString is KMS-encrypted at rest under the environment's key, and Parameter Store reads on the secrets path are recorded in CloudTrail. Each operator-supplied secret has a rotation runbook in DEVOPS_GUIDE.md (private GitHub repo); resolved values are cached for the life of the process, so rotation includes a restart. Cryptographic operations that need non-exportable custody use KMS. Security risks and their mitigations are assessed in the maintainers' private operations documentation.
- Operator-CLI hygiene: `aws ssm put-parameter` calls use the `--value file://` pattern so the literal secret never lands in shell history, process listings, or terminal scrollback.

Implementation: Parameter paths are organized by environment (`/footbag/production/`, `/footbag/staging/`, `/footbag/development/`).

In development, the secret-source split mirrors production. Env-var secrets and host runtime config carry development defaults in the config loader, each refused on a deployed host, so a checkout runs with no environment file at all; a gitignored `.env` at the repo root remains an optional override, and a committed `.env.example` documents what can be overridden (the literal substring `changeme` is reserved for placeholder text and is rejected by production startup guards on `SESSION_SECRET`). Parameter-Store-class secrets (Stripe keys, Safe Browsing API key, admin bootstrap tokens) load through `SecretsAdapter`, which resolves to the in-memory stub in development and test: every consumer of those secrets runs its own stub locally and asks for nothing, so no credential file exists on a developer workstation. A developer who needs a real value points the adapter at Parameter Store. Per-host operational secrets like `SESSION_SECRET` live in `/srv/footbag/env` on the production host (root:root 0600).

Each secret is fetched via SecretsAdapter (SSM GetParameter in production, an in-memory stub in development and test) on first use and cached for the life of the process; the archive-cookie signing key and the captcha secret are loaded, alongside the session-JWT signer's first KMS call, before the server accepts requests, so a broken one refuses the start. SecretsAdapter is a Node module; only Node consumers (web, worker, image worker, tests) read through it. Non-Node consumers (nginx config rendering, CloudFront origin-request injection) read SSM-stored values via a deploy-time env-file mirror written by the deploy remote-half rather than at runtime via the adapter. `X_ORIGIN_VERIFY_SECRET` is the canonical example of the mirror path: CloudFront reads it via the Terraform `data.aws_ssm_parameter` lookup at apply time, nginx reads it from `/srv/footbag/env` via the docker entrypoint shim at container startup, and no Node code path consumes it.

Parameter Store contains:

- Stripe API keys (test/live by environment).
- Stripe webhook secret (HMAC verification).
- Email delivery configuration (if any), admin bootstrap tokens, and other exportable credentials and configuration that must not be committed to source control.

`SESSION_SECRET` is held in Parameter Store as a SecureString and mirrored into the host env file `/srv/footbag/env` (root:root 0600) on every deploy. Terraform owns the parameter's existence and its KMS reference, never its value: the resource carries a placeholder under `ignore_changes`, because a Terraform-generated random value is written into state in plaintext by construction, so Terraform owning the value would mean the state file held a live secret. `scripts/provision-ssm-secret.sh` is the only writer; it generates the value, checks the destination before writing, keeps the value off the command line and out of shell history, and shreds its own copy afterwards. Rotation is the script's `rotate` run, which asks for a typed APPLY, followed by any deploy; `store` only fills the placeholder and refuses a value that is set. It signs no one out; it voids in-flight flash messages and outstanding unsubscribe links, breaks claim-address hash matching across the rotation, gives a member gallery a different keyed name in the audit log from then on, so a delete of one repeated across it answers not found, lets one identical registration resubmitted across it send a second account-exists notice, and lets every barred address register again, because the barred-address hashes are keyed from this value and hold no address to re-key them from. A hand edit on the host is reverted by the next deploy. The value is generated fresh per environment and never reused across staging and production. The placeholder is refused by the deploy's own shape gate and by the application's boot check, so a deploy before the store step fails loudly rather than serving with an unset secret. The application and the deploy script both reject any value containing the literal placeholder substring `changeme` or shorter than 32 characters. Because recovery from a lost value is a fresh store rather than a restore, no copy is held in the credential vault. Rotation runbook: DEVOPS_GUIDE.md (private GitHub repo), "SESSION_SECRET rotation runbook".

KMS is used for:

- JWT signing (`kms:Sign`, `kms:GetPublicKey`) – no JWT signing secret is stored in Parameter Store.
- Ballot envelope encryption (`kms:GenerateDataKey`, `kms:Decrypt` in tally role only) – no ballot master key is stored in Parameter Store.
- SecureString encryption at rest (`kms:Decrypt` on the environment's secrets key, the web runtime's only grant on that key) – the same key encrypts the alarm and mail feedback notification topics in the primary region.

Requirements:

- Operator commands that pass secret values on the CLI (e.g. `aws ssm put-parameter --type SecureString`) use a shell-history-safe pattern: `--value file://path-to-tempfile` or `--cli-input-json file://...`, not a literal `--value <secret>` argument that lands in `~/.bash_history` and process listings.
- `INTERNAL_EVENT_SECRET` is required in every environment that accepts image-worker callbacks (or any other internal-origin webhook), not only when storage mode is S3. The shared-secret gate is a property of the callback channel, not of the storage backend.

Trade-offs:

- Manual rotation vs automatic (acceptable for a small number of secrets).
- AWS lock-in for secrets (acceptable given AWS infrastructure commitment).
- Runtime secret access now depends on explicit host bootstrap and runtime credential wiring on Lightsail.

Impact:

- SecretsAdapter abstracts Parameter Store in production and an in-memory stub in development.
- Cryptographic signing/encryption paths depend on KMS-backed adapters (`JwtSigningAdapter` for sessions today; `BallotEncryptionAdapter` for envelope encryption when ballots land), not Parameter Store.
- CloudTrail metric filters alarm on KMS errors and on denied Parameter Store access.
- Parameter Store secrets rotate through new parameter version + controlled container restart / redeploy.
- KMS keys rotate through an explicit key-rotation procedure (the new key signs at once and a token naming the old key is refused; deploy archive verifier update if applicable).


## 3.7 Ballot Encryption with AWS KMS

<< V2 SCOPE >> Ballot encryption ships with the voting subsystem in v2. This section is
design intent for that build and is not part of the v1 launch.

Decision:

Ballots are submitted as plaintext over HTTPS and then encrypted on the server before persistence. For each ballot, the server requests a fresh data key from AWS KMS (GenerateDataKey) under a dedicated KMS CMK. The plaintext data key is used immediately to encrypt the ballot payload using AES-256-GCM and is not persisted. The encrypted data key (CiphertextBlob) is stored alongside the ballot ciphertext.

Ballots at rest consist only of: ciphertext, nonce (IV), authentication tag, encrypted data key, KMS key ID, and minimal metadata (election ID, member ID reference, timestamps). No plaintext ballot contents are persisted.

Decryption is performed only during controlled tally operations, using a separate privileged role that has kms:Decrypt permission. The normal web application runtime assumed role does not have `kms:Decrypt` and therefore cannot decrypt stored ballots. Every ballot decryption is audit logged per the audit logging decisions.

Rationale:

- Envelope encryption removes the need to store an exportable symmetric ballot key in Parameter Store.

- KMS key material is non-exportable and protected by AWS-managed HSMs.

- IAM separation: the public web runtime can encrypt ballots but cannot decrypt them.

- AES-256-GCM provides confidentiality and integrity with a well-reviewed, standard construction.

Trade-offs:

- Requires KMS availability for ballot creation (GenerateDataKey) and for tally operations (Decrypt).

- Adds operational complexity: separate IAM roles and a controlled execution path for tallying.

- Per-ballot encrypted data keys slightly increase stored ballot size and code complexity.

Impact:

- Ballot schema adds encryptedDataKey and kmsKeyId fields.

- VotingService encrypts ballots using `BallotEncryptionAdapter.generateDataKey` (KMS-backed in production; locally-keyed in dev/test) + AES-256-GCM; no ballot key retrieved from Parameter Store.

- Tally operations run under a privileged admin/tally role with kms:Decrypt permission and are exposed only through explicit admin flows.

- AuditLogService records every decrypt operation (who/when/why) without logging plaintext.

- Ballot non-anonymity is by design: `ballots.voter_member_id` is stored in plaintext alongside the encrypted ballot, so the participation fact (who voted) is intentionally not anonymous, while the ballot content stays confidential under AES-256-GCM.

Receipt Token Handling: Each accepted ballot generates a cryptographic receipt token that allows the voter to later confirm their ballot was included in the tally. The receipt mechanism follows the hash-before-storage pattern.

- The server generates a cryptographically random UUID v4 receipt token using crypto.randomUUID().

- The raw token is emailed to the member's verified address immediately after the ballot is accepted.

- The server stores SHA-256(token) in ballots.receipt_token_hash alongside the encrypted ballot. The raw token is never written to the database.

- receipt_token_hash_version supports future algorithm migration without re-issuing tokens.

Verification (M_Verify_Vote_And_View_Results): the member submits their raw token via the verification page; the server computes SHA-256(submitted) and queries WHERE vote_id = ? AND receipt_token_hash = ?. A row match confirms participation without revealing vote content. No rate-limiting is required because the token has 122 bits of entropy and is not linked to any member-enumerable identifier.

The receipt token is distinct from ballot *content*. "No plaintext ballot contents are persisted" (above) refers to vote selections; receipt tokens are participation metadata, not selections, and are handled separately under this hashing scheme.

Export: because the raw token is never persisted, the GDPR data export cannot include it; the export's vote contents are specified in `M_Download_Data`.

## 3.8 Account Security Tokens

Decision:

Email verification tokens and password reset tokens are cryptographically random, single-use tokens, not JWTs. Tokens are generated with crypto.randomBytes(32) providing 256 bits of cryptographic randomness, encoded for URLs, and hashed before storage using SHA-256 so that the database never stores a usable raw token. This prevents account takeover if the database is compromised.

Semantics:

- Email verification token TTL: 24 hours.

- Password reset token TTL: one hour.

- Tokens are single-use: on successful consumption, the token record is marked consumed (timestamp) and cannot be reused. A POST consumes a token, with one exception: opening the email-verification link consumes its token (Every GET Is Read-only). A password-reset link opens the form, and the form's POST consumes the token; a link that is unknown, expired or already used opens a refusal with the way to request a new one instead of the form.

- Multiple outstanding tokens are allowed; rate limiting prevents spam. Consuming an email verification token invalidates only that token. Completing a password reset or a password change also invalidates every other unused password reset token of that member.

- Rate limiting: Password reset requests limited to five per email per hour, applied regardless of whether email exists in system to prevent enumeration attacks. Verify-email resend is rate-limited per email address.

- Rate limiting is in-process only; state is not persisted and resets on restart (acceptable for single-instance deployment).

Storage format: Store token_hash, member_id, token_type (email_verify, password_reset), created_at, expires_at, used_at (nullable). Index on token_hash (unique) and on expires_at for cleanup.

Validation: A presented token is hashed and compared to stored hashes; validation requires used_at IS NULL and now \< expires_at. If hashes match and token is not expired or consumed, verification succeeds. Otherwise, verification fails with a generic error message that does not reveal whether the token was invalid, expired, or already used. A consumed token whose use already did its job is the one exception: it shows the success page and starts no session (Every State-changing Action Is Safe to Submit Twice; for a password reset, only for a submit carrying the password the link set), which tells nothing to anyone who does not already hold the token.

Cleanup: A background cleanup job runs daily to delete expired or consumed token rows (tokens older than 7 days).

Requirements:

- URL-path redaction in request logs covers every token-bearing route (email-verify, password-reset, and any future token-in-path additions). The redactor is a single helper module, and any new token-in-path route registers its pattern with the helper so logs cannot leak a usable token via path emission.

Impact: Token generation/validation logic is centralized in `accountTokenService` to avoid copy/paste drift across flows (verification, reset, onboarding).

## 3.9 Security, Privacy, and Historical Record Governance

Decision:

Privacy is part of the platform's security model. Current member data, discoverability, contactability, exports, rosters, participant lists, and imported historical identities must be governed by explicit visibility rules.

The platform preserves and publicly exposes official footbag history, including public event results, year archives, permanent honors such as Hall of Fame and Big Add Posse, and other explicitly approved historical-record surfaces such as world records.

Public historical discoverability does not authorize a public current-member directory, public current-member search, public current-member profiles, or public contact discovery. The single exception is a Hall of Fame or Big Add Posse honoree, whose profile a signed-out visitor can open and sees only the honor record and bio there, never a contact detail; its exact fields are specified by `M_View_Profile`.

Imported historical people and result-linked identities may appear publicly only as historical-record surfaces. They do not thereby become activated members, profile owners, searchable current members, or publicly contactable accounts.

Any public or member-visible data surface must follow privacy-by-design and data-minimization rules. Contact fields, roster visibility, participant visibility, exports, and discoverability must be scoped to the minimum audience required for the product use case.

Visibility taxonomy; the platform uses five Sensitivities:

1. **Public official historical record**; official event results, year archives, HoF/BAP honors, world records, minimal historical-person pages needed to make public results intelligible.
2. **Authenticated current-member lookup**; logged-in-only search for current members; anti-enumeration; non-directory; minimal result fields.
3. **Role-scoped operational surfaces**; organizer participant management, club-leader rosters, workflow exports; scoped to role.
4. **Internal/admin only**; full member history, remediation/audit workflows, broad exports, identity resolution.
5. **Archived member-only legacy**; immutable old archive; authenticated only; no search; no public indexing.

Derived statistics and incomplete historical data:

Official result facts, honor rolls, and approved record tables are primary historical sources. Derived statistics are secondary editorial outputs and are never canonical merely because data fields exist in storage. When a derived statistic may be published, and with what caveat, is policy in `docs/DATA_GOVERNANCE.md` (Derived statistics, data completeness, and caveats).

Two distinct risks apply to incomplete historical statistics. **Statistical accuracy risk:** misleading or uncaveated aggregates make false claims about real people's competitive records. **Privacy pressure risk:** misleading aggregates create pressure to over-link person-level identities to fill data holes, driving the system toward overexposure of person-level data. Both risks share the same policy response (caveat clearly or suppress) but are separate failure modes.

No auth-bypass toggles: environment variables must not gate route-level authorization behavior. Auth is either fully stubbed (with the stub designed to mirror the real path) or real. Boolean env toggles that change what content is served are not allowed.

Legacy migration security rules:

- Legacy passwords are never imported, stored, or used.
- `legacy_email` is migration metadata, not a login credential. An old email address, the primary or either secondary on an old account, is a matching key only: the platform never mails it and never asks the member to prove they can still read it, because an old address may be long dead and the member's current login email, proven at registration, is the only address the platform proves. Accepted exposure: someone who knows a person's old address can see that account's name in the claim step and claim it; the administrator dispute path is the remedy, which is why every claim records exactly which evidence it rested on.
- Matching sends no notification emails and applies nothing on its own; every effect follows an explicit member claim.
- **Corroboration.** A self-serve claim of an old account, however it is reached, needs the member's own evidence on that account (an email address or an exact date of birth), because a name is the easiest thing to assert and an old account carries tier standing. Only a competition record with no account behind it is claimable on the name and the surname rule. Where the claim needs it is specified by `M_Claim_Legacy_Account`.
- Member-declared identity anchors (former surnames, declared old emails) are always private: visible only to the member themselves and to admin. They participate in claim matching but never appear on public surfaces, member search, or any cross-member listing.
- Production has no admin email-skip; admins requiring manual recovery use the member-initiated admin help request flow (`A_Review_Member_Link_Help_Requests`) with full audit trail and access controls. The dev/staging-only `FOOTBAG_DEV_INITIAL_ADMIN_EMAILS` allowlist is the peer mechanism for the bootstrap path described in §2.9: when a registrant's email matches, the unified handler writes `is_admin=1` plus the Tier 2 grant plus the audit rows atomically, so the admin↔Tier 2 invariant holds by construction. The var carries a boot-time fail-fast guard and refuses to start in production (it is permitted in development and staging); the runtime mechanism lives in `src/dev-bootstrap/runtime.ts`.
- Imported `legacy_members` rows cannot log in, are not searchable, and do not receive any member communications.
- **One matching component.** Every matching rule (the keys, the surname rule, corroboration, confidence, and what is offered) lives in one service component, and no other code decides a match, so the claim step's cards, the server-side re-check at confirmation and again inside the completion transaction, the administrator's candidate view and the audit writer cannot disagree. The rules themselves are specified by `M_Claim_Legacy_Account`. A matching email never stands in for the surname rule: a family's shared address sits on one member's old account, and claiming that account takes its competition record, honours and tier with it. Only an administrator's vetted evidence on an applied link stands in for the rule.
- **Claim evidence in the audit ledger.** Every claim, refused claim and non-claiming answer records the evidence it rested on, because the administrator dispute path is the remedy for a wrong claim and is judged on that record. The ledger is immutable and erasure cannot reach it, so it holds email addresses only as keyed hashes (an HMAC under a key derived from the session signing secret with a fixed purpose label, so no new secret is provisioned) and declared anchors by identifier, never a name or a date of birth; the administrator's surfaces read those live.
- **Cookie domain scope.** The session cookie is host-only: it returns only to the host that issued it and reaches no subdomain. Only the archive's three CloudFront signed cookies carry the parent-domain scope (`Domain=.footbag.org`), which CloudFront requires for a cookie minted on the platform host to be presented at `archive.footbag.org` (§6.4). The widened scope is deliberately confined to the signed cookies, whose policy binds them to the archive distribution. The session cookie's `__Host-` name prefix (§3.2) is what makes its host-only scope browser-enforced rather than merely intended, so no other `footbag.org` name can set a cookie of that name at all. The CSRF Origin-pin middleware (§3.3) is the cross-subdomain defense.
- **Historical-person claim races are resolved by partial UNIQUE index + service-layer error mapping.** Held claims to the same `historical_persons` row are decided in the transaction that completes onboarding: the first completion takes the record, and the partial UNIQUE index `ux_members_historical_person_id` catches any loser at insert. A later completion treats its claim as no longer available and leaves it unapplied, under a savepoint, so the rest of that member's answers still land. Raw SQL errors must not leak to the response.

Rationale:

The platform handles real people's competitive history, identity, and contact information. Privacy violations in this domain carry reputational and potentially legal consequences. Treating privacy as part of the security model ensures that visibility rules are enforced at architecture boundaries rather than applied inconsistently across features.

Public historical records are legitimate and required: the footbag community's history belongs to the community. But historical discoverability is categorically different from current-member discoverability. The platform must maintain that distinction explicitly in both code and docs.

For normative policy detail, implementation rules, and reference tables, see `docs/DATA_GOVERNANCE.md`.

Requirements:

- Historical-pipeline outputs that feed the database carry no member email addresses. Email addresses arrive only via member self-claim. The pipeline's intermediate artifacts and committed CSVs are scrubbed of email columns before they enter the working tree. If a pipeline output reaches the working tree containing email PII, the leak is purged from history (filter-repo, force-push, GitHub Support cache invalidation) before any public exposure.
- A working GDPR Article 17 erasure path exists pre-launch covering the primary database, any read replicas, backup snapshots (via re-application on restore of the erasures the restored snapshot records, from the Backup Strategy section), and any search or derived-stat indices. Erasure that fails on any of those surfaces is a launch-blocker.
- Before production is live, production member data never leaves AWS: it exists only in production and its encrypted backups, restore drills run inside AWS, and it never reaches a workstation; staging runs on the legacy footbag.org dataset, the public historical data and synthetic personas. No production data is shared with third parties. Once production is live, 1.18 governs where copies of production data, and of the Legacy Archive, may live.

## 3.10 Trust-proxy strategy

Decision:

Express's `trust proxy` setting is environment-variable driven via `TRUST_PROXY` in `/srv/footbag/env`. The committed per-environment host config declares the exact integer hop count of the proxy chain between the client and Express, and every deploy applies it, so `req.ip` resolves to the true client address, which per-IP rate limiting keys on. Under the clean DNS cutover the chain is CloudFront edge then nginx, so both production and staging run 2; there is no legacy front-door hop. When `TRUST_PROXY` is unset, production falls back to the named-range string `'loopback, linklocal, uniquelocal'`; the boolean `true` form is rejected.

Rationale:

- `X-Forwarded-For` is multi-entry: each hop appends its peer's address, so nginx appends CloudFront's public edge IP. A named-range walk (loopback, link-local, RFC1918) trusts nginx's docker-bridge entry and stops at that first public address, so `req.ip` resolves to the edge IP and every visitor behind one edge shares a rate-limit bucket. Only an exact hop count walks past the operated proxies and lands on the true client entry.
- The fallback degrades fail-closed: a missing or non-integer value yields coarse per-edge rate-limit buckets, never a spoofable trust walk and never a boot refusal. Boot-level enforcement would buy precision at the price of an operational trap on a hand-maintained host file.
- The boolean `true` form trusts every peer, which would honor a spoofed `X-Forwarded-For` from any direct caller if origin enforcement ever fails open.

Requirements:

- Hosts set the integer in `/srv/footbag/env`; `docker-compose.prod.yml` passes it through with the named-range string as the fallback default. The dev compose defaults to 1 (nginx only).
- `scripts/verify-host-env.sh` warns (advisory, non-fatal) when the value is missing or non-integer.
- The count changes only when the proxy chain changes. Under the clean DNS cutover the chain is CloudFront then nginx at go-live and at every later milestone, so the count stays 2; any future chain change carries a deploy-checklist line updating the integer.
- Trust-proxy tests exercise the compiled trust function with crafted multi-entry XFF chains, pinning: correct count resolves the real client; named ranges resolve the edge address (the coarse-bucket fallback); a count larger than the chain hands `req.ip` control to the viewer (why the count drops when a hop retires).

Trade-offs:

- The count must equal the real proxy chain, so that `req.ip` is the viewer's address. The advisory check and the deploy-checklist line exist because the integer tracks topology by hand.
- An unset value silently coarsens per-IP rate limiting to per-edge buckets rather than failing loudly; the advisory check is the detection surface.

Impact:

- Auth and rate-limit middleware key on `req.ip`, so trust-proxy correctness is part of the authentication and rate-limit design.
- Login rate limiting partitions on `req.ip`; under the named-range fallback all traffic behind one CloudFront edge shares a bucket, which is why hosts set the exact count.

## 3.11 Origin-verify shared-secret gate

Decision:

CloudFront injects an `X-Origin-Verify` header on every origin request. The value is a 64-character lowercase hex shared secret stored in SSM (`/footbag/{env}/secrets/origin_verify_secret`, `SecureString`, KMS-encrypted) and generated by the `random_id.origin_verify_secret` Terraform resource. nginx returns 444 (silent close) on any direct-to-origin request whose header is missing or wrong. The host's `/srv/footbag/env` mirror of the secret is rewritten by the deploy remote-half on every deploy from the canonical SSM value.

Rationale:

- The Lightsail static IP and origin DNS hostname are publicly resolvable; CloudFront is not the only network path to nginx, so the origin authenticates every request itself. This holds for both listeners: the gate and the upstream Host pin are per-listener directives, so the TLS listener carries them by including the same rendered body the plaintext one does rather than relying on inheritance, which does not happen.
- A shared secret in a private header is operationally simpler than mTLS or signed-request schemes for a single-CDN single-origin topology. CloudFront natively supports `custom_header` injection; nginx natively supports `if ($http_*)` matching.
- Terraform-managed value (`random_id.hex` referenced directly, no `lifecycle.ignore_changes`) closes the bootstrap-placeholder window where a hand-typed `"TODO-..."` placeholder would otherwise be publicly committed and live in CloudFront until the operator manually rotates.

Requirements:

- Secret format is exactly `^[0-9a-f]{64}$`. The nginx render shim (`docker/nginx/40-render-nginx-conf.sh`) shape-validates before substituting; mismatch fails container startup before the gate is rendered.
- Rotation is `scripts/rotate-origin-verify-secret.sh`, which replaces `random_id.origin_verify_secret` through a saved plan, deploys, and proves the site answers through CloudFront. Manual `aws ssm put-parameter --overwrite` is not the canonical path because Terraform reverts it on next apply.
- The deploy remote-half re-fetches SSM on every deploy and atomically rewrites the env-file line so a Terraform-driven rotation propagates without an operator step.

Trade-offs:

- The secret is one of three access controls at the perimeter, alongside the Lightsail CloudFront firewall (port 80 admits only the address blocks AWS publishes as CloudFront's own that contain its origin-facing ranges, so the list fits Lightsail's 60-entry firewall cap) and the trust-proxy named-range trust set, and is rotated by runbook. TLS on the edge-to-origin hop is the fourth layer: those three decide who may connect, and TLS decides who may read.
- The origin-verify secret is rotated only for cause, by the rotation runbook, which names the causes.
- A 30-to-90-second window exists during rotation where CloudFront sends the new secret and nginx still expects the old (every CloudFront request returns 444). Acceptable for an infrequent per-environment rotation; the rotation runbook (DEVOPS_GUIDE.md (private GitHub repo), "Origin-verify shared-secret rotation runbook") sequences the two commands adjacent.

Impact:

- nginx is the enforcement point; Express is unaware of `X-Origin-Verify`.
- DEVOPS_GUIDE.md (private GitHub repo) holds the rotation runbook ("Origin-verify shared-secret rotation runbook").
- The secret never appears as a literal string in committed code or docs.

## 3.12 Security header layering

Decision:

Helmet middleware in Express (`src/app.ts`) is the single source of every security response header (HSTS, X-Content-Type-Options, X-Frame-Options, Referrer-Policy, Cross-Origin-Opener-Policy, Cross-Origin-Resource-Policy, Origin-Agent-Cluster, X-Powered-By removal, and CSP), alongside a Permissions-Policy set in the same file because Helmet carries no option for it. nginx and CloudFront add no security headers; nginx-config templates do not introduce `add_header` lines.

Rationale:

- Single source of truth: headers live next to the code that knows whether the response is HTML, JSON, or an asset, and whether the user is authenticated.
- Per-response variation (e.g. `Cache-Control: private, no-store` for authenticated responses) is naturally expressed as middleware, not as CDN/proxy config.
- nginx and CloudFront layers stay focused on routing, caching, and origin authentication, not on response content shape.

Requirements:

- Integration tests assert the helmet header set on a representative public route and a health route (`tests/integration/security-headers.test.ts`).
- HSTS preload is conditional on the custom domain landing; with the CloudFront default URL as the public host, preload is off because the `*.cloudfront.net` domain is not eligible for the HSTS preload list.
- Responses may be compressed at nginx and CloudFront. Authenticated HTML carries no secret that is stable across responses: cross-site request forgery is defended by SameSite=Lax plus origin pinning with no synchronizer token, the session credential travels only in an HttpOnly cookie, and per-form tokens are random per render. Any future stable secret placed in an HTML body (a CSRF token, an API key, a long-lived signed URL) is masked with a fresh random value on each response.
- Permissions-Policy denies the device features the site never uses (camera, microphone, geolocation, payment, USB, serial, Bluetooth, MIDI, display capture, magnetometer) to every origin including its own, and delegates the features the embedded video players need (autoplay, encrypted media, picture-in-picture, fullscreen, accelerometer, gyroscope) to this document and the player origins. A nested browsing context receives only what its parent holds, so the player origins are the same list that feeds the CSP frame-src directive, declared once. Checkout is a redirect to the provider's hosted page rather than an in-page payment request, which is why `payment` sits in the denied group.
- The password-reset page answers with `Referrer-Policy: strict-origin` in place of the site-wide policy, so every referrer it sends is the bare site origin and the token in its address never travels in a Referer header. The OWASP Forgot Password Cheat Sheet names `no-referrer` for this; `strict-origin` meets the same aim, and is used because under `no-referrer` a browser sends `Origin: null` on the page's form post, which the origin-pinned cross-site-request check refuses.
- Cross-Origin-Embedder-Policy is deliberately unset. Requiring cross-origin resources to opt in would refuse the video player frames, the captcha frame, and the player thumbnail images that the CSP permits, and the isolation it grants serves pages using high-resolution timing and shared memory, which this site does not.

Trade-offs:

- Multiple application services would each need to import the same helmet config; mitigated by keeping the config in a single module.
- CDN-cached static assets bypass Express and do not carry Express-set headers; static-asset cache behavior must be reviewed when CDN config changes.

Impact:

- Adding a new security header is a code change in `src/app.ts`, not a CDN or nginx config change.
- Reviewing nginx-template changes includes a check that no `add_header` directive has been introduced.

## 3.13 Host header pinning at nginx

Decision:

nginx pins the upstream `Host` header to a configured canonical value via `proxy_set_header Host ${PUBLIC_HOST}` in both location blocks (`/health/` and `/`). `PUBLIC_HOST` is rendered by `docker/nginx/40-render-nginx-conf.sh` from `PUBLIC_BASE_URL`. Express therefore always sees the canonical hostname on `req.hostname`, regardless of which domain the viewer used.

Rationale:

- Pinning the `Host` header at nginx normalizes the value at the perimeter, so code that builds absolute URLs from `req.hostname` (canonical case: password-reset email links) is structurally safe, not enforcement-dependent.
- A CloudFront distribution legitimately serves traffic on multiple hostnames (custom CNAME, the default `*.cloudfront.net` domain, future aliases). An allowlist that enumerates accepted hosts is fragile across topology changes; pinning is invariant.
- nginx already speaks HTTP host conventions and owns the upstream proxy contract. Pushing the policy down to Express duplicates a perimeter concern.

Requirements:

- nginx container receives `PUBLIC_BASE_URL` via compose env (`docker/docker-compose.prod.yml` fail-fast `:?`; `docker/docker-compose.yml` defaults to `http://localhost`).
- `40-render-nginx-conf.sh` derives `PUBLIC_HOST` from `PUBLIC_BASE_URL` (strips scheme, port, path), validates the result as `[a-z0-9.-]+`, and substitutes via sed into both `proxy_set_header Host` directives.
- `PUBLIC_BASE_URL` is the same canonical-host source the app reads via `config.publicBaseUrl`, so nginx and Express agree by construction.
- One server BODY serves every listener and every environment, and matches any hostname, because two earlier controls already decide what an unrecognized `Host` header can achieve, and they do it without a per-environment template. There are two listeners once origin TLS is enabled, port 80 and port 443, and they include one rendered body rather than carrying their own copies of it. That is the same reasoning rather than a departure from it: the concern was never the count of blocks but the duplication of the gate, since the origin-verify check and the upstream Host pin are per-block directives that a second listener inherits none of, and port 443 is opened to a prefix list every CloudFront customer shares. Two hand-maintained copies would drift. Every request that is not carrying the shared origin-verify header is closed at the connection before a location is chosen, so nothing that bypassed the CDN is served at all; and the upstream `Host` header is overwritten with the configured canonical value, so the application never observes what the client sent. Listing hostnames explicitly would add a third check over the same ground while breaking the deploy's own health probe, which necessarily reaches the origin by its local address. The single exempt path is the proxy's own liveness endpoint, which nginx answers itself and never forwards.

Trade-offs:

- Policy lives in nginx config, not unit-testable TypeScript. Rendered output is verifiable via the shim's dry-run path.
- Multi-domain support (e.g. www. + apex on the same origin) requires per-server-block nginx routing rather than a single `PUBLIC_HOST`. Not needed today; defer.

Impact:

- `req.hostname` is always the canonical value. Password-reset, email-verify, and canonical-redirect URL builders can use it directly without external Host-header validation.
- Viewer-supplied `Host` (via the CDN default domain or any alias mapped to this distribution) is normalized at the perimeter, not rejected.

## 3.14 Input Validation Strategy

Decision:

All incoming request data is validated at the controller boundary before reaching services. A schema-validation library (Zod or equivalent) defines the input contract for each route: required fields, type correctness, allowed value ranges, string lengths, format patterns. Validation failures return HTTP 422 with field-level error details (JSON for API clients, HTML form re-render with inline messages for browser submissions). Excessively long inputs are capped at 10x the normal maximum for the field and rejected before reaching the schema validator, to prevent DoS by oversized payload.

Each route's schema carries the field limits its owning user story states; the schema is the enforcement point, not a second source for the numbers.

Failure response shape:

- HTTP 422 Unprocessable Entity.
- JSON: `{error: {code: "VALIDATION_ERROR", fields: {displayName: "Display name exceeds maximum length"}}}`.
- HTML form re-render with inline error messages for no-JS flows.

Prohibited input patterns:

- HTML tags in text fields: stripped during sanitization per the Text Sanitization Pipeline section.
- Control characters except newlines and tabs in multi-line fields, and bidirectional formatting characters: stripped during sanitization per the Text Sanitization Pipeline section.
- Excessively long inputs: the form-body parser's size ceiling refuses an oversized request before any field is read, and each field's maximum then refuses an over-length value, so no oversized input reaches a service.

Rationale:

- The controller boundary is the trust boundary. Catching malformed input before it reaches services keeps business logic free of defensive validation noise.
- Schema-first contracts prevent inconsistent ad-hoc validation drift across routes.
- 422 communicates semantic-level rejection (the request was syntactically valid but failed the contract); error monitoring can therefore distinguish protocol bugs from input bugs.

Requirements:

- Every controller route validates body, query parameters, and route parameters against a schema before invoking the service layer.
- A route's guard is required whether or not the interface offers a path that reaches it. Reachability is a property of today's templates and routes, so a missing server-side check is a defect on an authenticated surface as much as an anonymous one, and is never closed on the grounds that no form submits the malformed value today.
- Schemas live alongside the route handler so the contract and the consumer stay in sync.
- HTML form re-renders preserve the user's submitted values on validation failure so a single typo does not erase a long form, and so does any other reload of a page holding an unsaved form, such as a search on an edit page, which carries the form's typed values with it.
- The post-login redirect-path validator (`isSafePath` and equivalents) rejects any path containing a backslash or a control character in addition to its existing scheme and prefix rules, closing the Windows-style path-confusion class that pure forward-slash checks miss and the class where a browser strips a tab or line break from a rendered link, so that `/<TAB>/evil.com` opens `//evil.com`.
- Every `sharp(...)` constructor passes `limitInputPixels` bounded to a documented maximum (default 4096 x 4096) so a maliciously dimensioned image cannot allocate a multi-gigabyte pixel buffer before downstream validation runs.
- nginx `client_max_body_size` (160 MB) sits just above the largest application-layer upload limit (the configured video limit, 120 MB by default), so the perimeter refuses only a body far beyond what the application accepts, and the application answers an oversized upload with its own message.

Trade-offs:

- Schema definitions add boilerplate for simple GET routes with no body.
- Service-layer redundant checks may still exist as defense-in-depth for invariants the schema cannot express (cross-field consistency, DB-state-dependent validity).

Impact:

- Services can assume well-shaped input.
- Error response shape is centralized: a new field-level error appears the same way across every route.
- Test surface: every controller has both happy-path and validation-failure tests.

## 3.15 Text Sanitization Pipeline

Decision:

User-generated text is sanitized at write time at the service boundary. The pipeline applies to all human-authored text fields: member bio, display name, profile contact info, event title and description, club name and description, media captions, election candidate statements, comments, reasons, and notes. Sanitization runs at write time only; reading sanitized text does not re-run the pipeline. Template-engine output encoding is the second layer of defense for any text that leaks through.

Sanitization steps (in order):

1. UTF-8 validation: reject input with invalid UTF-8 byte sequences.
2. Unicode normalization: apply NFC (Canonical Composition) to prevent homograph attacks and to keep equality comparisons stable.
3. Control and direction character filtering: remove characters U+0000 to U+001F and U+007F to U+009F, except newlines (`\n`, a carriage return counting as one) and tabs (`\t`), which step 6 collapses to a space in a single-line field, and the bidirectional formatting characters U+202A to U+202E and U+2066 to U+2069, which can make text read differently from what was typed. This runs before HTML stripping, so a hidden character cannot shield a tag. A member's own name holding a bidirectional formatting character is refused instead (§3.16).
4. HTML stripping: remove all HTML tags and entities (no `<tag>` patterns retained). The body of a plain-text email to a mailing list or an event's participants skips this step: it is sent as text and escaped on every page, so what looks like a tag is the writer's own words. The error message and steps of a website problem report skip it too, because the form asks for the exact text and every page escapes them.
5. Length enforcement: truncate or reject based on the field-specific maximum from the route's validation contract (§3.14).
6. Whitespace normalization: in a single-line field, collapse every whitespace run to one space; in a multi-line field, collapse runs of spaces and tabs within a line, trim line ends, and keep at most one blank line between paragraphs.

Output encoding:

- All user text is HTML-encoded by the template engine at render time. Handlebars escapes by default.
- No unescaped placeholder prints user content as written. Triple-mustache output is limited to the allow-list in the view-layer rule (`.claude/rules/view-layer.md`): registered helpers, the layout body, JSON data islands named `*Json` whose builder escapes `<`, and markdown HTML named `*Html` (committed markdown, or site-authored markdown sanitised against an allowlist). A service-shaped link renders through the `siteHref` helper, which escapes what could close the attribute and refuses any address that is not a site path or an http(s) link. The convention gate enforces the allow-list by these names.
- The two-layer defense (sanitize at write, escape at read) means a missed escape in one template does not leak stored XSS, and a missed sanitize at one route does not leak via templates.

International content preservation:

- All Unicode scripts supported (Latin, Cyrillic, Arabic, CJK, emoji, and the rest).
- No ASCII-only restrictions on any user text field.
- Right-to-left text supported (Arabic, Hebrew).
- Combining diacritical marks preserved.

Rationale:

- Stored XSS is the primary risk: an attacker who can inject `<script>` into a stored field exploits every reader. Stripping at write time eliminates the vector at the source.
- NFC normalization at write time keeps DB equality comparisons stable across input methods (precomposed vs decomposed Unicode).
- Internationalization is not optional. The platform's audience is global and any ASCII restriction would exclude legitimate users.

Requirements:

- A single sanitization helper module exports the pipeline functions. Controllers and services call the helpers, not ad-hoc string operations.
- Template engine configuration enforces escape-by-default. An integration test asserts that a known XSS payload appears HTML-encoded in rendered output.
- Sanitization-pipeline unit tests cover each step's edge cases (invalid UTF-8, decomposed Unicode, embedded HTML, control characters, oversized inputs, RTL, combining diacriticals).
- Templates render hrefs through escape-by-default `{{href}}`. Triple-mustache is used only for a service-shaped link on the allow-list above, so a query string keeps its `=` unescaped, and never for anything derived from user input or an external URL.
- Markdown the maintainers commit (the IFPA governance documents and the sport rules) is trusted content and renders as written, raw HTML included. A field whose Markdown a member or administrator writes on the site, a news item's body, is cleaned at write without the HTML step, keeping each line's indentation, and rendered server-side against an allowlist before it reaches a template: raw HTML in it shows as text, and a link renders only for an http, https or site address.
- JSON data islands serialized into HTML escape `</` to `<\/` so a script-close substring inside payload data cannot terminate the surrounding `<script>` block. The escaping helper is centralized; ad-hoc `JSON.stringify` calls inside templates are not used for data-island emission.

Trade-offs:

- HTML stripping rejects legitimate angle brackets in technical writing (code snippets, math notation). Multi-line fields that need such content require an explicit code-block markup convention or per-field opt-in.
- NFC normalization changes byte-level identity of input. Round-tripping the user's exact bytes is not guaranteed; the canonical form is.
- Whitespace collapsing flattens deliberate formatting (ASCII art, double-newline paragraph separators). Multi-line fields treat newline runs as paragraph separators where appropriate.

Impact:

- Stored values are safe to render without per-template escaping vigilance.
- Search and equality comparisons benefit from NFC normalization (one canonical form per logical string).
- Adding a new user-text field requires invoking the sanitization helper at the service boundary and confirming the template renders the value via escape-by-default placeholders.

## 3.16 Display Name Homograph Protection

Decision:

Display names are restricted to prevent impersonation and spoofing via visually similar characters from different scripts. The validator runs at registration, where a member's display name is set and fixed. The same restrictions run on the full legal name, since a blank display name is taken from it, and the reserved-word rule also runs on a member-chosen profile URL, which is a public address as well as public attribution.

Restrictions enforced:

1. Single-script requirement: characters primarily from one Unicode script (all Latin, all Cyrillic, all CJK, etc.). Allowed mixing: primary script plus the Common and Inherited script categories (spaces, digits, basic punctuation). Forbidden mixing: Latin and Cyrillic, Latin and Greek, and other cross-script combinations.
2. Reserved name protection: reject a name one of whose own words is a reserved word. Words separate on whitespace and on the punctuation that joins name parts, and each is compared case-insensitively with accents and digit-for-letter substitutions folded away, so `adm1n` and `Supp0rt` are caught while a longer name that merely contains a reserved word, such as the surname Stafford, is accepted. The reserved set includes role-claim words ("admin", "administrator", "system", "support", "moderator", "staff") and platform-claim words ("IFPA", "footbag", "official").
3. Invisible character prohibition: reject names containing zero-width characters (U+200B, U+200C, U+200D), bidirectional formatting (U+202A through U+202E, U+2066 through U+2069), and the byte-order mark (U+FEFF).
4. Length: the limits are the registration story's (`V_Register_Account`), measured after normalization.

Validation flow (in order):

1. Normalize input to NFC.
2. Reject if matched against the reserved-names list (with substitution variants).
3. Detect the primary Unicode script of the normalized form.
4. Verify the single-script requirement holds.
5. Scan for forbidden invisible characters.
6. Accept if all checks pass; otherwise reject with a specific error explaining which check failed.

Rationale:

- Display names are identity claims. Spoofing must be rejected at the registration boundary because once a confusable name is admitted, every subsequent interaction risks misattribution.
- Cross-script homograph attacks (e.g. Latin "John" vs Greek-omicron "Jοhn") enable phishing within the platform that no rate limit or per-user filter can catch.
- Reserved-name protection prevents users from claiming role authority through their display name.
- Invisible character bans close a class of attacks where two visually identical names are stored as distinct strings.

Requirements:

- The display-name validator is a single helper module invoked by every code path that sets a member's display name.
- The reserved-names list and the substitution-variant generator live alongside the validator.
- Rejection messages name the specific check that failed (so a user with a Cyrillic name knows it is the cross-script rule, not a typo).

Trade-offs:

- Some legitimate names with mixed scripts (transliterated forms, hybrid given-name plus surname) are rejected. Affected users use a single-script form.
- Maintaining the reserved-names list and the substitution-variant generator is ongoing work as new role words appear in the product.

Impact:

- Display name space is the platform's primary identity surface. Rules are stricter than other text fields.
- Affects authentication-time messages, admin tooling, member search, and audit log presentation (the rendered display name is the user's identity in every UI).

## 3.17 External URL Validation

Decision:

User-supplied external URLs are validated through one shared validation pipeline. The validation contract applies to all external URL fields: member profile external links, club URL, event URL, gallery URL, and per-media external URL (media_items.external_url). Interactive ingestion (member, admin, and curator form writes) runs the pipeline at the service boundary at submit time. Seeded and curated-sidecar ingestion does not pass through a form: the club seed built from the legacy mirror and the curator gallery sidecars run the same pipeline at data-prep / authoring time, and the resulting verdict is committed beside the data and stamped onto the row at load. Application startup and deploys therefore make no external-URL network callout. Video-platform URLs (YouTube, Vimeo, TikTok, Instagram) use the platform check from the Image Processing section instead and are not subject to the generic reachability policy below.

Scheme allowlist:

- Only `http://` and `https://` accepted.
- Rejected: `javascript:`, `data:`, `file:`, `ftp:`, custom schemes.

Domain validation:

- Reject Facebook addresses in every external URL field except a member's own profile links: `facebook.com`, `fb.com`, `fb.me` and `fb.watch`, matched as the whole host or a subdomain of it, never as text inside another address.
- Reject an address that carries a user name or password before the host: it can pass for another site and can publish a password.
- Reject private IP ranges: 10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16.
- Reject loopback addresses: 127.0.0.0/8.
- Reject the unspecified address range: 0.0.0.0/8 (a literal 0.0.0.0 connects to the local host, reaching loopback services).
- Reject link-local addresses: 169.254.0.0/16.
- Resolution runs at submit time. The check is a snapshot, not an ongoing guarantee against later DNS changes.

Reachability check (optional, configurable):

- HTTP HEAD request with 10-second timeout.
- Follow up to 5 redirects. The IP-block check above is re-applied at each redirect hop; a redirect that resolves to a private, loopback, or link-local IP rejects the URL even if the original host did not.
- Accept 2xx status codes.
- Warn on 4xx or 5xx but allow (the URL may be temporarily unavailable).
- Refuse as unreachable a chain longer than five redirects, or a redirect that names no destination, since neither can lead a visitor anywhere.
- Validation results cached for 24 hours keyed by URL hash.

Safe Browsing lookup:

- Each candidate URL is checked against a Safe Browsing dataset before acceptance.
- A positive match is rejected with the generic message below; the matched threat category is logged for operator review.

Public render gate:

- An external URL renders publicly only once its row carries a validation timestamp and no quarantine reason (`validated_at` set, `quarantine_reason` null). A row that is not yet verified, or that failed verification, is hidden from public render; the stored value is retained so the admin edit surface (and, for clubs, the listed contact or leader) can review and correct it. Interactive writes stamp the timestamp on accept, so an accepted URL renders immediately. A club save checks an address only when it changed or is hidden; a hidden one that passes is stamped and shown, and one that fails stays hidden without refusing the save.

Error responses:

- Rejections for a private, loopback, unspecified, or link-local address, for an address that carries a user name or password, and for a Safe Browsing match share one generic message, so the response never reveals which check fired or what lies behind an internal address. A scheme rejection and a reachability failure each carry their own message. The user-facing wording is in the user stories' Global Behaviors (external links).

Display attributes:

- All external links rendered with `target="_blank" rel="nofollow noopener noreferrer"`.

Rationale:

- Scheme allowlist prevents `javascript:` and `data:` injection in href attributes that would otherwise execute in the viewer's browser.
- Private-IP and loopback rejection prevents trivial SSRF via cloud metadata endpoints (169.254.169.254) and internal services.
- Re-applying the IP block at each redirect hop closes the DNS-rebinding and redirect-to-private-IP attack class that a one-shot resolution misses.
- The reachability check catches dead links at submit time so users do not save mistakes that lead to 404s for every reader. The optional flag exists because some deployments prefer no outbound HTTP at all.
- Safe Browsing prevents the platform from becoming a phishing or malware redistribution vector.
- `rel="noopener noreferrer"` prevents tabnabbing (the linked page's access to `window.opener`) and Referer leakage. `nofollow` declines to pass SEO authority to user-submitted links.

Requirements:

- A single URL-validator helper module exports the validation pipeline. Controllers call the helper, not ad-hoc URL inspection. Data-prep tooling that verifies seeded or curated-sidecar URLs invokes the same helper (never a reimplementation), so the scheme, SSRF, Safe Browsing, and reachability rules have one source of truth.
- The validator distinguishes video-platform URLs (YouTube, Vimeo, TikTok, Instagram) from generic external URLs and routes them to the §6.8 platform check.
- The redirect-follow guard is implemented as a re-resolution at each hop, not a one-time check on the original host.
- A template helper renders external links with the safe attribute set. Direct `<a href="{{url}}">` markup that bypasses the helper is rejected at code review.
- Safe Browsing integration uses the deterministic dev stub in development and test, and the live API in every deployed environment whose URL screening switch is armed, staging included; the adapter contract follows §5.3 and the switch is §5.8.

Trade-offs:

- Some legitimate URLs are rejected: intranet wikis, corporate VPN-reachable services, and IPv6 link-local addresses that have a legitimate use case for some operators.
- Without a reachability check, dead links at submit time enter the system and users see broken links at click-through. The configurable flag lets a deployment choose this trade-off explicitly.
- Safe Browsing has a non-zero false-positive rate; an operator-review override path exists out of scope for this section.
- The 24-hour cache means a URL that becomes valid (or becomes invalid) takes up to 24 hours to reflect in the validation result.

Impact:

- Adding a new external-URL field requires invoking the validator helper at the service boundary and rendering output via the safe-attributes template helper.
- §6.8 (the video-platform check) and §3.17 (for all other external URLs) are the two complementary external-URL contracts.

# 4. Front-End / UI Technology

## 4.1 Server-rendered HTML with Handlebars Templates

Decision:

All primary pages are rendered on the server using Handlebars templates and strongly-typed view models surfaced through TypeScript controllers and shaped by the service layer.

Home-page exception note:
The Home page may use richer editorial composition and limited client-side media behavior (for example image/video treatments, inline embeds, or motion treatments) within the same Express + Handlebars + vanilla TypeScript stack. This does not authorize a separate SPA architecture, a separate Home-only framework, or a separate chrome/navigation system.

Rationale:

- Handlebars is logic-light and easy for non-expert volunteers to understand.

- Server rendering works on all devices and fits the CloudFront caching model.

- Simplicity-first design calls for a standard, non-exotic stack.

- Handlebars templates with vanilla TypeScript for interactivity provides optimal balance of simplicity, maintainability, and sufficiently meets all requirements for the use cases.

- Service-shaped page models keep templates cleaner and make page contracts easy to express as typed view models.

Alternatives Considered:

- Lit Web Components (islands architecture): Rejected due to build tooling complexity (bundlers, TypeScript compilation), web component learning curve for volunteers, and risk of scope creep toward SPA patterns.

- Enhance Framework: Rejected due to framework lock-in concerns, smaller contributor pool, and learning curve. Philosophy alignment appealing but does not justify long-term commitment for platform where most pages are simple content and forms.

- React/Vue/Angular (SPA frameworks): Rejected due to complexity overhead (heavy build tooling, state management, client routing). If the goal were SSR with hydration, frameworks like Next.js/Remix are designed for that, but they still require JavaScript and introduce significant framework surface area. The project achieves SSR with Express + Handlebars and uses minimal client TypeScript for interactivity.

Trade-offs:

- We do not get highly dynamic page state by default. We do not need this.

Impact:

- Each screen in the UI Requirements document maps to a template + view model pair, plus an Express controller.

- Any proposal to introduce React/Vue/Angular or a SPA architecture is a major change requiring a new decision.

## 4.2 JavaScript as Progressive Enhancement

Decision:

JavaScript provides client-side usability enhancements (autocomplete, media previews, dynamic filters, some validation checks, and limited page-specific interactive media behavior) on top of server-rendered HTML. Core pages and form submissions function without JavaScript, as server-side validation is authoritative and all forms submit via native browser POST regardless. JavaScript acts as a client-side validation gate to improve UX by catching errors before submission, not as the submission mechanism. The one functional exception is Stripe's hosted checkout page, which requires JavaScript as a third-party dependency outside this platform's control.

For the Home page, richer media/interactivity may be added within this same progressive-enhancement model. It must not become a separate client-side application architecture.

Rationale:

- Simpler development: Single interaction path eliminates dual server-only vs client-enhanced implementations.

- Volunteer contributors maintain one implementation per feature, reducing complexity and long-term maintenance burden.

- SSR provides fast first paint and CloudFront caching; JavaScript provides validation gate before submission.

- Standard web pattern (POST/redirect/render) is familiar, debuggable, and works with browser back button.

- JavaScript is the validation gate, not the submission mechanism.

Trade-offs:

- Users who explicitly disable JavaScript lose client-side validation and usability enhancements but can still submit forms and navigate the site (server-side validation remains authoritative). Stripe checkout requires JavaScript and is unavailable without it.

- Page reloads visible on form submission (no optimistic UI updates).

- Cannot provide "modern SPA feel" with instant transitions.

- Legacy archive (archive.footbag.org) remains static HTML-only.

Implementation:

- Forms use traditional HTML form elements with action and method attributes.

- JavaScript validation runs on submit event; prevents submission if validation fails.

- On successful validation, browser performs native POST submission.

- Controllers handle POST, validate server-side, and either redirect (success) or re-render form with errors (validation failure).

- Forms work like this. User fills form. User clicks submit. JavaScript validates (required fields, format checks, etc.). If invalid: highlight errors, prevent submission. If valid: allow native browser POST. Server validates again (authoritative). Server returns redirect (success) or re-rendered form (errors). This is simple, maintainable, and aligns with volunteer contributor skill expectations.

Browser Support:

Chrome/Edge 90+, Firefox 88+, Safari 14+, iOS Safari 14+, Chrome Android 90+. This baseline provides 95%+ market coverage. Within it, JavaScript adds the usability enhancements described above; where it is unavailable, pages render and forms submit as normal, since the server-side validation is the authoritative one.

## 4.3 Explicit UI Restrictions

Decision:

The UI intentionally avoids certain flashy or high-complexity design and interaction patterns, in order to keep the system simple, accessible, and volunteer-friendly. Specifically, the following are out of scope given the technology constraints: No SPA frameworks (React, Vue, Angular, etc.) or client-side routers. No infinite scroll that lacks a straightforward paginated fallback. No parallax scrolling effects or scroll-based animation frameworks. No auto-playing background videos or audio on core pages. Page media defaults to click-to-play with a poster resting state and an accessible play/pause toggle. The only autoplay exception is at most one intentional demo clip per page; background video and autoplaying audio remain prohibited. No UI flows that rely solely on hover, drag-and-drop, or complex gestures without keyboard/desktop-friendly alternatives. No heavily customized JS-only form controls that break standard keyboard/screen-reader behavior. No dependence on heavyweight front-end build tools beyond what is required to bundle TypeScript and CSS.

Rationale:

- UI Requirements emphasize accessibility, responsiveness, and keyboard operability.

- Project goals explicitly state No exotic frameworks.

- Avoiding these patterns keeps code and tech stack as simple as possible.

Trade-offs:

- The site will feel more like a classic, modern website than a slick web "app."

- Designers must work within a more constrained visual and interaction vocabulary, emphasizing clarity and content over spectacle.

Impact:

- Documentation for contributors explicitly states these constraints so that front-end work remains consistent with the overall philosophy.

## 4.4 Accessible, Responsive HTML-first Design

Decision:

Pages are built with semantic HTML and responsive layouts that work across devices. All interactive elements must be reachable and operable via keyboard. When JavaScript drives interactions, templates and client code must preserve accessibility via ARIA labels, focus management, and keyboard navigation support.

Rationale:

- Accessibility is a core requirement. Modern screen readers and assistive technology operate within JavaScript-enabled browsers; users with JavaScript disabled (including a subset of users requiring assistive technology) cannot access the interactive site.

- Responsive design supports global access from a wide variety of devices.

Trade-offs:

- Some visually complex layouts or hover-only interactions are constrained or require alternative representations.

- Implementing proper ARIA semantics and keyboard ordering requires discipline.

Impact:

- Templates must use appropriate elements (headings, labels, buttons, lists) and avoid div-only structures for interactive controls.

- CSS must handle responsive breakpoints without relying on JavaScript for layout.

## 4.5 Front-end TypeScript for Interactivity

Decision:

Client-side JavaScript handles user interactions: validation before form submission, dynamic form behavior, client-side previews, and autocomplete. Pages are server-rendered; JavaScript attaches event handlers and manages client behavior on top of server-rendered HTML. Forms submit via traditional browser POST with full-page reloads.

Rationale:

TypeScript provides type safety and improved developer experience for client code while keeping dependencies minimal. Standard POST/redirect/render pattern is simple, debuggable, and familiar to volunteer contributors. Compilation to JavaScript ensures broad browser compatibility. Browser back button works correctly (no client-side routing state to manage).

Trade-offs:

- No framework-provided state management or optimistic updates.

- Compilation adds build step, but provides compile-time error checking and consistent bundling.

- Full-page reloads visible on submission (network latency visible to user).

- Cannot provide optimistic UI updates or instant client-side transitions.

Implementation:

- Forms use standard HTML form elements with action="/path" method="POST".

- TypeScript attaches event listeners to validate on submit event.

- If validation fails: prevent default submission, highlight errors, user corrects and resubmits.

- If validation passes: allow native browser submission (no event.preventDefault(), no fetch()).

- Server receives POST request, performs authoritative validation, returns redirect or re-rendered form.

Impact:

- Browser scripts are plain per-page JavaScript served without a bundler and versioned by a content-hash token in the URL, per the static-assets decision.

- Forms submit via standard POST; JavaScript validates before allowing submission.

- Server responses remain source of truth for persisted state.

- Controllers return HTML pages (not JSON) for standard navigation flows.

- Testing validates POST/redirect/render flows with full request/response cycles.

## 4.6 One Type System with Body-font Notation

Decision:

Every public page, including all freestyle surfaces, uses one type system. Body text, inline notation, formulas, and difficulty values render in the body font (`--font-body`); notation is distinguished by semibold weight and the secondary accent color, not a separate typeface. Hashtags and tags render in the body font inside a low-tint rounded chip. The monospace token (`--font-mono`) is reserved for content whose meaning depends on fixed-width alignment: tabular value columns and verbatim ASCII reproductions.

Rationale:

- A single type system keeps the site visually coherent as new sections are added; a per-section typeface fragments the page into parallel design languages.

- Notation reads as emphasized prose, not code. Weight and color carry the distinction at lower visual cost than a second typeface, and the treatment survives a font-loading failure.

- Monospace earns its place only where column alignment or character-exact reproduction is the meaning.

Requirements:

- Every `font-family` declaration in the stylesheet references `--font-body` or `--font-mono`; no rule names a typeface directly.

- Both faces are web fonts the site serves (Inter at the head of `--font-body`, JetBrains Mono at the head of `--font-mono`), so text renders the same on every device and the rendered-style check measures the same widths on every machine; a system font is only the fallback.

- No section introduces its own typeface, serif accent, or alternative sans stack.

- Text uses three weights: 400 for reading, 600 for emphasis and labels, 700 for the page title and display figures. Text the site writes carries no italics.

Trade-offs:

- Notation cannot adopt a distinct monospace look where a designer might expect one; the semibold-plus-accent treatment is the deliberate substitute.

Impact:

- Freestyle notation, formulas, and tags inherit the shared tokens and primitives rather than a freestyle-specific font stack.

## 4.7 Canonical Responsive Breakpoints

Decision:

Media queries use only three canonical breakpoints: 480px (phone), 768px (mid-width), and 1024px (tablet, for surfaces with a genuine three-tier layout). No other breakpoint values appear in the stylesheet.

Rationale:

- A fixed breakpoint set keeps responsive behavior coherent across every surface; ad-hoc breakpoints fragment the reflow story so the same viewport width behaves differently from page to page.

- Three tiers cover the device classes the audience uses without over-specifying.

Requirements:

- Every `@media` width is 480px, 768px, or 1024px.

- The 1024px tier is used only where a surface has a real three-tier layout, not as a default.

Trade-offs:

- A layout that would benefit from a bespoke breakpoint must instead restructure to fit the canonical set.

Impact:

- New responsive rules slot into the existing breakpoint blocks rather than introducing new widths.

## 4.8 Stylesheet Convention Gates

Decision:

A CI gate (`scripts/ci/assert_conventions.sh`) statically enforces the visual-token disciplines at merge time: colors come from `:root` design tokens (no colour literal in rule bodies), border-radius uses `--radius*` tokens (no raw px), spacing uses the `--space-*` tokens, and media queries use only the canonical breakpoints. The same script enforces the template restrictions (no inline style or script, no nested forms, no unescaped `{{{ }}}` output outside the view-layer allow-list).

Rationale:

- These disciplines are easy to state and easy to violate by habit; a mechanical gate catches drift that visual review misses, because an off-palette hex or a stray breakpoint renders fine while quietly fragmenting the system.

- Enforcement at merge time keeps the token set authoritative without relying on every contributor remembering the rule.

Requirements:

- A new color enters as a named `:root` token before use; a new corner radius enters as a `--radius*` token. No rule body carries a colour literal of any form (hex, `rgb()`, `rgba()`, `hsl()`, or a named colour); the gate's hex check is the floor of this rule, not its extent.

- A new breakpoint is not introduced; layouts fit the canonical set.

- The token set is shared, not per-section. A token is added because the site lacks a value it needs, never so one section can carry its own palette. A `:root` block scoped to a single section, and a second token name that merely aliases an existing one, both defeat this gate rather than satisfy it: they pass the mechanical check while producing exactly the parallel design language the one-public-rendering-standard decision forbids.

Trade-offs:

- The gate rejects expedient one-off values, forcing the token-first step even for a single use.

Impact:

- Stylesheet changes that introduce a colour literal, raw-px radius, a raw spacing length, or a non-canonical breakpoint fail CI and must be expressed through the token system.

## 4.9 One Public Rendering Standard

Decision:

The public site has a single reusable rendering standard that every public page consumes: the page contract (`PageViewModel<TContent>` in `src/types/page.ts`), a small set of reusable primitives (site frame, hero, content section, cards, queue rows, grouped link index, result sections, year navigation, metadata rows, empty state, notice, admin instructions block), and a shared CSS vocabulary. A page composes from these; it does not define its own structure or chrome. Home is the one composition-page exception (see "Server-rendered HTML with Handlebars Templates").

Rationale:

- A single standard keeps the site coherent as sections are added; per-section structure fragments the product into parallel design languages and multiplies maintenance.
- Reuse is enforceable through shared code (thin controllers, service-shaped page view-models, one layout, shared partials, shared CSS tokens, logic-light templates), not convention alone.
- Volunteer contributors extend an established vocabulary rather than inventing one per page.

Requirements:

- Every public page except Home renders from `PageViewModel<TContent>`.
- A new public page joins the standard only if it can be expressed through the existing primitives and CSS vocabulary; a genuinely new reusable primitive is added to the standard first, then reused.
- No section introduces its own chrome system or a parallel design language; section-specific vocabulary inherits the shared tokens and primitives.
- Look-and-feel consistency is a forward requirement: it constrains every new surface, not only the current page set.
- A person's country is shown one way everywhere: its canonical name, last, after any city and region, joined with commas. On the person's own page it is a labeled fact ("Country" alone, "Location" with a city or region); in a list or table the value stands alone.

Trade-offs:

- A page that wants bespoke structure must instead extend the shared standard, which is slower than a one-off but keeps the system coherent.

Impact:

- The cross-cutting view standard lives in the path-scoped `.claude/rules/view-layer.md`; each page's rendering contract, audience, and sensitive-page invariants live in the owning service's file-header JSDoc; the visual disciplines are mechanically enforced in three places, by the convention gate `scripts/ci/assert_conventions.sh` (see "Stylesheet Convention Gates") for the checks a shell script can express, by conformance tests under `tests/unit/` for the checks better expressed in TypeScript over the template tree (asset fingerprinting, profile section systems, interface-chrome casing), and by the rendered-style check for what the browser actually draws (sizes, spacing, contrast, fit, labels). The casing gate additionally imports the rule it enforces from `src/lib/titleCase.ts`, so that rule and its gate cannot drift apart.

## 4.10 Search-engine and Crawler Readiness

Decision:

Public pages are discoverable by both search engines and AI agents; everything else is kept out of search indexes. The public site is built for crawlability: server-rendered HTML, a production `robots.txt`, an XML sitemap, an `llms.txt` site map for AI agents, and a unique title, meta description, canonical URL, and social-preview tags on every public page. `robots.txt` names no private paths; private content is kept out of indexes by noindex directives, not by listing paths. Authenticated surfaces and the member-only legacy archive are kept out of search indexes. Search Console ownership is verified by a DNS TXT record. Meeting this standard is a go-live gate.

Rationale:

- Server-rendered HTML (§4.1) returns complete markup on the first response, so every crawler, including those that do not execute JavaScript, sees full content with no render step.
- Public discoverability serves the community mission; private member data and governance surfaces must never reach a search index.
- DNS-TXT verification survives redeploys and template edits and covers every subdomain under one property.
- `robots.txt` names no private paths: a `Disallow` line is publicly readable and would advertise the paths it hides, and `Disallow` does not stop indexing of a linked URL while a noindex directive does. Private content is therefore excluded by noindex, not by `robots.txt`.
- All crawlers are allowed, including AI retrieval and AI training crawlers, because the mission is to spread footbag history. `llms.txt` gives AI agents a concise site map at low cost; search-engine indexing is unaffected by it.
- Indexability follows the host a deployment is configured to speak for rather than its environment name, because one build can answer on more than one hostname and only the canonical host belongs in a search index. The edge does not forward the viewer's `Host` header to the origin, so the request cannot answer which name was used; the configured public base URL can. The test requires the canonical host rather than excluding known temporary names, so an unrecognised hostname stays out of the index rather than falling into it.

Requirements:

- `robots.txt` is served on the canonical public host, permits page resources (CSS, JavaScript, images), names the sitemap, and names no private paths. Every other deployment serves a `robots.txt` that disallows all crawling and advertises no sitemap: any deployment whose configured public base URL is not the canonical host, which includes every non-production environment.
- The shared layout emits a unique `<title>`, a `<meta name="description">`, a `<link rel="canonical">`, and Open Graph and Twitter Card tags for every public page, all sourced from the page view-model; the canonical and `og:url` are omitted on error and not-found responses.
- A page's canonical is its own address: the path plus only the query parameters that identify it (the page number, and on a media result the hashtags that select its set), in one fixed order. Every other parameter, tracking parameters included, is dropped, and the first page of a paged list is never the canonical of the pages after it.
- An XML sitemap lists public pages only; member profiles and the member-only legacy archive are never listed.
- Authenticated routes and the legacy archive carry a noindex directive; every deployment that is not the canonical public host returns `X-Robots-Tag: noindex` for the whole site.
- All crawlers are allowed, including AI retrieval and training crawlers; `robots.txt` carries no per-crawler restrictions. An `llms.txt` site map is served for AI agents. Structured data (Organization, Event) is added only when there is a demonstrated need.

Trade-offs:

- Distinguishing public from private on one robots and sitemap surface costs an explicit per-route noindex on authenticated pages rather than a blanket allow.
- Deferring structured data forgoes some rich-result eligibility in exchange for not maintaining markup with little payoff at the current scale.
- Allowing AI training crawlers means footbag content may be used in model training without attribution; this is accepted in exchange for maximum discoverability for a non-profit archive.

Impact:

- A new public page is indexable by default and sets noindex only when it exposes private data.
- The shared layout and the page view-model carry the description and canonical fields.
- A go-live gate verifies the production `robots.txt`, the sitemap, the per-page tags, the staging noindex, and the archive's exclusion from indexing.

## 4.11 Static-Asset Fingerprinting

Decision:

Site CSS and JavaScript are referenced through a content-hash fingerprint helper that emits a version-token URL (`/css/style.css?v=<hash>`), the same URL-versioning pattern media uses (`?v={media_id}`); templates never hardcode a `/css/*` or `/js/*` URL. A content change yields a new token, so each deploy self-busts the CDN with no cache invalidation.

Rationale:

- One URL-versioning mechanism across the site: media and static assets both carry `?v=`, served with a CloudFront cache policy whose cache key includes the query string, so each version is a distinct edge entry.
- Pairing a versioned URL with `Cache-Control: public, max-age=31536000, immutable` lets browsers and the edge cache the asset indefinitely while a new release is fetched fresh under its new token.
- HTML is uncached at the edge, so it always references the current versions.

Requirements:

- Templates reference site CSS/JS only through the `asset` helper (`{{{asset 'css/style.css'}}}`); a hardcoded `/css/*` or `/js/*` URL is a conformance failure.
- The version token is the content hash of the served file, computed at process start; a request carrying `?v` is served immutable.
- The `/css/*` and `/js/*` CloudFront behaviors use a dedicated query-string cache policy (parallel to the media one), so `?v=` is part of the cache key rather than dropped.

Trade-offs:

- A query-string cache policy is required on the static-asset behaviors; CloudFront's default static policy excludes query strings from the cache key, so `?v=` without it would be ignored.
- Fingerprinting is applied to CSS/JS; images and fonts referenced from CSS keep ordinary caching.

Impact:

- A normal deploy ships changed CSS/JS and the edge serves it immediately under a new `?v=` token, with no manual invalidation.
- A new asset reference uses the helper; the conformance test fails a build that hardcodes an asset URL.

## 4.12 Bounded Type-Size Ramp

Decision:

Public pages draw every font size from one bounded scale. Each step is a whole or half pixel at the 16px root, and each has a single job:

| Step | At 16px root | Context |
|---|---|---|
| `0.9rem` | 14.4px | Everything subordinate to body: metadata, captions, section intros, timestamps, provenance notes, badges, chips, tag tokens, table cells |
| `1rem` | 16px | Body prose and control labels; the default, and what a reader spends most time in |
| `1.25rem` | 20px | Subordinate heading (`h3`) and the title of a card or panel |
| `1.5rem` | 24px | Section heading (`h2`) |
| `2.25rem` | 36px | Page title (`h1`) |

Above the text scale sit two display sizes reserved for figures and icon glyphs rather than reading: `2rem` and `3rem`. The `em` forms (`1em`, `0.9em`) are the same steps expressed relative to a parent, for text nested inside a component that has already chosen its size.

Nothing renders below `0.9rem`. Text subordinate to that is made subordinate by colour and weight, not by shrinking further. The compact content-section variant differs from an ordinary section in vertical rhythm only; both take the same `1.5rem` section heading.

Muted grey (`--text-muted`) marks only metadata, form hints, captions, and source or provenance notes, at the `0.9rem` step, on white or near-white surfaces where it holds at least 4.5:1 contrast. Everything a reader reads to understand, decide, or act stays in the body colour: running prose, section intros, instructions, errors, warnings, form labels, and the consequences text on a confirm or destructive-action page. The paler `--text-subtle` is not a text colour; it serves borders and icons only.

Rationale:

- A component that picks its own size produces a page where nothing outranks anything, and a section heading can end up smaller and lighter than the prose beneath it.

- Steps a tenth of a rem apart are not a hierarchy a reader can perceive. Ratios wide enough to see are what make a heading read as a heading.

- Five steps cover every job the site has. A sixth step is almost always a second name for one that already exists, and each such name invites the next.

- Text below roughly 14px is uncomfortable to read and disproportionately excludes older and low-vision readers, who are a real share of a sport's audience. Colour and weight push text into the background without pushing it out of reach.

- Each step maps to one job, so choosing a size is a question about what the text *is*, not about how big it should look.

- A closed set is checkable by a machine. A designer's intent is not.

- Grey body text is harder to read, trusted less, and close to unreadable on a phone in sunlight. Text at these sizes needs 4.5:1 contrast (WCAG 1.4.3); `--text-muted` meets it on white and `--text-subtle` does not.

Requirements:

- Every `font-size` in the stylesheet is one of the five text steps, one of their two `em` forms, or one of the two display sizes. A new intermediate value is a design question, not a local choice.

- A section heading always outranks the body text under it in both size and colour.

- No running prose, section intro, or instruction renders in a muted colour.

- Sizes carried in custom properties obey the scale like any other declaration; a token is a name for a step, not an exemption from it.

Trade-offs:

- A component cannot be tuned by eye between steps. Badge, chip, and footnote text sits larger than such text often does elsewhere, because the scale has no step below `0.9rem`; those elements recede by colour rather than by size.

Impact:

- The convention gate rejects any font size outside the scale, so the set stays closed without depending on review.

## 4.13 Text Width

Decision:

Text spans the full width of its content column, the same column the tables, card grids and media on the page use, so every block on a page shares one left and one right edge. No component caps the width of its text.

Rationale:

- One width for every block keeps each page consistent; text that stops short beside a full-width table reads as a defect.

- Short notices and intros stay on one line wherever the screen has room, instead of wrapping early.

Trade-offs:

- On a very wide display a long paragraph runs long lines.

## 4.14 Link and Disclosure Affordances

Decision:

A link is marked as a link by its colour and a cue that does not depend on colour, never by a decorative glyph. A link in running text carries a resting underline; a link whose context already signals a link (navigation, a link list, a card) may drop it, and then underlines on hover and on keyboard focus. No public control appends an arrow to its label, in the template text or through a CSS pseudo-element. Disclosure controls use the browser's native marker; no surface draws its own caret. Arrows and triangles that carry meaning are not affordances and are unaffected: sort-direction indicators, notation such as an input-to-result transformation, sequence and ladder separators, and position markers within a list.

Rationale:

- An arrow after a label is decoration that every author must remember to type and every reviewer must check. It says nothing the colour and underline have not already said.

- The native disclosure marker is free, accessible, consistent across the site, and rotates on open without any code. Every custom caret is a rule that can strand its glyph, which is exactly what happened where a summary was laid out as a column.

- Distinguishing decoration from notation keeps the ban enforceable: notation is content and stays.

- The link green against body text is 2.54:1, below the 3:1 at which colour alone can mark a link inside text (WCAG 1.4.1), so a link in running text needs its underline. Navigation, link lists and cards signal a link by position, the convention the major design systems follow; there the underline appears on hover and on keyboard focus, so pointer and keyboard readers get the same cue.

- The numbered pattern follows the GOV.UK Design System pagination component: the first and last page stay one click away and the reader always sees where they are.

Requirements:

- A link in running text is underlined at rest. A link without a resting underline sits where its context signals a link, and underlines on both hover and `:focus-visible`.

- No `&rarr;`, `&larr;`, or literal arrow character in the rendered label of a public control, and no arrow supplied by a `::before` or `::after` on a link class.

- Disclosure summaries keep the native marker: no `list-style: none`, no marker suppression, no substitute glyph.

- Pagination and back links carry words ("Previous", "Next", "Back to ..."), not glyphs.

- A paged list shows numbered page links that always include the first and last page, an ellipsis marking skipped pages, no "Previous" on the first page or "Next" on the last, and no page links at all for a single page.

- A link standing alone is in Title Case; a link inside a sentence follows the sentence, except that the name of a site section or page (Trick Dictionary, Set Encyclopedia) is a proper name and keeps its title's capitals everywhere it appears.

Trade-offs:

- Controls lose a visual cue some readers associate with navigation; colour, underline, and wording carry it instead.

Impact:

- Internal and administrative tooling follows the same rule.

## 4.15 Callout and Box Policy

Decision:

A box is a deliberate primitive, not the default way to group content. Enclosing chrome (border, tinted background, radius, accent bar) is reserved for notices, cards, empty states, and panels presenting technical notation. Ordinary sections are separated by heading, spacing, and rules. Where a callout does carry an accent bar, the bar takes one of three roles: neutral for an aside, the secondary accent for informational content, and the warning accent for a caveat or a standing Team Alert. Those three roles govern a callout, which is part of the page and stays there. A message reporting the outcome of an action the reader just took is not a callout: it takes the message vocabulary in the view-layer rule instead, which fixes four tones and one class and aria role for each.

Rationale:

- Chrome applied per section stops distinguishing anything. One page stacked twelve boxed blocks, so the boxes marked nothing and the page read as a stack of unrelated cards.

- Bar colour only communicates when the palette is small enough to learn. A section drifted to sixteen bar colours whose meanings no reader could recover, including a focus-indicator colour reused as decoration.

- Three roles cover every callout the site actually has.

Requirements:

- A new boxed treatment names which reserved category it belongs to, or it is not a box.

- An accent bar takes one of the three role colours; a bar colour is never invented per surface, and a token defined for another purpose is never borrowed as decoration.

- A colour key that genuinely encodes a taxonomy is a legend, not a callout bar, and is documented where the taxonomy lives.

Trade-offs:

- Content previously separated by a box relies on spacing and heading hierarchy, which requires those to be correct.

Impact:

- Technical notation panels keep their chrome, which is what makes them legible as notation.

## 4.16 Action Hierarchy

Decision:

Every control on a public page belongs to one of six tiers, and the tier fixes its treatment: the primary action, a secondary action, a prominent action link, a prose link, a tag or chip, and a non-clickable token. A control that changes state is always a button, drawn as a button, never as text. Inside a list item, a table row or a filter bar a button takes the compact size, and a row of controls wraps as whole buttons on a narrow screen. Navigation is a link; a link is drawn as a button only where it is a page's call to action or where it closes a list, an excerpt or a preview and leads to the full set. The class each tier takes, and the conventions that apply it, live in the view-layer rule.

Rationale:

- Text reads as a link, and a link promises a destination. A control drawn as text that instead performs an act misleads the reader about what the click does.

- One button treatment for every act, alone or in a row, lets a reader recognise every action on the site the same way. A row mixing bordered buttons with text controls reads as two kinds of control where there is one, and their different padding misaligns the row.

- A fixed set of tiers stops each surface inventing its own control styles.

- The pointer from a list, an excerpt or a preview to the full set is the step a reader most often takes next, so it takes the standard button a reader recognises at a glance rather than a text link they can pass over.

Requirements:

- A `<button>` that posts is drawn as a primary or outlined button.

- The pointer that closes a list, an excerpt or a preview and leads to the full set is an outlined button standing on its own, never compact.

- A button inside a list item, a table row or a filter bar is compact, and a compact button keeps a target of at least 24 by 24 CSS pixels.

- A row whose controls can outgrow a phone's width wraps them as whole buttons rather than squeezing their labels.

- A destructive control in a row takes the same compact outlined button; its label, and its confirm step where it has one, guard it, not its colour.

- The site frame's own controls and a media player's controls are styled by their component and sit outside the tiers.

Trade-offs:

- A row of compact buttons carries more visual weight than a row of text controls.

- A destructive control is not marked by colour; the reader relies on its label, and on its confirm step where it has one.

Impact:

- The class baseline test refuses a retired control class if a template reintroduces it.

## 4.17 Spacing Rhythm

Decision:

Spacing comes from six role tokens, each with one job, applied by the shared components rather than by pages:

| Token | Value | Job |
|---|---|---|
| `--space-xs` | 4px | Inside one line or control: a label to its control, list item to list item, chip and icon gaps |
| `--space-sm` | 8px | Within a group: a card title to its metadata, buttons in a row |
| `--space-md` | 12px | Paragraph to paragraph; a heading to the content under it; a hero's own padding, top and bottom |
| `--space-lg` | 16px | Form field to form field; card to card; card padding on a phone |
| `--space-xl` | 24px | Between blocks inside a section (a table, a card grid, a form and what follows it); card padding on a wider screen |
| `--space-2xl` | 32px | Between sections; the hero to the first block; the last block to the footer |

Rationale:

- Left to each component, one job drifts to very different distances: section to section from 33 to 105 pixels, a heading to its content from 6 to 40, the last block to the footer from 40 to 92. A reader moving between pages meets a different density on each.

- Large gaps come from two components each adding their own margin where they meet. Spacing owned once, by the shared component, is what stops gaps adding up.

- Thirty-two pixels is the widest gap running layout needs; more leaves a phone screen reading as half empty, and less than four lets lines and controls touch.

- One role per distance makes choosing spacing a question about what the gap separates, not how big it should look, and a closed set is checkable by a machine.

Requirements:

- Every margin, padding and gap in the stylesheet is a spacing token, `0`, `auto`, or a percentage; a 1px border correction is the one raw length.

- No gap between two content blocks is zero, and none exceeds `--space-2xl`. The one exception is the hero: it has a fixed minimum height, so the banner keeps its size from section to section, and the space that height leaves around a short title is not a gap.

- Spacing is set once, on the shared component: the hero, section, section heading, card, form field, table wrapper, notice and footer. A page does not add its own margin or padding to adjust the rhythm, and template spacing classes are not a tuning tool; a gap that looks wrong is fixed in the shared component, for every page.

- Where two components meet, one of them owns the gap; their margins never stack.

- On a phone the two widest roles step down one: `--space-2xl` to `--space-xl`, and `--space-xl` to `--space-lg`.

Trade-offs:

- A page cannot be tuned by eye, and some pages tighten noticeably: section headings sit closer to their content, and the extra space above the footer goes.

Impact:

- The convention gate rejects a raw spacing length, so the rhythm stays closed without depending on review.

- The rendered-style check measures, on every page view at phone and desktop width, the gap between every pair of stacked blocks and the space inside every drawn box, and fails any that is zero, wider than the widest role, or between two roles.

## 4.18 Admin Lists Open on the Latest Data

Decision:

Every admin page that lists time-stamped rows opens on the latest data. With no dates chosen, a browse covers a default span that ends now (today included, so the newest row is always in it) and runs back a span set for the topic: the audit log the last 90 days, its monthly summary the last 12 months, payments the month to date, alarms the last 30 days, the email log the last 7 days. The span is filled into the page's From and To fields, so the reader sees what they are looking at. Results are sorted most recent first.

- A lookup is not a browse: a member's, an actor's or an entity's history, a payment found by reference or member, and a message found by recipient keep their whole span unless the reader narrows it.
- A page with no date inputs pages its whole history newest first rather than dropping older rows, so nothing becomes unreachable.
- A still-active alarm is shown above the window whatever its age.

Rationale:

- An unbounded default mixes this week's events into all of history, and a total over all history reads as current figures.
- A window that ends before now hides the row an administrator most often came to see.

Requirements:

- Three lists are worked or read in sequence and stay oldest first: open work-queue items, media awaiting storage removal, and the money history on one payment.
- A bare To date includes that whole day.

Impact:

- A new admin list or search follows this rule, with its span chosen for its topic.

## 4.19 Printable Documents

Decision:

A page meant for paper (a check-in roster, a results sheet, a division roster) is a PDF the server generates and the member downloads. A service builds a declarative document model (headings, paragraphs, key-value lists and tables with typed columns, a header row repeated on every page, group rows and write-in columns) from its own data, and one shared renderer turns the model into a PDF with an embedded font that covers Latin, Greek and Cyrillic names. A new printout is a service method returning a model; no page has its own PDF code.

Rationale:

- Organizers print rosters and sheets for use at the venue, and need the same layout and a predictable file name on every device, phones included, which browser printing does not give.
- A pure-JavaScript renderer fits the web container's memory budget, where a headless browser does not.
- Building from data rather than HTML keeps member-entered text out of any markup interpreter.

Trade-offs:

- One runtime dependency, `pdfmake`, kept current with the others.

Impact:

- Every printable output goes through the printable-document facility in `src/lib/`.

# 5. Back-End Services and Patterns

## 5.1 Node.js with TypeScript

Decision:

All application logic (controllers, services, adapters) is implemented in Node.js with TypeScript.

Rationale:

- Widely known stack with abundant documentation.

- TypeScript improves readability and code development (compile-time debugging).

Trade-offs:

- Requires a compilation step and some TS familiarity for contributors.

- Runtime is single-threaded per process; concurrency model relies on the event loop.

Impact:

- Repository includes TS configuration and build steps for both server and client.

- Adapters and services expose typed interfaces used by controllers and tests.

## 5.2 Express-based HTTP Controllers

Decision:

Express is the HTTP framework for routing, middleware, and request handling. Controllers are thin wrappers that delegate business logic to service-layer modules and rendering to Handlebars view templates.

Controllers own HTTP-layer concerns only: request body and query parsing, response-type selection (render, redirect, JSON), redirect dispatch, template invocation, and mapping service-layer outcomes to HTTP responses. Controllers do not own business rules, service-boundary decisions, page-model composition beyond trivial glue, or ad-hoc route-domain interpretation. Auth gating and tier enforcement live in middleware (see Authorization Middleware Pattern below), not in controllers; controllers on protected routes see only authenticated, tier-validated requests.

Rationale:

- Express is mainstream, well-documented, and already present in the Node + TypeScript stack. Introducing a second routing framework would create parallel routing concepts for no comparable gain.
- Routing, headers, and status codes are HTTP-layer concerns; service-layer code never touches `req` or `res`. The separation lets the service layer stay testable without an HTTP fixture.
- Thin controllers keep the service contracts and the page view contracts stable: a controller change does not ripple into either unless the underlying service contract or view contract changes.

Trade-offs:

- Express does not provide a DI container, validation framework, or built-in error-mapping pipeline; each is wired explicitly. The wiring lives in `src/middleware/*` and `src/lib/controllerErrors.ts`, both small.
- Thin-controller discipline must be maintained at review time. A controller that grows business logic produces a slow shift away from the property. Code review (and service-contract/JSDoc drift checks per the Code-primary Rule Home with Markdown Overview section) is the enforcement mechanism.

Impact:

- Routes are declared in `src/routes/*.ts` and map (method, path) to a controller function.
- Middleware composes at app-init time in `src/app.ts` in the following order: body parsing → cookie-parser → CSRF Origin pin (§3.3) → auth middleware (§3.2) → no-store on authenticated responses → controller.
- Controllers stay small and read top-to-bottom; complex page composition belongs in service-layer page-model builders, not in controllers.

Authorization Middleware Pattern:

Authorization runs as a chain of middleware functions after `authMiddleware` (§3.2) populates `req.user`. The chain on a protected route is:

1. `requireAuth` (`src/middleware/auth.ts`) checks `req.isAuthenticated`. If false on an HTML route, the middleware returns a 302 redirect to `/login?returnTo=<originalUrl>` so the browser user sees a login form rather than an opaque status code. A form post cannot be returned to, because after login the browser requests the address with a GET; an unauthenticated POST therefore returns to the page the form was on, taken from a same-site `Referer`, and with none, or one naming the post address itself, to the plain login page. A JSON API route returns 401 from the same gate.
2. `requireMember` (`src/middleware/auth.ts`) checks `req.isMember`, the membership authorization level that sits above authentication; an account is pending, holding a session but no member authorization, until its onboarding tasks are completed (`M_Complete_Onboarding_Wizard`). An unauthenticated request takes the same 302-to-login as `requireAuth`; a pending request is redirected 303 to the registrant's next outstanding wizard task. Every member-capability route carries this guard; bare `requireAuth` remains only on the wizard's own routes and the historical-record claim routes, because claiming is part of finishing onboarding. `req.isMember` is derived from the task rows on every request rather than carried in the session, so membership takes effect the moment the completing transition lands, with no re-login.
3. Tier middleware (e.g. `requireTier1Benefits`) checks `req.user`'s tier value, which the auth middleware sourced from the DB row on the current request. Insufficient tier returns 403 with a rendered tier-upsell page on an HTML route, or a JSON error on an API route.
4. Admin middleware (e.g. `requireAdmin`) checks `req.user.role`, derived from `members.is_admin`. Non-admin returns 403.

Defense in depth: every state-changing service method re-asserts the same authorization predicate against the DB row. A request that bypassed the middleware (a test-seam misuse, a future middleware regression) is still rejected at the service layer with the same outcome.

The `/login?returnTo=...` redirect from the authentication gate (`requireAuth`, and the unauthenticated branch of `requireMember`) is the one site that emits 302 by design. It is exempted from the explicit-303 rule below because it is a framework-level auth gate rather than a per-route response, and because the redirect applies uniformly to every method; the post-login flow returns the user to the originally-requested page (for a GET, the URL itself; for a form post, the form's page) via the `returnTo` parameter, validated through `isSafePath`. A page valid only for the single payment it shows (a payment's confirmation and cancellation pages, and the checkout page) is never a return target: its reference may have been dropped on the way, or belong to the member who signed out, so sign-in lands on the member's own page instead. Nor is the page a member logs out from, when it needs a login: they land on the home page.

HTTP Response Convention:

State-changing POST handlers follow Post-Redirect-Get: on success, the handler issues an explicit `303 See Other` to the GET URL that owns the resulting state. A repeated submit the server recognises takes the same 303 and message as the first (Every State-changing Action Is Safe to Submit Twice). Inline validation failures re-render the same form at 422 with submitted values preserved. Rate-limit responses re-render at 429 with a `Retry-After` header. Resource-not-found and anti-enumeration responses use 404. Authenticated-but-not-permitted responses use 403. Parser-level failures (malformed token, JSON-API field validation) use 400. Permanent URL canonicalization uses 301. A transient outage (database contention, a dependency down) uses 503 with a `Retry-After` header. A form that cannot open a checkout, because payments are paused or the payment provider does not answer, re-renders at 422 with the submitted values and the reason instead, because the site itself is working and the member's choices are kept. A profile save whose photo cannot be processed or stored, because the image worker is down or busy or photo storage does not answer, does the same and raises the operator alarm. So does a video link whose platform does not answer the check, without the alarm. The framework's implicit 302 default does not reach the wire: every redirect site sets its status explicitly, and the only 302 emitted anywhere is the auth-gate redirect described above.

| Code | Use |
|------|-----|
| 303 | POST → GET state-changing success. Always explicit. Also a temporary page-to-page redirect: a claimed history page to the member's profile, a pending account to its next onboarding step. |
| 422 | Inline form-validation re-render with submitted values preserved. |
| 429 | Rate-limit re-render with `Retry-After`. |
| 404 | Resource not found; anti-enumeration. |
| 403 | Authenticated but not permitted. |
| 400 | Parser-level errors (malformed token, JSON-API field validation). |
| 301 | Permanent canonical URL change. |
| 302 | Framework-level auth-gate redirect to `/login?returnTo=...` only. No other site emits 302. |
| 503 | Transient outage (database contention, a dependency down), with `Retry-After`. |

Services own action-result composition: each state-changing service method returns a discriminated-union result whose discriminant the controller switches on to map to a response code from the table above. Controllers do not branch on business outcomes; they map service-result discriminants to HTTP responses.

Transient post-submit state (one-shot banners, prominent cards, drift notices) is carried in the signed `footbag_flash` cookie (§3.3) consumed by the next matching-target GET, not in query parameters. The `FLASH_KIND` enumeration lives in `src/lib/flashCookie.ts`; each transient-notice surface adds a new kind to the enum rather than constructing an ad-hoc payload. The receiving GET reads the flash via `readFlash`, surfaces the banner through a view-model field, and calls `clearFlash` so the notice is consumed exactly once; the 60-second TTL is a backstop for the rare case where the receiving GET never lands (the user navigates away after the POST).

Controller contract (pedantic):

What controllers MAY do:

- Parse `req.body`, `req.query`, `req.params`, and middleware-populated fields (`req.user`, `req.isAuthenticated`).
- Validate input at the trust boundary via a schema validator (Zod or equivalent). Inline ad-hoc validation belongs in a schema or in a service-layer validator, not in controller bodies.
- Select response type (`res.render`, `res.redirect`, `res.status`, `res.json`, `res.send`) and set status codes.
- Set or clear cookies through the helpers in `src/lib/*Cookie.ts` (`issueSessionCookie`, `clearSessionCookie`, `writeFlash`, `clearFlash`). Controllers never call `res.cookie` or `res.clearCookie` directly.
- Switch on a service result's `kind` discriminant to map to a fixed HTTP response per the HTTP Response Convention table above. The switch is mechanical: one arm per kind, no nested business conditionals.
- Construct the URLs the response itself needs: redirect targets, and the `formAction` and `cancelHref` of a form the controller renders. The hrefs inside a page view model are composed by the page-shaping service that returns it, so the URL space is known in both layers and each owns the part it emits.
- Log database or service errors with safe context (query name, operation, correlation id; never raw PII).

What controllers MUST NOT do:

- Access `db`, `queries`, `db.prepare`, or `transaction` directly. Every database read or write is a service method call.
- Import adapter getters from `src/adapters/`. Adapters are wired by the service layer (see the Layered Architecture: Controllers, Services, Middleware, Adapters section). The only accepted exception is a documented lazy-resolution wrapper for an adapter whose getter throws at module-load time.
- Compose page-models beyond trivial glue. Trivial glue is: assigning the response's own URL fields (`formAction`, `cancelHref`, a redirect target) onto a service result, shallow-spreading a service result into a `PageViewModel<TContent>`, and selecting between N render variants on a single discriminant. An href a page displays comes from the builder, not from the controller. Anything else (iterating service rows through a per-row transform, deriving a label from a domain code, merging two service results, filtering tags or fields based on a domain rule) is page-model composition and belongs in the service or in a service-owned page-model builder.
- Mutate a service-returned view model based on auth state. When a page varies by viewer role, the controller passes viewer context into the service and the service returns the shaped response.
- Branch on domain fields of a service result. Controllers branch only on the `kind` discriminant. If a controller needs to choose between two render paths based on a non-`kind` field, the service is missing a discriminant.
- Duplicate middleware concerns. Auth-gating, tier-gating, CSRF, and origin-pin checks live in `src/middleware/` and are wired in the route definition. Controllers see only requests that passed those gates.
- Embed business-policy constants (tier durations, lockout windows, year cutoffs, taxonomy enums). These belong in the service that owns the policy.

Service action-result shape:

State-changing service methods return a discriminated union. The canonical arms and their HTTP mappings are:

| `kind`              | HTTP response | Payload (required)                                                                                 |
|---------------------|---------------|----------------------------------------------------------------------------------------------------|
| `advance`           | 303 to next   | `nextUrl: string` (next-task or success URL)                                                       |
| `retry_same`        | 303 to same   | optional `flash` payload (typed `FLASH_KIND`)                                                      |
| `own_repeat`        | 303 to next   | the same `nextUrl` and success message as the first submit's `advance`                                |
| `already_held`      | 303 to same   | informational `flash` payload: the state already held from another act                              |
| `validation_error`  | 422 re-render | `message: string`, typed-per-method `formState` carrying every field the template needs to re-render |
| `rate_limited`      | 429 re-render | `retryAfterSeconds: number`                                                                        |
| `conflict`          | 422 or 409    | `message: string`, optional typed `formState`                                                      |
| `not_found`         | 404           | (empty, or `reason: string` for log-only diagnostics)                                              |
| `forbidden`         | 403           | (empty, or `reason: string` for log-only diagnostics)                                              |

A repeat the method recognises returns `own_repeat` or `already_held`, never `conflict`. A decision sent for a work-queue item that has since closed is neither: it answers 404 with the closed item, showing how it was settled.

`validation_error.formState` is typed per method, never `unknown`. The controller renders the error response without a second service call; the service is the single source of the form-state payload.

A service method that surfaces only a subset of these arms declares its return type as a narrower union (e.g. `advance | validation_error` for a non-rate-limited mutation). Controllers exhaustively switch via a TypeScript `switch (result.kind)` with the compiler verifying every arm is handled.

Rationale for explicit 303:

`HTTP 302 Found` is specified loosely enough that several user agents replay the original POST method when the user hits back or refresh, which produces duplicate writes. `303 See Other`, defined in RFC 9110 §15.4.4, forces the follow-up request to use GET regardless of the original method. Setting `303` explicitly at every redirect site keeps the wire-level behaviour under codebase control rather than depending on the framework's implicit default and on whichever user agents happen to interpret `302` correctly.

Rationale for signed flash cookies over query-string notices:

A post-submit notice attached to the redirect URL (`?saved=create`, `?submitted=1`) survives in the URL bar after the redirect. The URL is then bookmarkable, shareable, indexable by crawlers, and copyable from browser history. Any of those paths produces a URL that displays the banner to viewers who never performed the action; confusing at best, a privacy leak of the originating account's activity at worst. Query-string flags also pollute CDN cache keys (each variant is a distinct cache entry), leak into the `Referer` header on outbound links, and persist in server access logs.

The signed flash cookie sidesteps all of that. It is HMAC-signed with `SESSION_SECRET` (a forged value fails the HMAC check, §3.3), scoped `HttpOnly` and `SameSite=Lax` (unreadable to scripts and unsendable cross-site), and expires after 60 seconds. No shared link, cache key, log line, or `Referer` header carries the notice.

Rationale for bounded redirect targets:

A redirect URL chosen from user-controlled input (a form field, a URL fragment, the `Referer` header) is an open-redirect primitive. An attacker hands the victim a link that begins on the trusted `footbag.org` domain and silently lands the victim on an attacker-controlled page; the victim's trust in the originating domain transfers across the redirect into a phishing or credential-harvesting flow. To prevent this, every redirect target the application emits is either a fixed server-owned path (for example, `/admin/curator/media` after a curator action) or a path the controller has explicitly validated through `isSafePath` (relative same-site path; rejects schemes, `//` prefix, backslashes, control characters). The surfaces that consume external input pass through `isSafePath` before redirecting: the auth-gate `/login?returnTo=...` (including the form page it takes from a posted form's `Referer`) and the post-logout `Referer` branch. No other controller constructs a redirect target from unvalidated input.

Alternatives considered:

Framework-default 302 for POST-success redirects. Rejected: 302's loose method semantics let some user agents replay the original POST on back or refresh, producing duplicate writes. 303 forces GET semantics on the follow-up at the spec level and removes the class of bug entirely. Mixing implicit 302 with explicit 303 across the codebase would also leave the wire-level behaviour dependent on which controllers got migrated and which did not.

Query-string transient notices (`?saved=create`, `?submitted=1`, `?resolved=<id>`). Rejected: a shared, bookmarked, crawled, or copy-pasted URL renders the banner for viewers who never performed the action. Query-string flags also pollute CDN cache keys, leak into the `Referer` header on outbound links, and persist in server access logs. The signed flash cookie carries the same notice with none of those leaks.

URL-fragment notice (`#saved=create`). Rejected: the fragment never reaches the server, so the server-rendered template cannot consume it; client-side rendering would be required, which conflicts with the JS-optional public surface (§4.2). The fragment is also unsigned, so any link could fabricate a banner.

Server-side flash queue (a session-bound DB table or in-memory map keyed by session id). Rejected: introduces per-session server-side state, defeating the JWT-as-session model (§3.2) which keeps no per-session table. The signed cookie carries the same one-shot semantics with no server state.

Unbounded `?returnTo` parameter (no `isSafePath` validation). Rejected: any attacker-chosen URL becomes a one-click redirect from a `footbag.org` page, which is a phishing primitive. `isSafePath` is the gate.

Mixed 302/303 (some redirects 302, some 303). Rejected: a reader cannot determine the wire behaviour without reading every controller, and a future regression that adds a new redirect would inherit Express's 302 default by accident. Setting 303 at every state-changing POST-success site and reserving 302 for the one framework-level auth-gate keeps the wire transparent and the default-failure mode loud.

Controllers emit raw service errors as HTTP responses. Rejected: would leak service-layer error class names, stack traces, or unbounded message strings into the response body. The discriminated-union result returned by each state-changing service method is the boundary that controllers map to a fixed table of HTTP responses; the service-layer error vocabulary stays inside the service layer.

Client-side toast (JavaScript) instead of a server-issued flash cookie. Rejected: conflicts with the JS-optional public surface (§4.2). A user with JavaScript disabled would not see the post-submit confirmation. The server-rendered banner driven by the flash cookie works without JavaScript.

Single status code for all error classes (e.g. 400 for every client error). Rejected: collapses signals an operator and a browser both consume. 422 vs. 400 distinguishes "your form is invalid; here it is with errors marked" from "your request shape is malformed"; 429 vs. 403 distinguishes "you are doing this too often, retry later" from "you may never do this"; 404 vs. 403 is the anti-enumeration choice for resources you must not learn the existence of. Collapsing any of these would either expose information (return 403 for a resource that should anti-enumerate) or degrade UX (return 400 when 422 would re-render with the user's input preserved).

## 5.3 Dedicated Adapters for External Services

Decision:

All communication with AWS services (S3, SES, SNS, Parameter Store, CloudFront), Stripe, and other external systems is encapsulated in dedicated adapter modules. Services never call SDKs directly.

Rationale:

- Centralizes error handling, retries, logging, and configuration.

- Makes it possible to stub or mock external services in dev and tests.

Trade-offs:

- Additional indirection and boilerplate when compared to calling SDKs directly.

- Adapter boundaries must be maintained consistently over time.

Impact:

- There is a clear "adapter" layer in the codebase; any new external integration must add an adapter.

- Service-level tests can mock adapters; integration tests validate adapter + SDK behavior end-to-end.

- The adapter set covers: JWT signing (§3.5), secrets resolution (§3.6), ballot encryption (§3.7), email send (§5.4), notification-feed polling (the queues carrying bounce, complaint and alarm notifications), media storage, image processing (§6.8), video transcoding, payments (§6.1), Safe Browsing URL screening, CAPTCHA verification, and outbound HTTP reachability. Each adapter defines one interface; dev and test use an in-process stub, a local backend, or an injected double, while staging and production use the live AWS or third-party backend (image processing and video transcoding instead call the in-cluster worker in every environment). Four backends differ by intent: SES email send, CAPTCHA verification and payments stay stubbed on staging and go live in production only (§5.6, and for payments the arming switch); outbound HTTP reachability has a disabled backend for deployments that opt out of all outbound probes from the validation path.

- Adapters fail fast at boot when a required environment variable is absent, so a misconfigured deployment cannot start in a half-wired state. Adapter contract parity is verified per the Adapter contract parity for security-sensitive paths section.

## 5.4 Outbox Pattern for Emails

Decision:

The platform sends all transactional and bulk email via AWS SES using an Outbox pattern, as two streams with separate sending reputations.

Rationale:

- Outbox pattern decouples user-facing flows from SES latency and transient failures.

- A small set of explicit MailingList and MailingListSubscription entities provides a clear, query-friendly model while staying lightweight and simple.

- Security-critical and governance-critical flows such as account verification, password reset, and election communications rely on reliable email delivery with retries and auditability, which the Outbox pattern provides.

- Transactional and bulk mail carry opposite risk. A transactional message is one member and one action they took, and non-delivery of a password reset locks a person out of their account. A bulk message goes to hundreds of addresses at once and is where complaints and hard bounces originate. On a shared sending reputation the second degrades the first, and SES reputation is slow to rebuild, so the two are separated before the first staged bulk send.

- Member-controlled subscription preferences, stored via MailingListSubscription and projected into Member.subscriptions, provide transparency and control.

- SES bounce and complaint handling keeps email lists clean automatically by updating MailingListSubscription records.

- Simple metrics and alarms provide operational visibility without heavy analytics infrastructure.

- The first bulk send to the migrated member list is rate-limited and staged, never
  issued as a single blast. Every recipient is a registered or claimed account whose
  address passed verification, so freshness is not the risk; the risk is that this is
  a cold sending identity with no reputation history to spend, and a full-volume first
  send from one risks a bounce or complaint spike. SES scores both against the
  account's sending reputation, which is slow to rebuild and degrades every later
  transactional message. Sending in bounded batches, with the bounce and complaint
  rates observed between batches and the send halted if they climb, keeps a
  bad-address problem operational rather than reputational.

Trade-offs:

- Requires running a separate worker process and monitoring its health.

- Two sending streams mean two reputations to watch rather than one, and a deliverability question now starts with which stream the message rode.

- Transport security to the receiving server is opportunistic, not required. Both configuration sets leave the SES TLS policy at its default, so SES negotiates STARTTLS where the receiving server offers it and delivers in the clear where it does not. Requiring it was considered and declined: a required policy bounces mail to any member whose provider cannot negotiate TLS, and the transactional stream is the one carrying password-reset and email-verification links, so the failure mode is a member locked out of their own account and unable to request another link. Against a general membership on whatever mail providers they happen to use, that is both likelier and worse than the interception it would prevent.
- Email delivery is not instantaneous; there can be a delay due to polling and retries.

- No advanced email marketing features like A/B testing, detailed open/click tracking, or sophisticated segmentation.

- Mailing list counts are computed by aggregating MailingListSubscription records rather than stored denormalized in MailingList; this keeps the model simple but requires scan-based aggregation for some admin views.

Impact:

- Subscription email is modeled with lightweight MailingList and MailingListSubscription entities: MailingList defines each subscription category (for example, newsletter, board-announcements), and MailingListSubscription records each member’s status (subscribed, unsubscribed, bounced, complained) for a list. << V2 SCOPE >> On a group-backed list those statuses record deliverability rather than membership, membership being the group's roster.

- Member.subscriptions is a simple projection of a member’s current MailingListSubscription slugs, used mainly by the profile UI.

- Bounce and complaint notifications update MailingListSubscription records (and, indirectly, Member.subscriptions), and simple metrics and alarms are maintained for delivery health.

- We intentionally avoid marketing automation and analytics tooling.

- Every outbound email is sent through one email service that resolves a registered template, renders it, and stamps the template's `template_key` onto the outbox row, so each message records its email type and every email uses a registered template.

- Email templates are logic-less plain text stored in the database (`email_templates`), one template per distinct message: a template carries `{token}` merge fields but no conditional syntax, and an email type whose wording genuinely branches (a payment receipt's succeeded and failed forms, a join and a leave notice) is registered as separate variant template keys, with code selecting the key and computing every merge value. A template's existence, merge fields, and send site are code; only its wording, enabled flag, and PII classification are administrator-editable (`A_Manage_Email_Templates`). Template content follows the Curator Content Source of Truth model: committed JSON sidecars under `/curated/email_templates/` seed `email_templates` before go-live, and the persistent production database is the sole source after.

- Each registered template carries a PII classification, a property of the template rather than of the individual message, that records how private its content is. An administrator may read a sent message as the recipient received it, and each opening is audit-logged (`A_View_System_Health`). A token-bearing body is never shown, because it holds a live credential token; its template is shown with example data instead.

- Every outbound message, single or bulk, is enqueued through one path that takes an **audience**: one address, one member, a mailing list, or an event's confirmed participants, and in v2 a group's roster. The path resolves the audience to recipients and writes one outbox row each. Everything that must hold for every message is applied there and only there: the mailbox suppression gate, the verified-and-deliverable filter, the stream, the broadcast archive row, and the unsubscribe headers. The audience is a value rather than a row or a method per shape, so a further audience later is one more resolver behind the same contract, and no second send mechanism exists to drift from the first.

- A mailing list declares where its recipients come from, `subscription` or `group`. << V2 SCOPE >> A group-backed list resolves to the group's current roster when the send fans out, so the roster stays the single record of membership and nothing mirrors it into subscription rows; subscription rows on such a list carry deliverability state only, and a member leaves the group rather than unsubscribing from the list. An event-participant send is keyed to its event rather than given a mailing list of its own: the broadcast archive already requires an event reference for that kind of send, and a list row per event would be one nobody can subscribe to, needing to be filtered out of every member and admin list surface.

- Outbound mail runs as two streams, each with its own SES configuration set, which is where SES keeps reputation metrics and event destinations. The stream is decided by the audience and written on the outbox row at enqueue: bulk for an event's confirmed participants, a mailing list members may manage, and in v2 a group's roster, and equally a one-member send belonging to a manageable list, such as a subscription-governed reminder a sweep delivers one member at a time; transactional otherwise, including a list members cannot manage such as the administrators' alerts. `CommunicationService` reads the stored stream when it hands a claimed row to the SES adapter, and the adapter names the set on the send. Each environment provisions both sets in its own Terraform, named for the environment, and the runtime learns their names from configuration. A runtime with no set names configured sends without one, which leaves both streams on the account default. Bounce and complaint feedback is identity-scoped and unaffected by the split; what the split changes is which reputation an event is counted against.

- Bulk mail to a subscription-backed list that members are allowed to manage carries `List-Unsubscribe` and `List-Unsubscribe-Post`, so the recipient's mail client offers its own one-click unsubscribe control, which major receivers expect of a bulk sender. This sits with the link policy below rather than against it: the affordance lives in the envelope, where the mail client renders it as its own control, and the body still carries no clickable link. SES attaches no custom headers to its simple send call, so a message carrying them goes out as raw MIME while transactional mail keeps the simple call. The URL carries a signed token naming one member and one list and nothing else, verified before any write; it is stateless because the control must keep working for as long as the message survives, and a stored token per recipient per send would multiply the outbox by every send ever made. The endpoint answers identically to a valid, tampered, or absent token, so it cannot be used to probe membership, and firing it twice changes nothing the second time.

- Transactional mail, mail to a list members cannot manage, event-participant mail, and in v2 group mail carry no unsubscribe headers, for the reasons `M_Unsubscribe_One_Click` gives. For lists the condition read is the `is_member_manageable` flag, which already means "members may self-subscribe and unsubscribe". The standing instructional text that event-participant mail, and in v2 group mail, carry instead is part of the message template rather than something a sender types, so it cannot be omitted or reworded per send.

- One drain pass fills with pending transactional rows first and gives bulk only the remainder, itself capped, so a bulk run paces itself and can never delay a password reset behind it; the two streams already carry the right value on every row. The priority is absolute rather than weighted, which means bulk mail can be starved for as long as transactional mail fills every pass, with no ageing and no reserved floor. That is accepted: the two carry opposite risk, a delayed newsletter costs nothing a member notices, and a delayed password reset locks somebody out. The sustained rate needed to starve bulk indefinitely is the whole pass limit every interval, which cutover day could plausibly reach for a while; a broadcast begun then simply waits, and the admin health page shows the bulk backlog and the reason it is not moving. Between passes the recent bounce and complaint rates are read and the bulk stream stops while either is at or above threshold, transactional mail continuing throughout. The sent row carries the provider's identifier for the message and the feedback notification names the same value, so a bounce is recorded against the send that produced it as well as against the address. The halt is judged on a windowed rate all the same: the right denominator for a per-batch rate is its own decision, taken against the data rather than ahead of it, and the windowed rate is judged only once a floor of messages has actually been sent.

- Controllers only enqueue outbox entries; they never call SES directly.

- Services enqueue emails by creating outbox entities with recipient, subject, body, status. The background worker scans for pending entries on a system-wide configurable interval (default: every 30 seconds; configuration key `outbox_poll_interval_seconds`). After successful send via SES, it updates entry status. After failure, the worker classifies the error: provider throttling or quota exhaustion defers the entry with a delay without consuming a retry attempt (pressure is not a verdict on the email); an ambiguous outcome — an error that leaves delivery unknowable, such as a timeout mid-call — moves the entry to `manual_review` for an admin decision, because SES sends carry no idempotency token and an automatic retry could deliver the same email twice; SES's own refusal of the message moves the entry straight to dead_letter, since resending the same message earns the same refusal; any other failure increments retryCount and defers the entry with exponential backoff, each delay randomly shortened by up to half so that entries failing together do not retry together. Maximum retries are controlled by the system-wide configuration value outbox_max_retry_attempts (not a per-row outbox override field); when retryCount reaches the configured limit, the worker moves the entry to dead_letter for admin review. An entry stranded mid-send by a crashed worker likewise moves to `manual_review` rather than silently retrying, its outcome being equally unknowable.

- The member's subscription controls are rendered from the MailingList rows flagged member-manageable rather than from a fixed list, and a change writes MailingListSubscription and keeps the Member.subscriptions projection in sync.

- Bounce and complaint notifications update MailingListSubscription records (status, bounce/complaint fields) and any global member email status as needed, and the projection in Member.subscriptions is updated accordingly so future sends skip problematic addresses. One-to-one mail honors the same fact at the outbox enqueue: a best-effort send whose target address is a member's current notification mailbox with a non-ok email status is suppressed, so a bounced or complained mailbox never receives routine mail again. Strict security sends (password reset, verification, account-change confirmations, and the account-exists and barred-registration notices) bypass the suppression gate: they are rare, each answers an act on the account's own address, and refusing them would either strand the member or let an anti-enumeration surface answer differently for a bounced address. The bypass costs no sending reputation: the provider's account-level suppression list drops a send to a listed address without counting it toward the bounce or complaint rate. SES bounce and complaint notifications are published to an SNS topic and read from an SQS queue that the background worker polls; the platform exposes no endpoint for them. The read is authorized by the host's runtime IAM role, so the feed carries no shared secret and nothing about it reaches a proxy log. The worker rejects any message whose publishing topic is not the one configured for the feed, which is what remains worth asserting once the transport itself is authenticated: it establishes that the message belongs to this feed rather than to another subscription onto the same queue. A message the platform fails to record is left on the queue and delivered again; the queue's own dead-letter policy is what stops one the platform can never handle from blocking the rest, and the dead-letter queue is alarmed, because a notification sitting there is one that never reached the member's record. A queue rather than a pushed endpoint because an undelivered push is discarded once its retry window closes, and the notification most worth having is the one that arrived while the platform was down.

- Bounce state transitions: hard bounces (SES permanent-failure type) mark the member's address `bounced` and pause every list the member was subscribed to, so nothing but strict mail is sent to it. Soft bounces (SES transient-failure type) are ignored: they self-heal, and the provider's own account-level suppression list already stops sending to an address that keeps failing, so the platform keeps no per-address soft-bounce count. Complaints mark the address and pause all lists immediately, except a `not-spam` feedback type, which reports the opposite and is ignored. Neither mark is permanent, and neither shuts off the account. The way back is always the member's own act on their own address: a bounced member asks to resume mail from their email-preferences screen and opens a verification link sent to the same address, which clears the bounce and turns back on the lists it paused; a member who reported spam turns a mailing back on, which withdraws the report and resumes that list alone, every other paused list waiting for its own choice. The provider's account-level suppression list drops every send to a listed address, strict mail included, so each of these acts first takes that one address off the provider's list through the runtime role's single lift permission; a provider failure there changes nothing on the platform side. A member who cannot log in cannot ask, so an administrator may lift the provider's block and send them the ordinary password reset link; the mark stays until the member completes the reset, which clears a bounce, or withdraws the spam report. The `suppressed` state is reserved for an explicit administrator block, written by neither the feedback path nor any member action and lifted by no member action.

- Bounce and complaint idempotency: inbound SNS messages carry a `messageId`; the feed handler claims processed `messageId` values in a `ses_events` table with `messageId` as primary key, inside the same transaction as the status write. A redelivery leaves the record exactly as it stands. This is not an optimisation: the queue promises at-least-once delivery, so the same notification arriving twice is ordinary rather than exceptional. Parallel to the `stripe_events` idempotency in §6.1. The same row records the provider's identifier for the original message and the outbox row it resolved to, which is what lets a bounce name the send that produced it; resolving to nothing is ordinary, because the per-recipient outbox copy ages out on the outbox retention window while the notification record keeps the identifier after it.

- Alerting: bounce rate at or above `bounce_rate_alarm_threshold_per_10k` and complaint rate at or above `complaint_rate_alarm_threshold_per_10k` (both in the user stories' configurable parameters, in ten-thousandths of messages sent) stop the bulk stream at the drain. The CloudWatch alarms under Monitoring and Alerting are a parallel signal on the provider's own account-level reputation metrics, with their own fixed thresholds; changing these values moves the drain halt and not those alarms.

- Member soft-delete and the outbox: new outbox entries are not enqueued for a soft-deleted member, with one exception: the message confirming the deletion itself, enqueued in the same transaction as the soft delete and addressed to the verified address read before it, because it is what tells the member what has happened and it is the last mail they receive. Queued entries addressed to them at the time of soft-delete are moved to `dead_letter` with reason `recipient_soft_deleted`.
- Deceased members receive no mail: new outbox entries are not enqueued for a member marked deceased, and entries queued for them when they are marked are moved to `dead_letter` with reason `recipient_deceased`. Like the soft-delete rule, this is applied on the single enqueue path, so it holds for every audience.

- On PII purge (grace period expiry or explicit purge): `MailingListSubscription` rows are hard-deleted along with other member PII.

- Email records are inserted into the outbox table within the same transaction as the business operation that triggers the email. This guarantees that if the transaction commits, the email is queued; if the transaction rolls back, neither the event nor the email record exists.

- Outbox body scrub (APP-019): security-sensitive emails (account verification, password reset, bounced-address recovery, voting receipt tokens) carry single-use tokens in the body text. After successful send of one of these, the worker MUST set `outbox_emails.body_text = NULL` so the raw token does not persist in the live DB or in DB backups beyond the moment of delivery. The schema column is nullable specifically to support this scrub. Subject lines never contain tokens by design, so they are preserved. Every other delivered message keeps its body until its row is deleted under `outbox_retention_days` or the recipient's account is erased, so an administrator can read what the member received.

- Link policy (anti-phishing): the platform's email teaches members good practice, because phishing is so common. No email the platform writes contains a link to anywhere outside footbag.org. Ordinary member mail carries no link: it names the action and gives precise log-in-and-navigate instructions. Mail to organizers about their event, mail to administrators and the Treasurer about work they owe, and the notice that a member's announcement was approved, may link to the page on footbag.org; beside the link it says in plain English that the reader need not click it: if worried about security, they can log in to footbag.org and go to the page, and it explains how to get there. A link without those instructions appears only in an email-verification flow, where the link itself is the proof of mailbox control (account verification, password reset and bounced-address recovery); the verification link verifies when opened, and the password-reset link opens the form whose button performs the reset (Every GET Is Read-only). The one-click unsubscribe URL is not a body link: it lives in the `List-Unsubscribe` headers, which the mail client renders as its own control, so the reader is never taught to click a link in the message. Relationship and nudge emails such as co-leader invitations and the admin contact-members prompt route the recipient to the standing on-site affordance by instruction, never by embedded link.

## 5.5 Canonical Email Addresses

Decision:

The platform uses a small, enumerated set of `@footbag.org` addresses with distinct, non-overlapping purposes. All platform code, documentation, and terraform configuration references these canonical addresses. New email addresses are added to this list before they are introduced into the codebase.

Outbound platform mail is sent by AWS SES (see the Outbox Pattern for Emails section); mail a person sends from a Workspace-hosted address goes out through Google Workspace. Inbound receive for all role addresses is handled by Google Workspace, which delivers or forwards each address per its configured mailbox or alias. SES is not used for inbound ingestion. `ifpa.footbag.org`, the legacy IFPA list domain, is held in the same Workspace as a secondary domain so that the legacy addresses the IFPA secretary keeps continue as aliases on these groups; it carries no canonical address and no accounts, and nothing sends from it.

| Address | Purpose | Direction | Used by |
|---|---|---|---|
| `admin@footbag.org` | Legal, administrative, privacy, copyright, and trademark contact for visitors and the public, and for legal notices from anyone; members use the in-platform request flow. Also one of the five certificate-validation addresses below | Receives | `/legal` page (Privacy, Terms, Copyright sections); operator of record contact |
| `administrator@footbag.org`, `hostmaster@footbag.org`, `postmaster@footbag.org` | Three of the four further addresses the certificate authority accepts as proof of control over the domain, alongside `admin@`. `administrator@` and `hostmaster@` are aliases on the `admin@` group; `postmaster@`, a name Google reserves from use as a group alias, is a group of its own whose only members are the IFPA secretary and the primary maintainer. None carries a correspondence role of its own. They are bound by the certificate-validation delivery rule under Requirements. A request for a name beginning `www` is proved at this apex set (§6.13) | Receives | No platform code; held so that no one else holds them |
| `webmaster@footbag.org` | The fourth further certificate-validation address. The primary maintainer is the site's webmaster, so this address is an alias on the primary maintainer's own account and is read there, inside Workspace. It is bound by the certificate-validation delivery rule under Requirements | Receives | No platform code; held so that no one else holds them |
| `announce@footbag.org` | IFPA community announce list. A Tier 2+ member composes via the web form (not by emailing the address), another administrator approves it, and the platform distributes via SES under this address, because a message to the community comes from the community's own address rather than from a robot. It is a sending identity only: nobody reads it, and it is provisioned as a group with no members, restricted so that only members may post and so that a non-member message is rejected rather than held or archived, which makes a reply bounce immediately rather than land in a mailbox nobody reads. The rejection is the design's promise to the sender, so it is confirmed by a real message from outside rather than assumed from the empty membership. It is never given a reader and costs no Workspace seat. The platform never ingests inbound mail for this address | Sends (platform) | `BroadcastService.approveAnnouncement` (`M_Send_Announce_Email`) |
| `directors@footbag.org` | IFPA Board of Directors contact for governance, board inquiries, and director correspondence | Receives | New at the apex: the legacy Board list was the address of the same name on the IFPA subdomain, which may continue as an alias on this group |
| `dmarc-reports@footbag.org` | DMARC aggregate-report mailbox: receives the daily machine-readable XML each mail provider sends about messages claiming to be from the domain | Receives | The `rua` destination in the `_dmarc.footbag.org` record; the evidence SPF and DMARC policy tightening depends on |
| `ifpa-treasurer@footbag.org` | IFPA treasurer contact for donation, sponsorship, and other financial correspondence; recipient of the platform's periodic reconciliation digest | Receives | Carried over from the legacy site as an apex alias; published donations contact on the legacy site; `PaymentReconciliationService` addresses the digest here, so the mailbox must be read before the first digest is due |
| `noreply@footbag.org` | Transactional sender (account verification, password reset, receipts, system notifications); never monitored, never a reply target. The address in force is the `ses_sender_identity` Terraform output, never a value written down | Sends | `CommunicationService.processSendQueue` via SES |
| `ops-alert@footbag.org` | Operational alarm recipient (system health, backup failures, worker errors, SES bounce/complaint thresholds) | Receives | Terraform alarms (CloudWatch), `OperationsPlatformService` alarm flows |
| `queue-finance@footbag.org`, `queue-membership@footbag.org`, `queue-platform@footbag.org`, `queue-sanctioning@footbag.org`, `queue-freestyle@footbag.org`, `queue-moderation@footbag.org` | Work-queue topic addresses: each receives the daily digest of its topic's open, unclaimed routine items once that topic's routing switch is on. Each is a Workspace group whose members are administrators, so a handover is a membership change in Workspace and the platform is unchanged; it is kept apart from the treasurer and sanctioning correspondence addresses, which carry mail from outside the platform | Receives | Work-queue topic digest (Admin Work-Queue Task Types) |
| `sanctioning@footbag.org` | Correspondence about event sanctioning. Organizers apply in the platform rather than by mail, so this address carries questions and follow-up, not applications. Inbound mail goes to a role-defined group: at minimum the IFPA Sanctioning Director (or the Board member in charge of sanctioning), the CEO and the CTO; it is not a certificate-validation address, so it may take members outside the Workspace. The platform's own sanctioning notification does not pass through this address: a sanction request is a work-queue item, and reaches the Sanctioning Director, an administrator, through the work queue's own email | Receives | Carried over from the legacy site as an apex alias, replacing the sanctioning committee's former working contact on the IFPA subdomain, which may continue as an alias on this group. IFPA's published sanctioning guidelines (`/ifpa/sanctioning-guidelines`) name this address for questions; the old rulebook's sanctioning-requirements chapter, which instructed organizers to apply by mail, is not published |

Rationale:

- A single canonical list prevents drift between code, docs, and terraform. A future maintainer or handover to IFPA can find every address in one place.
- Splitting receiving addresses by purpose (admin, announce, ops-alert) allows selective filtering, forwarding, and escalation without comingling legal inquiries with ops alerts or community mail.
- Platform mail carries no reply path at all: transactional messages, role correspondence and community announcements alike are sent without one, and a reply to any of them is rejected rather than delivered. A rejection tells the sender at once that nobody was listening, which is better than accepting a message into a mailbox no one reads. A member who holds an account reaches an administrator through the in-platform request flow; anyone else uses the contact address published on the legal page.
- Privacy and legal requests (GDPR export, CCPA deletion, copyright inquiries, trademark questions) are consolidated under `admin@footbag.org`; the `/legal` page surfaces this address in all three sections.
- The certificate-validation addresses are a credential, not only a mailbox. Approval mail for certificate requests is rejected at the Workspace, while `admin@`'s readers receive its other correspondence where they already read mail, and the platform's own certificates are proved by DNS, so the rejection blocks nothing the platform uses.

Requirements:

- Each canonical address is a first-class address of `footbag.org` in the Workspace that serves it: it is what a member sees in the From line, and it is the address Calendar invitations and sharing notices are sent from. A Workspace secondary domain satisfies this, because it provisions accounts whose own address is at that domain. A domain alias does not, because an alias routes to an account whose identity stays on another domain, so the From line and the Calendar sender remain that other domain. Which of the two the tenant holds is therefore the requirement, not whether `footbag.org` is the tenant's primary domain. The tenant's own prefix domain is temporary: every account and group is renamed onto `footbag.org`, `footbag.org` becomes the primary domain, and the prefix domain is removed. No canonical address waits on that change.
- The five certificate-validation addresses (`admin@`, `administrator@`, `hostmaster@`, `postmaster@`, `webmaster@`) never deliver a certificate-approval message outside IFPA's Google Workspace. Whoever reads mail sent to one of them can obtain a publicly trusted certificate for any name under `footbag.org`, at issuance and again at every renewal, because the authority accepts a click on the link it mails there as proof of control. `admin@` is a group that may take members outside the Workspace, so its readers receive its mail in the mail app they already use; a Workspace content-compliance rule on all five addresses therefore rejects any message carrying the authority's approval link host or approval subject before it is delivered, and it is proven to stop a copy reaching an outside member before any outside member is added, and again from outside after the apex mail records move. The other four addresses take no outside delivery of any kind. The rule stays until at least 2028-03-15, from when no authority may prove control by mail to these addresses.
- Outbound email uses an SES domain identity (not a single verified address) with DKIM signing enabled, an SPF record published for the sending domain, and a DMARC policy aligned with the sending identity that reaches at least `quarantine` through the staged rollout, which publishes monitor-only first and tightens once the aggregate reports run clean. Bounce and complaint handling consume SES feedback notifications.
- The application's IAM grant to SES names the specific actions the application uses (`ses:SendEmail`, `ses:SendRawEmail`), never `ses:*`, and bounds them through a `ses:FromAddress` condition rather than through the resource ARN. The condition enumerates every address the platform may send as: the environment's own sending identity, and the address of any mailing list carrying its own sender, which today means the community announce list. The enumeration replaces the default rather than extending it, so an address left out of it is refused at the send, and the apply refuses a set that omits either. The condition carries the bound because the resource cannot: once domain authentication is enabled the identity becomes the whole domain, at which point a resource-scoped grant would authorise sending as any address at it. The Configuration Set used for sending is named explicitly in the policy.

Trade-offs:

- Alias and mailbox configuration is managed in Google Workspace (one rule per receive address rather than one catch-all). Where a role address needs collaborative shared-inbox workflows, Google Workspace provides a hosted mailbox without changing the canonical list.
- Requires discipline in code review to avoid introducing new addresses without updating this list.

Impact:

- `admin@footbag.org` is named in the `/legal` page Privacy, Terms, and Copyright sections as the legal/administrative contact.
- `announce@footbag.org` is documented in `docs/USER_STORIES.md` (`M_Send_Announce_Email`, Tier 2 benefits).
- Google Workspace is configured with one mailbox or forwarding rule per receive address (`admin@`, `directors@`, `dmarc-reports@`, `ifpa-treasurer@`, `ops-alert@`, `sanctioning@`, the six work-queue area groups `queue-finance@`, `queue-membership@`, `queue-platform@`, `queue-sanctioning@`, `queue-freestyle@` and `queue-moderation@`, and any personal mailboxes kept from the legacy site by exception, which the private operations reference lists with their alias routing), and with the four further certificate-validation addresses: `administrator@` and `hostmaster@` as aliases on the `admin@` group, `postmaster@` as a group of its own, and `webmaster@` as an alias on the primary maintainer's own account. `announce@` and `noreply@` are not among them: both are sending identities, provisioned as groups with no members so replies are rejected. `directors@` is new, while `ifpa-treasurer@`, `sanctioning@` and any personal mailboxes kept are carried over from the legacy site; all must be live on Google before the apex mail records point at Google, since that is the moment mail stops reaching the legacy host. `dmarc-reports@` is live before the DMARC record publishes, since reports sent to an address that does not exist are discarded and the tightening evidence is lost. The five validation addresses are live from the moment the apex mail records point at Google, and stay held for as long as certificates renew, because the authority re-solicits them at every renewal.
- Keeping the report mailbox on this domain avoids the external-destination authorization record a receiving domain must publish before it may accept another domain's DMARC reports.
- Any additional address (e.g., `privacy@`, `legal@`, `support@`, `info@`) must be justified against this list and added here before it is introduced. The default is to route new purposes to `admin@footbag.org` unless volume or scope warrants a split.
- Handover to IFPA: ownership of these addresses transfers as part of the operational handover; the addresses themselves and their purposes do not change.

## 5.6 Dev and Staging Email Preview

Decision:

Email-gated member-login pages render an in-page preview card of the
captured mail whenever the email adapter is the stub (SES_ADAPTER=stub:
dev, staging, and a production email side still dark under its arming
switch). The live adapter, which only an armed production runs,
renders no card, and those pages show the standard 'check your email'
copy. One shared service (simulatedEmailService.getEmailPreview()) and
one Handlebars partial (simulated-email-card) produce the card on every
such page, newest first, with an empty state when nothing has been captured, and
GET /dev/outbox is the catch-all viewer for captured notifications
that have no host page. What the card shows and how a tester uses it
is in docs/TESTING.md, "Seeing captured email".

Rationale:

- Paid testers and maintainers exercise email-gated flows
  (registration verification, password reset, verify-resend) on both
  dev and staging. An in-page card at
  the exact page where the flow says "check your email" lets the
  tester click the captured link immediately, without inbox delivery
  and without navigating away from the flow.
- Engaging paid testers through real inbox delivery would put test
  traffic against the production domain's sender reputation, since the
  environments share one AWS account and one sender identity. The
  in-page card avoids that entirely.
- The §5.4 scrub of a token-bearing outbox_emails.body_text stays
  immediate and mandatory in all environments. Dev and staging
  previews read from the in-memory StubSesAdapter buffer, not from
  outbox_emails, preserving the body-scrub contract via the in-memory
  adapter pattern.
- Stub on staging keeps deliverability testing out of the application
  path. Real-email deliverability is reserved for single-purpose
  tools (mail-tester.com, GlockApps, Litmus) against a canonical
  sending address, and for controlled production-dogfooding rollouts.
- Production is the only environment with live SES delivery. The
  first real send happens in production with a controlled rollout,
  not during paid-tester walkthrough on staging.

Requirements:

- The card renders only when sesAdapter === 'stub'. Anti-enumeration
  response identity is a production property, verified with the stub
  card's adapter gate off.
- The card is scoped to the flow the visitor is completing through the
  existing session/flow scoping mechanism (for example, the
  flash-carried address on registration).
- GET /dev/outbox merges the web process's captured buffer with the
  worker's.
- Dev and staging previews read from the StubSesAdapter in-memory
  buffer, not from outbox_emails. This preserves the §5.4 body-text
  scrub contract: the scrub operates on the DB row, while adapter
  memory is scrub-exempt and holds the original content for the
  lifetime of the process.
- The email arming flag selects the production mandate: armed
  production boot refuses SES_ADAPTER=stub, dark production boot
  refuses SES_ADAPTER=live. Non-production boot refuses
  SES_ADAPTER=live.

Trade-offs:

- Real-email deliverability is not exercised on staging. Acceptable:
  deliverability testing is a separate, single-purpose activity using
  dedicated tools against a canonical sending address; bouncing test
  emails against the production domain risks sender reputation.
- Two SES adapters today (stub and live). Adding a third adapter
  value for SMTP-capture sinks (e.g., a Mailtrap-style adapter) is
  the future upgrade path if staging requires real-SMTP-shape
  rehearsal without inbox pollution. Production stays on live.
- An in-app preview card rather than an external mail catcher
  (MailHog, Mailpit, Mailtrap) keeps local setup zero-dependency. The
  SMTP-capture adapter expansion is the way to add an external test
  inbox if it becomes valuable.

Impact:

- Staging Docker compose and scripts/verify-host-env.sh set
  SES_ADAPTER=stub; non-stub on staging fails boot.
- Production derives SES_ADAPTER from the email arming flag at deploy
  (armed selects live, dark selects stub); a flag/adapter mismatch
  fails boot.
- The in-page preview card on email-gated landing pages serves as
  the captured-email surface for dev, staging, and dark production.
- Future email categories (payment receipts,
  event registration confirmations, donation acknowledgements)
  inherit the card on dev and staging at zero plumbing cost.

## 5.7 Adapter contract parity for security-sensitive paths

Decision:

Stub and live adapters honor contract parity for security-sensitive
code paths. Stub adapters that synthesize signed payloads (Stripe
webhooks, JWT, any HMAC-signed inbound event) sign their synthetic
payloads with a deterministic literal constant, and the same
verifier that production runs against the live secret validates them
against the stub constant. Stub signing literals are permanent test
infrastructure and live co-located with the stub adapter that uses
them (e.g. STUB_WEBHOOK_SECRET in src/adapters/paymentAdapter.ts),
never in the dev-bootstrap subtree, and are never
shared with any production secret value. They ship in the production
image but are refused at boot, not excluded from it. Because the
literal is committed source, it covers only environments whose
endpoint is unreachable: a deployment that exposes a stub-signed
endpoint supplies its own generated secret instead, and the literal
is the fallback rather than the value.

Rationale:

- Stub adapters that bypass signature verification leave the
  verification code path dark in every test. Refactors, middleware-
  order changes, and library upgrades that silently break verification
  fail loudly in production on the first real webhook delivery, not
  in tests.
- Signature handling is the most expensive class of webhook bug to
  debug in production: it produces silent rejections, intermittent
  failures depending on event order, and signature errors that
  surface as 400 responses to the external sender (Stripe retries
  indefinitely until the error class is fixed).
- Using a deterministic stub literal that the same verifier validates
  means the verification middleware is exercised by every integration
  test and every manual stub click-through. Bypass branches are
  eliminated by construction.
- Stub signing literals follow the §1.14 single-source containment
  pattern. Unlike the dev-bootstrap and testkit subtrees, which are
  excluded from the production image at build time, the signed-stub
  parity infrastructure ships in the production image; its production
  containment is a boot-time refusal of stub-prefixed secrets.
- Contract parity scopes narrowly to security-sensitive paths
  (signing, verification, authn). Other adapter contract surfaces
  (request shape, response shape, error mapping) follow the standard
  mock-or-stub pattern at the integration-test layer.

Requirements:

- Stub adapters that synthesize signed payloads sign with a
  deterministic literal constant matching the verifier's expected
  scheme (e.g., HMAC-SHA256 with t=<ts>,v1=<hex> for Stripe webhooks).
- The same verifier code path runs in stub and live modes; the
  adapter selection determines which secret is used, not whether
  verification runs.
- Stub signing secret literals live co-located with their stub
  adapter under single-source containment, regression-tested for
  non-leakage.
- Stub secrets are deterministic for in-test reproducibility but
  production-equivalent in cryptographic shape (length, encoding,
  algorithm compatibility).
- A tamper-and-reject integration test for each signed-payload type
  asserts the verifier rejects a payload with a mutated signature.

Trade-offs:

- Stub adapter implementations carry signing logic that production
  live adapters do not need (live adapters receive pre-signed
  payloads from the external service). Acceptable: the signing logic
  is small and isolated to the stub adapter.
- Stub signing literals are permanent and therefore not part of the
  cutover-audit surface; the prod-refusal guard, not the cutover
  audit, is what keeps them out of production use.

Impact:

- New stub adapters (current: payment; future webhook-receiving
  integrations such as Stripe Connect, Slack, GitHub) implement
  signing as part of the stub contract, not as a test-only
  afterthought.
- The signature-verification middleware is exercised by every
  relevant integration test, surfacing regressions in test runs
  rather than in production.
- Test patterns receive the stub-signed header rather than placeholder
  strings on signed-payload inputs.

## 5.8 Arming Switches

Decision:

Four arming switches exist, each reading 'armed' or 'dark', each owned by Terraform as an SSM parameter under the environment's app prefix, and each derived by the deploy into the adapter selector it governs (armed selects live, dark selects stub), never hand-edited. They fall into two groups that behave differently below production.

Two govern a real-world side effect: EMAIL_SEND_ARMED for outbound email and PAYMENTS_ARMED for payments. A dark side runs its stub adapter, exactly like staging: registration, verification links, password reset, purchases, and donations all work end to end, with mail captured in the in-page simulated-email card and checkout completing against the in-process Stripe simulation, and nothing leaves the platform. On production the card shows only the mail sent to the address that browser itself just registered. An armed side requires the live adapter with every strict configuration check. Both are seeded dark in production and are inert below it, where the non-production stub mandates apply whatever the switch says, because money and mail must not leave a lower environment.

Two govern a protective check on member-submitted links: URL_SCREENING_ARMED for Safe Browsing lookups and REACHABILITY_ARMED for outbound reachability probes. Screening or probing a submitted link has no real-world side effect to withhold from a lower environment, and staging is where the live path is exercised before members reach it, so these bite in every deployed environment and the deploy derives their selectors on every host rather than on production alone. Screening is seeded dark in production until its API key is in Parameter Store, because an armed environment with no key fails every URL-bearing form; reachability is seeded armed, which is its protective direction and needs no credential.

Arming any switch is a tfvars change, a terraform apply, and a deploy, sequenced before real members arrive; SSM parameter history is the audit trail. All three actions belong to one interactive script rather than to an operator's memory, for every switch and in both directions: the failure this guards is a sequence that loses a step under pressure, leaving a values file that says one thing and a running host that does another, and that half-applied state is invisible from either end. Nothing about it is specific to which switch was being moved, so no switch is exempt.

What differs per switch is the precondition, and the two groups differ in kind rather than in degree. A side-effect switch depends on a provider-side fact: for payments, whether the Stripe webhook endpoint is enabled before arming and disabled before disarming. Given an operator profile, the script reads that fact from Stripe itself and refuses on anything else; without one, its gate is a typed confirmation that the operator has settled it. A protection switch going armed depends on something the script can read for itself, so it reads it: arming screening classifies the API key parameter and refuses on a placeholder, an empty value or an unreadable one, because arming without a usable key is not a partial success but an outage in which every URL-bearing form rejects valid input. A check that cannot be defeated by a distracted confirmation is the stronger gate, which puts the protection switches above the side-effect ones rather than below them. Disarming a protection switch is gated too, for the opposite reason: it breaks nothing and shows nothing, so the confirmation and the parameter history are the only evidence it was meant.

Rationale:

- Dark production is deliberately staging-like: the whole platform is clickable and testable at its unpublished address before any real-world side effect is possible, with no parallel test code path.

- Deriving the adapters from the switches at deploy means the host can never disagree with the declared arming state; the config loader refuses a flag/adapter mismatch at boot as the fail-fast backstop, not the mechanism.

- Whatever "sent" or "purchased" while dark is a stub-consumed test artifact, never delivered later; the final pre-launch data load wipes stub-era records. Arming needs no outbox pause and no service gate.

- The two protective checks are switches rather than declared constants because falling back to the stub is a legitimate operational choice: an upstream service failing every lookup breaks link submission outright, since a failed check refuses rather than allowing. A constant would make that fallback a code change during an incident.

Requirements:

- All four switches are mandatory-explicit in production-hardened boots. The two side-effect switches are inert below production, where the non-production stub mandates apply regardless of the switch values; the two protective switches decide in every deployed environment.

- A dark payment side carries its own generated stub webhook signing secret, as staging does, so the committed stub constant never signs a reachable endpoint.

- The simulated-email card follows the stub adapter, so a dark production renders it after registration, for the address that browser just registered. A dark production never renders it on the forgot-password or verification-resend pages, because there the address is only what a visitor typed, not one they have shown they control. A dark production drains its outbox into the stub exactly as staging does, so a sent row keeps its recipient, subject, status and body, except a body carrying a live token, which the send clears. A notification with no host page is therefore seen while dark only as that outbox row: the production image strips the dev testkit, so the catch-all dev outbox viewer exists only below production.

Trade-offs:

- Arming is a deploy-shaped change (tfvars + apply + deploy), deliberately slower than a runtime toggle; the runtime kill switches (payments_paused, email_outbox_paused, bulk_send_paused) remain the fast levers for incidents after arming. All three are operator levers, set by script rather than from the browser: the application reads them and has no write path to any of them. Payments is `scripts/payments-pause.sh`; the outbound-mail lever and the bulk-only lever are its siblings, taking the same arguments and writing the same way. The third exists because the other two are too blunt for a bulk send going wrong: stopping the whole outbox to stop a newsletter strands everyone waiting on a verification link, so the bulk switch holds only the bulk stream and leaves transactional mail flowing. It is distinct from the automatic feedback halt, which stops the same stream on a bounce or complaint spike and clears itself when the rates fall back; a decision somebody made is cleared only by somebody. Each pause and resume appends to the append-only configuration table with its reason, so the switch carries its own history.

Impact:

- Both deploy paths sync all four switches on every deploy and refuse to proceed when a parameter is missing.

- The key-match guard admits a test-mode Stripe key in production only while the production-live marker reads exactly "false"; any other marker value, a missing marker, or an unreadable parameter store refuses it.

## 5.9 Member Action Sources

Decision:

Member obligations are derived when a page is drawn, never stored. Each domain that can be waiting on a member implements one source role, returning the items it holds for that member. An aggregating service asks every source and hands back one ordered collection that both the member's action block and the cross-page banner read. Nothing is published, queued, or persisted on the dashboard's behalf.

Rationale:

- Several obligations are dates passing or absences rather than occurrences. Active Player status lapsing, a vote closing, and routine music missing before its deadline have nothing to announce, so a push design would need a scheduled sweep to manufacture events out of the same reads a page draw already performs.

- A stored notification is a second truth standing beside the real record, and every way an obligation can end would need its own delete: a payment collected, a vote closed, a message answered, a tier upgraded. A derived item cannot go stale and clears when the record changes, with no dismissal step.

- Only the domain raising an obligation knows its deadline and what makes it urgent, so urgency is decided at the source rather than by a central policy edited for every new producer.

- The block and the banner present the same obligations at different densities, so one item shape and one ordered collection serve both, and a source needs no knowledge of which surfaces exist.

Requirements:

- The source role is a single method: given a member, return the items held for them at that moment. Implementations live in the domain that owns the obligation, never beside the aggregator.

- An item carries kind, urgency, headline, an optional non-private detail line, its options, and an optional deadline. It carries no free-form body, so private content cannot reach either surface.

- Urgency is one of two values and is chosen through named construction rather than by assigning a value, so the rule has one home.

- An option is either navigation or a submitted action, fixed when it is built, so no template decides it.

- The collection orders itself on construction, urgent first, then soonest deadline, then source order, and answers whether it is empty and whether anything urgent is held. Ordering and grouping live nowhere else.

- The aggregating service holds no SQL and assigns no urgency; each source reads through its own domain's service.

- A source whose obligation can be declined records that decline in its own domain, so the item stops being returned. The dashboard holds no dismissal state of its own.

- The banner renders from the site layout, driven by a request-scoped value.

Trade-offs:

- Every source runs on each authenticated page draw, because the banner must know whether anything urgent is held. If that cost grows, the answer is to remember the result for the life of a request, not to begin storing notifications.

- The page a member lands on at login depends on every source, so a slow or failing source degrades it.

- Urgency decided per domain has no central arbiter, so two domains can weigh comparable obligations differently.

Alternatives considered:

Publishing obligations onto a stored notification list. Rejected: it doubles the truth about every obligation, needs a delete path for each of the many ways one can end, and still needs a scheduled sweep for the producers that have no event to publish in the first place.

Routing the banner through the page hero's optional notice field. Rejected: that field is per-page state scoped to the hero, so a member-wide obligation would sit inside each page's own hero and collide with any page setting a notice of its own.

Impact:

- A new obligation is one class implementing one role inside the owning domain, plus one line where the sources are composed. Nothing central changes.

- An obligation that can be declined cannot ship until its own domain can record the decline.

- The site layout gains one banner slot, and the hero notice field stays per-page state.

## 5.10 Admin Work-Queue Task Types

Decision:

Every admin work-queue task type is declared in one table in the application: its display label, its kind (Team Alert, which notifies every administrator the moment it is raised, Someone Is Waiting or Housekeeping), its what, why and what-to-do text, the entity types a row of that type may point at, how its evidence renders, and the ordered actions an administrator may take on it. Each action carries its own wording, its note, its decision vocabulary, any further fields, the audit event the queue writes for it, and whether the member is told. Each item's page renders one skeleton and one loop over the declared actions. The enqueue path asserts that a declaration exists before it writes the row.

Rationale:

- Modelling a task type as membership of a hardcoded family spreads it across a predicate, a boolean on the view model, and a branch in the template. Adding a type then means editing all three, and missing one produces a card an administrator can read and never close. The cost is not hypothetical: an item saying a member paid for a tier they already held, which is real money owed back, is exactly the kind that goes unactionable that way.

- The failure is silent by construction. Nothing is missing at compile time and the card still renders, so only a person opening that exact card would find it. Asserting the declaration at enqueue turns it into a refusal to create the row, and a test reading every enqueued task-type literal in the source turns it into a failure before anything is deployed.

- One vocabulary per action makes crossing two decision sets impossible rather than forbidden by a comment, which is what a pair of parallel validators amounted to.

- An administrator who learns one card can work every type. That is what keeps a queue holding a dozen unrelated matters usable by volunteers who visit it occasionally.

Requirements:

- A task type with no declaration cannot be enqueued.

- Every declaration carries at least one action, and a test holds all of them to it.

- An action's own decision vocabulary is the only vocabulary its decision is validated against.

- Where the queue writes the audit row, the action names the event; where another service owns the write, the action names none and that service keeps its own.

- Adding a task type is one entry in the table and needs no template change.

- Every declaration names its routing topic (finance, membership, platform, sanctioning, freestyle, moderation) or none, and a test holds every entry to it. Each topic has one accountable owner, an administrator recorded in the database and changed by any administrator with an audit row, and a fixed queue address in the canonical address list. Ownership orients an item and never restricts who may act on it.

- A topic's digest to its queue address is off until a configuration switch turns it on, and then replaces the administrators' own digests for that topic's items, so each item is emailed once: with every switch off, the queue sends exactly what it sends without topics. A bounce or complaint on a queue address switches that topic off and alerts every administrator, because the platform cannot see which recipient inside the address failed.

## 5.11 Every GET Is Read-only

Decision:

A GET or HEAD request changes no stored state. It inserts, updates or deletes no row, spends no single-use token, enqueues no email, calls no provider to change anything, and starts no session. Reading a page records nothing about the read. Work that would otherwise run when a page is read runs in the state-changing request that causes it, or behind an explicit button that posts. The exceptions, listed with their reasons under Requirements, are the email-verification link, which verifies the address and starts the session when it is opened, and the development and staging testkit shortcuts, which never run in production.

Rationale:

- Requests the member never made arrive as GETs. Mail link scanners, common in corporate and Microsoft mailboxes, open every link in a message before the member does; browsers prefetch links; crawlers follow them; a reopened tab or a history entry replays them. A GET that writes lets any of these change data or spend a link meant for the member.
- HTTP defines GET as a safe method: the client neither requests nor is responsible for any change. The CSRF defence (CSRF Protection via SameSite Cookies and Origin Pinning) rests on the same discipline, because a cross-site image or link can trigger only a GET, and the Origin pin guards only state-changing methods.
- Reads are not recorded. A record of who viewed the audit log, the Official IFPA Roster or a member-search result serves no reader, alarm or report, and the IFPA governing documents ask for none, while keeping one would put a write on the most-read pages. Member search is protected by its rate limit, and a rate-limit hit is an application-log warning.
- A near-absolute rule is mechanically checkable: a test can assert that the database is unchanged around every GET, apart from the named exceptions under Requirements.

Requirements:

- No GET handler, and no service method it calls, writes to the database, spends a token, enqueues an outbox row, or calls a provider to change state. Renewing the visitor's own session cookie near expiry, clearing the one-shot flash cookie, and in-memory rate-limit counters change no stored state and are allowed.
- No GET writes an audit row; `audit_entries` records changes only.
- Exceptions. These are the only GETs that change stored state, each for the reason given:
  - The email-verification link (`GET /verify?t=<token>`) spends its token, verifies the address, clears a bounce and starts the session when opened. Reason: a link in an email can only make a GET, and verification is one click, the experience members expect from every site. Opening a link that already verified the account reports the first outcome and starts no session; an unknown or expired token changes nothing. Password reset keeps the read-only shape: the link opens the form, and the form's POST spends the token.
  - The development and staging testkit routes that issue a session or build an account (`/dev/switch`, `/dev/login`, `/dev/build-claim`) take `?as=` and write a session and an audit row. Reason: the persona listing and every test client reach them as plain links. They are never mounted in production and are stripped from its image.
- State that depends on time or on other rows is derived when read, never written by the read. A pending upload job past its `expires_at` reads as abandoned. The onboarding checklist rows are created in the email-verification transaction, and each task row completes in the transaction that saves its answer, while the effects beyond the member's own account are written in the one transaction that answers the last task. The payment cancel page only reads; the next purchase POST reuses or releases the member's open checkout.
- Work an administrator triggers is a button: the club-cleanup rules are applied by an "Apply the rules" POST on the cleanup queue, recorded with that administrator as the actor.
- The personal data export is an owner-only `GET /members/:memberKey/download` that builds the export and returns it in the same response, with no token, link or email.
- An in-process crawl reads SQLite's commit counter from a second connection around every GET it issues, and fails on any committed write outside the exceptions above. A write a rehearsal rolls back commits nothing and does not count. A route-table check fails for any GET route the crawl does not reach and that has no no-write test of its own.

Trade-offs:

- A mail link scanner that opens a verification link before the member does spends it, and the member's own click then shows the already-verified answer and asks them to log in. Accepted: one-click verification is the experience members expect, and the scanner can only verify an address it was delivered to.
- Nobody can later say which organizer viewed the roster or which administrator read the audit log. Accepted: no one reviews such records, and the IFPA governing documents ask for none.
- Club-cleanup demotions take effect when an administrator applies them, not when the queue is opened, so an unapplied queue shows demotions still pending.
- On staging, which serves the testkit on the public internet, a link scanner or a cross-site link can mint a persona session or build an account through the exempt routes. Accepted: they never reach production.

## 5.12 Every State-changing Action Is Safe to Submit Twice

Decision:

Every state-changing request is safe to submit twice. The shared submit guard and Post-Redirect-Get stop the everyday repeats: the guard disables a form's buttons after the first press, and a 303 to a GET means a refresh never re-sends a form. Beyond that, the server recognises a repeat and reports the first outcome, with no error and no repeated side effect, wherever a repeat reaches it without the user deliberately sending the form again, and wherever a repeat would do harm: an email link, which mail scanners and clients open more than once; a checkout or payment start; and an outward send such as an announcement or broadcast. Everywhere else, a member's own account, identity, club and preference changes included, the submit guard and Post-Redirect-Get are the protection, and a deliberate re-post may show an error, provided no email, charge, grant or account is repeated. Each service method on the covered paths checks, inside its transaction and before acting, whether the state its action would create already holds, and reports that instead of acting again. Administrators are trusted power users: a deliberate re-post of an administrator button (pressing Back and clicking again, or a second tab) may show an error or record a harmless duplicate entry, provided no email, charge, grant or account is repeated.

Rationale:

- Post-Redirect-Get (Express-based HTTP Controllers) stops a browser refresh from re-posting, but not a second tab, a back-button re-post, a network retry or a re-opened link. Those repeats reach the server however carefully the page is built.
- A member who submits twice did nothing wrong. An error on the repeat tells them their action failed when it succeeded, and a repeated side effect (a second email, a second checkout, a second grant) is a real defect.
- Checking for the result rather than for the request needs no new table and no hidden key on every form: the action's own natural identity and the actor's own audit row already answer whether it happened.
- The client-side submit guard, which disables a form's buttons after the first press, removes most double clicks but cannot be the guarantee where it matters: the site works without JavaScript, and the back button, a second tab and an email link bypass it.
- Administrators work deliberately on a small, trusted surface. Teaching every administrator button to recognise a deliberate re-post costs code and tests across dozens of actions for a difference in a message's tone, so it is not required.
- The same reasoning holds for a member's own changes. The harm worth preventing is a repeated email, charge, grant or account, and the covered paths are where those happen; recognising a deliberate re-post on every other member action costs code and tests for a difference in a message's tone.

Requirements:

- A state-changing service method on a path this decision covers runs in this order: validate, check whether the result already holds, rate limit, act. It returns one of four results: it happened; this actor's own act already happened; the state already held from another act; or a refusal.
- The controller maps the result through one shared helper to a 303 and a flash message. The actor's own repeat shows the same success message as the first submit; a state that already held from another act takes the informational tone; a refusal takes the refusal tone.
- This actor's own act is proven by their own audit row for it, and only while that act is the one standing: when another actor has since reversed or redone it, the repeat is not this actor's own. An act that writes no audit row of its own is proven by the record it leaves (a work-queue item's parked-by or resolved-by column). A repeat reports what the first submit actually left, read from the record of it, never re-derived from current state. A repeated delete or close of something that was never this actor's stays a plain 404, so a repeat leaks nothing about records the actor cannot see.
- A create matches on its natural identity (the same owner, name and content), so a repeated create returns the row the first one made.
- Audit rows, outbox rows and rate-limit slots are spent only when something changed. An outbox idempotency key is deterministic for the act, never carrying a timestamp. Registration, password-reset requests and verify-resend requests keep counting every request against their rate limits, as anti-enumeration requires.
- A spent email-link token whose use already did its job shows a success page and starts no session ("Your email is verified. Log in to continue." / "Your password has been reset. Log in with your new password."). For a password reset that is a submit carrying the password the link set; any other submit on a spent reset link gets the generic invalid page. An unknown or expired token keeps the generic invalid page.
- On register the captcha is checked first. A repeat carrying a spent captcha token gets the normal re-challenge, and once it passes, the repeat is recognised and reports the first outcome. On password reset the repeat is recognised before the captcha, because a re-post carries the captcha token its first submit spent. That check compares a submitted password with the stored one, so it counts against a rate limit before it runs and gives the attempt back only for a repeat; a spent link is never a free way to test guesses.
- A sweep over the live route table fails for any state-changing route on a covered path (an email link, a checkout or payment start, an outward send) with neither a submitted-twice test nor a named exemption. Each test asserts the same redirect and message as the first submit and unchanged counts of domain rows, audit rows, outbox rows and rate-limit slots. A route on a covered path that cannot meet this carries a named exemption with its reason beside the sweep.

Trade-offs:

- Every state-changing method on a covered path carries an explicit already-holds check, which is more code than relying on a unique constraint and an error. Accepted: the constraint stays as the backstop, and the check is what turns a repeat into the right message.
- Telling the actor's own repeat apart from another person's act relies on the audit trail, or on a record of who acted that the action leaves; an action that writes neither can only report "already held", never "you already did this".

## 5.13 Background Jobs

Decision:

Every clock-driven job inside the application is declared in one job registry: its story ID, its cadence, its missed-run grace, how long its run rows are kept, and the function that does the work. The worker runs one scheduler over that registry. Every five minutes it runs, in order, each job that is due: a daily job is due when it has no successful run in the current UTC day, an interval job when its last success is older than its cadence. Each job runs through one run recorder, which writes the job's `system_job_runs` row, and each runs in its own error boundary, so one failing job never stops the others. Every tick the worker writes one heartbeat log line naming the jobs that are overdue, and one alarm reads it. Jobs outside the application (the host backup timer, the host snapshots, storage lifecycle rules, cross-region replication) are designed under Backup and Recovery and watched by their own alarms; they are catalogued with the in-app jobs in the background-jobs document.

Rationale:

- A job declared as data is the pattern of the established schedulers (Kubernetes CronJob, Oban, Solid Queue): one list is the single place a job is added, and the worker, the overdue check, the admin health page and the tests all read the same list, so none of them can miss a job.
- Running what is due on a short tick, rather than sleeping a day from the end of the last pass, makes a missed run self-healing: after a restart or an outage the next tick runs every job that fell behind, as systemd's persistent timers and Kubernetes' starting deadline do.
- A job that stops running produces no error to alarm on. The dead-man's-switch pattern (Healthchecks.io, Cronitor, CloudWatch's missing-data-as-breaching) alarms on the absence of a success signal instead. The heartbeat is judged outside the worker, so the same alarm catches an overdue job and a worker that has died.
- One alarm across all jobs, with the overdue jobs named in the heartbeat line and on the admin health page, keeps the alarm set small for a volunteer operator without hiding which job is late.
- A date-driven action (a reminder a set number of days before an expiry) is level-triggered: each pass sends what is due and not yet recorded as sent. An action keyed on one exact day is lost whenever that day's pass does not run.
- No scheduling library fits a single host on SQLite; the registry is a small amount of application code over the existing run table.

Requirements:

- A clock-driven job runs only from the registry. Each entry names the job by its story ID, and a test fails when a registry job has no catalogue row or story in the background-jobs document, or a catalogue row names no registry or host job.
- On development and staging the test harness may run any registry job on demand at the current time, through its registry entry and the same run recorder, so a persona or a story check reaches a job's outcome without waiting for its schedule. Such a run does only what the scheduler's next due tick would do and is stamped at the time it ran; production cannot reach it.
- Cadence ships with the application and changes by deploy, except where a story makes a job's interval an administrator setting (the two digests); the registry reads that setting from the configuration store. Business thresholds a job reads (reminder offsets, retention and grace periods) stay in the configuration store.
- A failed attempt is retried no sooner than an hour after it started, or after the job's own cadence when that is shorter, so a failing job does not repeat its provider calls and its error alarm on every tick.
- Every run writes its `system_job_runs` row: started, then succeeded with the job's result, or failed with the error. That row is the job's trail; a job writes audit rows only for the records it changes, never about its own run. A run left marked running past its job's stale threshold is closed as aborted.
- Run rows are pruned by the registry's retention for each job, always keeping the job's last success. The nightly payment reconciliation keeps its rows for the payment-record retention period, because its row is the report the Financial Reports view reads back; the media-lease reap keeps 30 days; every other job keeps 400 days.
- A job is overdue when its last success is older than its cadence plus its grace, two hours for a daily job and three ticks for an interval job. A job that has never succeeded is overdue once the worker has been up longer than that.
- The heartbeat line is written at warn every tick, carrying the overdue count and the overdue job names. Its alarm fires when the count stays above zero, or the line stops arriving, across three consecutive five-minute periods, so a normal restart never trips it.
- A job failure logs at error, which raises the application error alarm.
- A job still running after ten minutes is left to finish in the background while the pass moves on, logged at error, so one hung provider call cannot hold every later job; the limit sits inside the missed-run alarm's fifteen-minute window.
- Date-driven actions send what is due and not yet in their sent ledger, only the most urgent offset when several have passed, and never after the date they warn of.
- The email outbox drain and the notification-feed poll are continuous pollers, not scheduled jobs: they keep their own loops and are watched by the outbox-backlog alarm, the unread-feed alarm on the bounce and complaint queue, the dead-letter alarms on both notification queues, and the heartbeat alarm, which a dead worker stops.

Trade-offs:

- The heartbeat writes about 288 warn lines a day. Accepted: it is the signal that the scheduler is alive, and production keeps only warn and above.
- Jobs run one after another in the worker process, so a long job delays the next. Accepted: every job is short at this scale, and running in sequence keeps SQLite to one writer.
- An intentionally stopped host trips the missed-run alarm. Accepted: a stopped host is worth knowing about.

Impact:

- Adding a job is one registry entry, one catalogue row and one story.
- The admin health page shows each job's overdue state from the same registry.
- The missed-run alarm is declared in Terraform beside the application error alarm.

# 6. External Services and Integrations

## 6.1 Stripe Payments

Decision:

Stripe handles all credit card processing with separate Live/Test API keys per environment. IFPA acts as intermediary: platform collects event registration payments, holds funds, distributes to organizers post-event, or earlier by arrangement with the IFPA Treasurer. No Stripe Connect automated payouts.

Rationale:

- Offloads PCI compliance to Stripe (no card data touches our systems).

- Stripe test mode enables end-to-end payment testing without moving
  real money; dev and staging use the stub adapter, and the config
  loader refuses the live payment SDK outside production.

- Manual distribution provides IFPA oversight and reconciliation capability.

- This integration is required in order to process membership dues, event registrations, and donations.

The platform uses two distinct Stripe payment models:

- One-time payments (membership dues, event registrations, one-time donations): Implemented via Stripe Checkout in payment mode. State transitions are keyed by payment_intent_id. Checkout offers card-backed payment methods only, pinned in the request rather than left to the Stripe Dashboard: fulfilment is keyed to the payment intent's settlement event, so a method that settles days after the buyer completes the checkout has no representable outcome here and would leave the payment pending indefinitely with reconciliation agreeing, since both sides read the same unsettled status. Accepting delayed-settlement methods is a later decision that would require fulfilling on the checkout-session events instead. Checkout sessions are also created with an explicit expiry of an hour or two rather than Stripe's day-long default, and the member's next purchase attempt for the same tier returns to their open checkout, while any other purchase releases it: the platform asks the provider to expire the old session and, on the provider's confirmation that it expired, closes the pending row exactly as the checkout.session.expired webhook would, so the webhook that follows finds nothing to do; a session the provider reports completed was paid for and stands. Deleting an account or marking its owner deceased closes every checkout they left open the same way, a yearly gift's row closing by its expiry webhook. The cancel page only reads (Every GET Is Read-only), because the buyer may never reach it and nothing important may depend on it. The enforced state machine is: pending → succeeded on payment_intent.succeeded; pending → canceled on checkout.session.expired; succeeded → refunded on charge.refunded once the whole charge has been returned (a partial refund is audit-logged and leaves the status as it is). A declined attempt does not move the record: while the checkout session is open the buyer may present another card, so payment_intent.payment_failed records the attempt on the transition ledger and leaves the payment pending. Recording the decline as terminal would make the success that follows it unapplicable under the monotonic machine, charging a member who never receives what they paid for. A refund the provider then cannot return to the card, or reverses (refund.failed, or refund.updated carrying a failed or canceled status), cannot move the row back: it is recorded on the payment's money history and raised as an administrator work item, and the money is returned another way at the provider.

- Recurring annual donations: Implemented via Stripe Subscriptions. The platform creates or reuses a Stripe Customer object for each member (stripeCustomerId stored on the member record) and creates a yearly Stripe Subscription via Stripe Checkout in subscription mode. The platform does not manage the billing schedule or retries. Stripe owns the annual renewal cycle, dunning configuration, and retry logic. The local record is written as incomplete when checkout opens, and its state transitions are then driven entirely by incoming webhooks: active or past_due, as Stripe reports, on customer.subscription.created; canceled on checkout.session.expired when the checkout was never completed; amount and lifecycle changes mirrored on customer.subscription.updated; a new payment record created on invoice.paid or invoice.payment_succeeded, whichever arrives first for a settlement (the provider raises both, and only invoice.paid reports an invoice marked paid out of band), the second booking nothing; the payment intent that settled the invoice recorded on that payment record from invoice_payment.paid, the only event naming it, so a refund of the charge, which carries only its intent, is matched to the record it reverses; local status set to past_due on invoice.payment_failed; local status set to canceled on customer.subscription.deleted. A cancellation takes effect at the end of the paid period, except that a gift whose latest charge failed, and any gift whose account is being deleted, is ended at the provider at once, because the provider would otherwise go on retrying the charge after the donor was told they would not be charged again. A subscription already recorded as canceled absorbs no further update, because applying one would leave the row carrying a cancellation time while claiming to be live. The Stripe Billing dunning schedule (number of retries, intervals) is configured by a System Administrator in the Stripe Dashboard and is not replicated in application configuration. The end-of-dunning action is not similarly free. Stripe offers three outcomes once retries are exhausted — cancel the subscription, mark it unpaid, or leave it past due — and only cancellation emits customer.subscription.deleted, which is the sole event that moves a local subscription to its terminal state. Under either other outcome the provider stops attempting payment while the local row stays past_due indefinitely: the member's action-dashboard item, which tells them the provider will try again, never clears, and reconciliation raises nothing because both unpaid and past_due map to local past_due and the two sides therefore agree. The Dashboard must be configured to cancel. The subscription linkage on an invoice is read from the invoice's parent subscription details, not from a top-level field, and the Stripe API version is pinned explicitly in the payment adapter with the webhook endpoint's version kept equal to it; payload shapes are version-specific and an unpinned SDK can reshape them under working code.

Payment recurrence is derived from Stripe subscription linkage, not duplicated on individual payment rows. payments identifies recurring-donation charges via recurring_subscription_id and joins to the subscription tables for current subscription lifecycle state. The schema intentionally does not duplicate subscription recurrence fields (for example recurrence type/active/start state) on each payment row to avoid drift between payment records and subscription state.  

- The platform never initiates a refund: no code path asks the provider for one. A refund issued at the provider, from the Stripe Dashboard, is recorded from its webhook so the local books match the provider's. The refund policy members see is in the user stories' Global Behaviors.

- Every price is set in US dollars and sent to Stripe in US dollars. Both checkout models ask for Stripe's Adaptive Pricing in the request rather than relying on the account setting, so the buyer chooses on Stripe's page between US dollars and the one local currency Stripe selects for them; where Stripe offers none, the checkout is in US dollars. Stripe sets the rate, charges its conversion fee to the buyer and bears the exchange risk, so the platform holds no rates and no price in any other currency. Stripe's objects stay in the price currency, so reconciliation, refunds, disputes and reports compare like with like. A one-time payment's settlement event also names the amount and currency the buyer was charged, which is stored on the payment as charged_amount and charged_currency in the transaction that settles it. The invoice event that books a yearly donation charge does not name them, so those charges state the US dollar amount and that it is converted if another currency was chosen.

- Money moving outside a payment's own lifecycle is recorded rather than applied. Card disputes through every stage the provider reports (charge.dispute.created, charge.dispute.updated, charge.dispute.closed, charge.dispute.funds_withdrawn, charge.dispute.funds_reinstated) and rejected payouts to the organization bank account (payout.failed) are decided provider-side: dispute evidence is submitted and ruled on at Stripe, and a rejected payout is repaired in the account details. Each writes an audit entry carrying every identifier needed to find the case at the provider and leaves the local payment at the status it earned; every stage other than an evidence update also raises an administrator work-queue item, so money leaving the account and money coming back are both put in front of someone. The audit entry and the work item are written in the same transaction as the event's idempotency claim, so a failure between them cannot leave a claimed event with no record. Recording them is what makes them visible: a disputed charge's payment intent still reads succeeded, so the nightly reconciliation pass compares clean and a chargeback would otherwise pass unseen.

- The webhook endpoint subscribes to exactly the event types the dispatcher handles, and that set is declared in the payment service beside the handlers themselves, so the subscription and the handling cannot drift apart. Operator procedure reads the set from there rather than from prose. An endpoint missing a subscribed type fails silently: nothing errors and the event simply never arrives.

- Every donation is a gift to IFPA. The platform designates no gift to a fund, prefills nothing in the donor's comment, and keeps no fund balance. A comment may name a purpose the donor cares about; it is recorded with the payment and is permanent like any comment, and whether and how IFPA honors that earmark is IFPA's accounting, done from the payment records.

- Stripe webhook idempotency is enforced by tracking processed event IDs in a stripe_events table with event_id as primary key. When webhooks arrive, the handler first checks if the event_id already exists. If found, the handler returns 200 immediately without reprocessing, preventing duplicate tier upgrades, duplicate payment records, and duplicate refund processing. For one-time payments: in one DB transaction, claim the event_id in stripe_events (INSERT OR IGNORE) and load/update the local payment by payment_intent_id under a monotonic state machine; a claim finding the id already present is a no-op duplicate. The claim shares the mutation's transaction, so a processing failure rolls it back and Stripe's redelivery re-runs cleanly. A signature failure returns 400 with no state; a recoverable processing failure returns 400 so Stripe retries; processed, duplicate, and unhandled-type events return 200. Record last_stripe_event_created to ignore older events. Subscription and invoice events follow the same claim-inside-the-transaction rule: in one DB transaction, claim the event_id, load and update the local donation subscription record by stripeSubscriptionId, and process the event type, so a processing failure rolls the claim back and Stripe's redelivery re-runs cleanly.

Trade-offs:

- Manual payout process creates administrative overhead.

- No direct organizer-to-participant payment flow.

- Future Stripe Connect integration will require architectural changes.

Impact:

- Payment adapter wraps Stripe SDK with environment-aware configuration.

- Every Stripe client is built with a per-attempt time limit and a bounded retry count whose worst case ends inside the reverse proxy's wait for the app, so a silent Stripe ends the member's request instead of holding it.

- Webhook handler validates signatures and processes payment events.

- Payment reconciliation runs as a scheduled nightly job that compares platform records against Stripe and records mismatches; distribution is handled outside the automated system. The comparison covers only local records of the provider mode the loaded credential is in, because a live key cannot list test-mode objects and the reverse; rows of the other mode are set aside and counted on the run rather than raised as discrepancies.

## 6.2 CloudFront CDN

Decision:

A single CloudFront distribution fronts the main site with different cache behaviors; the legacy archive at archive.footbag.org is served by a separate CloudFront distribution (§6.4). All HTML responses from the Lightsail origin (public, mixed-state, and authenticated) use the AWS managed `CachingDisabled` cache policy (TTL 0/0/0): server-rendered HTML in this app frequently shapes content by viewer state (auth, role, tier, ownership), and per-route classification of cacheability would be brittle as the route surface grows; routing all HTML to the origin keeps cache decisions out of CloudFront and lets the Express middleware at `src/app.ts` enforce `Cache-Control: private, no-store` on every authenticated response without coordination with edge config. Static assets (CSS, JS, images, fonts) are served from the Lightsail origin and edge-cached under a custom cache policy that includes the `?v=` content-hash token in the cache key, for long-lived caching of immutable versioned URLs (see the Static Assets and CDN Strategy section). Health probes use `CachingDisabled`. The separate archive distribution uses a 1-year TTL on its S3 archive-bucket origin with members-only (signed-cookie) access (§6.4). Cache behaviors targeting S3 origins must omit `origin_request_policy_id` (or use only a policy that excludes `Host`).

Rationale:

- Reduces origin load by serving static assets and user-uploaded media from edge locations.

- Static assets use content-hash filenames enabling long-lived caching.

- Archive is immutable so extremely long cache is safe.

- For OAC-fronted S3 origins, omitting `origin_request_policy_id` is required because S3 uses the `Host` header for virtual-host bucket routing and OAC overrides only `Authorization`. Forwarding the viewer's `Host` (the CloudFront edge domain) to S3 makes S3 unable to identify the bucket and return generic `NotFound` before bucket policy evaluation.

Requirements:

- Every CloudFront distribution serving a custom domain name pins viewer minimum TLS protocol to `TLSv1.2_2021` (or higher). A distribution answering only on its default `*.cloudfront.net` name is fixed at `TLSv1` by AWS, which permits no other value with the default CloudFront certificate. The protocol version is set in Terraform; CloudFront viewer settings are not modified via the AWS Console.
- Edge abuse prevention follows §8.3: AWS Shield Standard for volumetric DDoS, Turnstile at the form boundary, in-process rate limiting, and a CloudWatch origin-spike alarm.
- CloudFront access logs are enabled and shipped to a dedicated log bucket whose lifecycle matches the retention windows in §1.2. They cover the viewer read path.
- The distribution carries `footbag.org` and `www.footbag.org` as alternate domain names with a matching ACM certificate in `us-east-1`. Adding an alternate domain name requires only the certificate, not a DNS repoint.
- The certificate and the distribution also carry `preview.footbag.org`, the production server's pre-cutover hostname, from the certificate's first issuance, because ACM replaces the whole certificate when a name is added or removed. From go-live no DNS record publishes `preview.footbag.org`, so the name serves nothing.
- No intermediary ever fronts the distribution. Anything terminating TLS for these names would have to present SNI and Host matching the alternate domain names, or CloudFront rejects the request with HTTP 421, so a reverse proxy in front of it is not a supported arrangement.
- A plain CNAME at the apex is illegal per RFC 1034, so the apex is served as an ALIAS record to the distribution. This is why the zone is authoritative on Route 53 and why no separate apex redirect server is built.

Trade-offs:

- Cache invalidation required for emergency content changes.

- CloudFront costs proportional to traffic (acceptable at community scale).

Impact:

- Origin server sees fraction of actual traffic.

- Global latency improved significantly.

- Cache invalidation procedures must be documented in DEVOPS_GUIDE.md (private GitHub repo).

## 6.3 CloudFront Error Pages

Decision:

CloudFront is configured to serve custom error pages for server failures (5xx status codes). For GET/HEAD requests, when the Lightsail origin returns 500, 502, 503, or 504 errors (or is unreachable), CloudFront automatically displays a branded maintenance page stored in S3, informing users that the site is temporarily unavailable. State-changing requests (POST/PUT/DELETE) may instead fail with connection errors/timeouts and will not reliably receive the maintenance page.

Scenarios this page covers:

- Automatic, with no operator action: the origin returns 500, 502, 503 or 504, or is unreachable. This includes the readiness endpoint returning 503 when container memory crosses its threshold, and loss of the third-party DNS service that resolves the origin hostname.

- Deliberate, by flipping the planned-maintenance flag: a schema migration that requires downtime, a container or resource change that requires a restart, and a security change with an expected brief interruption.

- Incident stabilisation: raising the page while diagnosing is the sanctioned first move, because it costs nothing and buys unlimited time.

- Disaster recovery: the four-hour host-restore objective assumes this page is served for the whole window, which is what makes four hours tolerable.

One scenario it does not cover: withholding the site on some hostnames while others keep serving it. That is done per-hostname by the distribution's viewer-request function. This page cannot do it, because it is reached through the default cache behaviour, which answers on every hostname at once.

Rationale:

Simplicity: Custom error pages provide graceful degradation during outages without a large maintenance burden. We assume a single-instance origin and accept occasional downtime as a trade-off for reduced complexity; availability is achieved through automated backups, rapid recovery procedures, and monitoring rather than redundant compute infrastructure.

Clear failure modes: With custom error pages, the system has two states: working or maintenance mode. Browsing requests (GET/HEAD) see either the live application or a clear maintenance message, while state-changing requests may fail with connection errors/timeouts during outages. This is easier to understand, monitor, and troubleshoot than hybrid read-only failover states.

Cost efficiency: Custom error pages cost \$0.10 per month (S3 storage for error page).

Trade-offs:

No content access during outages: Users cannot browse events, clubs, or media galleries when the Lightsail instance is down. They see only the maintenance page. For a community site where outages are rare and brief, this is an acceptable trade-off for significantly simpler operations.

No partial degradation: Unlike a static mirror approach, there's no "read-only" mode where some functionality remains available. The site is either fully operational or completely in maintenance mode.

Outage visibility: Browsing users (GET/HEAD) immediately see the maintenance page during failures, whereas a static mirror might allow continued browsing. However, this visibility is also a benefit for transparency about system status.

Impact:

Terraform Configuration: CloudFront distribution configured with error page responses:

- 500 Internal Server Error → maintenance.html (10 second cache TTL)

- 502 Bad Gateway → maintenance.html (10 second cache TTL)

- 503 Service Unavailable → maintenance.html (10 second cache TTL)

- 504 Gateway Timeout → maintenance.html (10 second cache TTL)

Short cache TTL ensures error pages don't persist after recovery.

S3 Bucket for Error Page: a dedicated per-environment maintenance bucket, named for the environment it serves, held in the recovery region (us-west-2) so the page still serves when us-east-1 is down, holding one object:

- maintenance.html - Branded maintenance page with Footbag.org styling, self-contained. Its CSS is inline and every asset it needs travels with it, because it is served while the origin is down and anything fetched separately would be a second thing required to be working at the worst moment. Terraform places the object, so the fallback is always in position.

CloudFront exit from maintenance is automatic. When Lightsail instance returns to health and responds with 2xx or 3xx status codes, CloudFront immediately resumes serving live content. No manual intervention required. Error page cache TTL of 10 seconds ensures stale error pages clear quickly after recovery. Restoring the origin may require admin intervention (restart/rollback/restore).

Alternative considered:

A static, read-only mirror of key site content (e.g., events, clubs, media galleries) hosted in S3 and configured as a secondary CloudFront origin (Origin Group failover) was evaluated as a way to preserve limited browsing during Lightsail outages. This approach was not selected.

## 6.4 Legacy Archive (old footbag.org)

Decision:

The legacy footbag.org site is preserved as a static HTML mirror in a dedicated S3 bucket served via CloudFront at archive.footbag.org. Access is restricted to authenticated members of the main platform. The platform links to the archive's landing page and, where a member would want the old content, to a specific page inside the mirror, which is frozen, so its paths never change. Every archive link is labelled as for signed-in members. The mirror's paths are the legacy site's own URL space. On the platform a legacy URL answers a 301 to the public page carrying the same content where one is known, otherwise to the landing page of the section that replaced it, and the standard not-found page where no section did. Edge authentication uses CloudFront signed cookies via a trusted-signer key group; the main app issues the signed cookie at session creation and on every session refresh, to an account holding member authorization only.

Rationale:

- Preserves community history permanently without maintaining the original database stack or PHP runtime.

- A separate S3 bucket isolates archive content from active platform (security boundary, billing boundary).

- Members-only access protects old member contact information preserved in the archive HTML.

- The platform never redirects a legacy URL into the archive: a reader from an outside page would meet a sign-in wall, and crawlers cannot pass it. Legacy content is reachable by browsing the archive from its landing page or through a link the platform shows to a specific archive page. Search-engine equity is carried only where an exact match exists; a section landing page serves the reader, not the ranking.

- Exact matches are fixed in code: a hand-kept list for URLs that outside references cite, and a fixed map from each legacy event id to its event. Section redirects are a short table of legacy path prefixes, and hold no prefix that would capture a live page. Legacy member URLs always answer the not-found page, the same for every address, so none reveals whether an account exists.

- The archive holds pages, jpg and gif images, mp4 video, PDF documents and the stylesheets and fonts they use, and no code of any kind (no script, applet, macro-enabled document or server directive), so the mirror is fully static. The capture is identical to what is served: nothing is captured but withheld. A legacy file worth keeping but not serving is held privately under IFPA custody, and the rest is dropped.

- The archive preserves both live footbag.org content hosts as one served site: the main site at the archive root and the WordPress championship-microsite host under a reserved `sites/` path prefix, so no legacy hostname survives in served HTML and all links resolve within the single archive host.

- CloudFront signed cookies enforce the auth check natively at the edge. CloudFront verifies the cookie's RSA signature against the public key in the trusted-signer key group resource; no Lambda@Edge, no public-key bundling. A lightweight viewer-request CloudFront Function carries the one behavior signature verification cannot: it appends `index.html` to directory URLs so the mirror's root-relative directory links resolve against the S3 origin. CloudFront validates the signature before a viewer-request function runs, so a function cannot intercept a cookie-less request; the anonymous experience is owned by the denied-access page, not by an edge redirect.

- The signed cookies are scoped to `.footbag.org` so one sign-in on the platform covers the archive subdomain without a separate login.

Requirements:

- A CloudFront key group resource (`aws_cloudfront_public_key` + `aws_cloudfront_key_group`) holds the public half of the signing keypair. The private half is stored in AWS Secrets Manager (or SSM SecureString), scoped to the main app's runtime IAM role.

- The archive CloudFront cache behavior names the key group in `trusted_key_groups` so all requests under that behavior require a valid signed cookie.

- The main app sets the signed cookie at every login and at every JWT refresh of a member, in the same middleware that re-issues the session JWT; a prospective member's session carries none. Finishing onboarding triggers that refresh on the member's next request, so a new member reaches the archive without signing in again. Cookie expiry equals the JWT TTL (24h default per the JWT Token Lifecycle and Configuration section) so archive access and main-site access share the same staleness boundary.

- The S3 archive bucket is private behind Origin Access Control. The bucket policy permits only the archive CloudFront distribution to read, granting it `s3:ListBucket` alongside `s3:GetObject` so a key the mirror does not hold returns 404; an object-only grant makes S3 answer 403 for a missing key, which the edge cannot tell apart from a refused credential.

- The archive bucket is replicated cross-region as the media bucket is, and both the bucket and its replica keep each superseded version for a year, so an edit stays recoverable for as long as a rarely read archive can take to reveal a bad one.

- A cold copy in a private, versioned bucket in the second region, in the cheapest archival storage class, holds two things: the whole crawl the archive was published from, its manifests included, written by `scripts/backup-legacy-mirror.sh` and frozen at the last crawl; and every object the archive bucket holds, written by a replication rule that carries every write and never a delete. The replica follows every change, deletions included, so it cannot undo one; the cold copy never deletes, keeps every current version and keeps each superseded version for a year, so a dropped file or a bad edit can be rolled back from it. A restore from it waits on archival retrieval, hours rather than minutes, which a rarely read, members-only static archive accepts.

- The archive is published once, from the final crawl. From a one-way switch, made days before the cutover once that crawl is published, the production archive bucket is the source of truth: it is changed only by `scripts/archive-edit.sh`, which checks each change, shows it, writes it conditionally per key and rolls back by version, for any set of edited files in a single command, or through a pull where pages are first fetched or are to be withdrawn, and `scripts/publish-archive.sh` refuses. Copies follow the non-production copy model of the decision on migrations and non-production databases: staging receives the archive by a bucket sync inside AWS, and an invited developer fetches it, whole or by prefix, through the dev-and-tester role under that decision's controls, as the operator does under their own identity.

- The archive CloudFront distribution uses 1-year edge TTL on its content (immutable archive per the CloudFront CDN section). A request with no signed cookies, or whose cookie is expired or invalid, draws CloudFront's 403, which a custom error response maps to a denied-access page served from a dedicated unauthenticated cache behavior carrying the login link. CloudFront validates the cookie signature before the viewer-request function runs, and custom error responses serve a page from the distribution's own origins and cannot redirect to an external URL, so no edge login redirect is possible; the denied-access page is the whole refusal surface. A request for a path the archive does not hold draws a 404, mapped to its own not-found page on that same unauthenticated behavior, so a broken link inside the mirror reads as a missing page rather than as a refused sign-in. Archive content reaches the browser with `Cache-Control: private, no-store`, set by a response headers policy on the members-only behavior, the same rule the main site's signed-in pages follow, so a member who signs out cannot bring archive pages back from the browser's cache or with Back; the header reaches the viewer only, so the edge cache is unaffected.

- DNS for archive.footbag.org is a Route 53 record pointing at the archive distribution.

- The archive distribution writes standard access logs to a dedicated log bucket. A members-only surface holding legacy member contact details is not operated without a record of what was served.

- Key rotation follows the multi-key pattern: add the new public key to the key group, the app starts signing with the new private key, the old public key stays in the group during a grace period equal to the cookie TTL, then the old key is removed.

- Documents the legacy site scoped to a group's own membership (every private group's files, and committee-scoped files in public groups) are held privately under IFPA custody, together with the captured pages that exposed their names and descriptions, unless the project maintainer rules a file into the member-visible archive; such a per-file ruling is the only way the member-gated archive widens a group-scoped audience. A file its uploader hid from the group is treated as group-scoped. IFPA's own records (minutes, finances, budgets, internal policy) are held privately under IFPA custody even where the legacy site showed them to members, and the project maintainer rules on each group file's placement.

- A legacy page built as a frameset is rendered as an ordinary page carrying the archive header and footer, its panes laid out as inline frames at their original sizes.

- A photo-gallery set the legacy site named after a member's e-mail address or a club's web address is stored under a stand-in name derived from the original, with the address replaced in the page text, so the set keeps its photographs while the address appears in neither path nor page. The e-mail address identifies nothing the page does not already say; a lapsed club domain can be re-registered by anyone, so the archive carries no path or link pointing at whatever now answers there.

Trade-offs:

- No search capability across the archive (acceptable for static preservation).

- The archive is captured once from the legacy site and never re-crawled; after go-live it changes only by deliberate edits to the bucket.

- Authentication required means the public cannot browse archive history; intentional given the private member data in the archive HTML.

- CloudFront signed cookies cannot query the platform database, so archive access does not perform the JWT `passwordVersion` lookup the main app does on every authenticated request. A member who changes their password, or is administratively banned, retains archive access until their signed cookie expires (up to 24h). Accepted given the read-only static nature of archive content.

Impact:

- Archive infrastructure is fully expressed in Terraform: archive S3 bucket, OAC, archive CloudFront distribution, key group, viewer-request CloudFront Function, its own us-east-1 ACM certificate, Route 53 record, an access-log bucket receiving the distribution's standard logs, and the denied-access and not-found pages themselves, which Terraform places under a reserved key prefix so the distribution's refusal behavior can be proved before any mirror content is uploaded. No Lambda code path.

- The main app's login and JWT-refresh middleware sets the signed cookies alongside the session JWT, for a member. The three signed cookies use `Domain=.footbag.org`, because a cookie without that scope is returned only to the issuing host and would never be presented at the archive; the session JWT stays host-only, since the archive edge authenticates on the signed cookies alone and never reads it.

- Trusted-signer private key rotation procedure is documented in DEVOPS_GUIDE.md (private GitHub repo).

- The CSRF Origin-pin middleware (§3.3) rejects same-site subdomain forgery attempts because Origin verification is independent of cookie scope.

## 6.5 Legacy Data Migration

Decision:

The platform absorbs legacy data from two sources before or at production go-live:

**Historical pipeline.** Persons, events, results, honors (Hall of Fame, BAP), clubs, club affiliations, and club leadership. Curated data outranks both the legacy dump and the legacy mirror wherever they leave a choice, including whether a row exists: the dump and the mirror record what the old system happened to store, damage included, while a curated file is a human decision about what is true. Where no curated decision exists, the dump decides whether a row exists at all, because deletion on the legacy site was soft and only the dump carries it. Clubs are the exception: the club list is the clubs whose page the legacy site still served, as captured by the mirror, with the curated corrections applied, and the dump supplies no clubs, because a club the live site no longer served was deleted in effect. Person truth therefore comes from human-curated CSV files, and club data from mirror extraction scripts integrated into the same pipeline. The pipeline also creates historical person records for club-only members who never competed in events. A historical person may exist without a claimed modern account; historical data is published regardless. Bootstrap-eligible clubs are created at go-live with leaders in `club_bootstrap_leaders`. Leaders can manage the club once they register. If a leader has not registered, the first affiliated member who registers can accept leadership during onboarding (no admin confirmation; leading takes Tier 1 benefits held before the claim).

**Legacy member import.** All legacy registered member accounts are imported as rows in the `legacy_members` table. These rows hold the legacy-account identity and import-era profile snapshot as a permanent archival record; they cannot log in (there is no credential material in `legacy_members` at all) and do not appear in any current-member surface. The source is the legacy site's database dump, which one refresh script reads into vetted per-table CSVs in the maintainers' private repository: refreshes before cutover validate the load, and the final refresh, of the dump taken at the legacy write freeze, is the production import. The write-freeze moment is the cutover date that legacy membership standing is measured against. Legacy passwords are never imported or used.

The two sources share the same identity key (`legacy_member_id`) and converge via FK: `historical_persons.legacy_member_id` and `legacy_members.legacy_member_id` point at the same namespace, and a modern `members` row links into both at claim time via `members.legacy_member_id` and `members.historical_person_id`.

**Identity matching.** Matching is computed live, in the onboarding wizard's claim step only, by one matching component over the two archival tables (see the legacy migration security rules). It stages nothing, runs no background or batch pass and sends no mail; every effect follows an explicit member claim. Duplicate old accounts and record-to-account links are settled upstream in the pipeline before load, and cross-account email collisions during legacy-data validation, so the platform never adjudicates them at match time. The behaviour is specified by `M_Claim_Legacy_Account`.

**Tier handling.** When a claim is applied at onboarding completion, the member receives one membership-tier grant for the standing their legacy account held, written as a single `member_tier_grants` ledger row (`reason_code = 'legacy.claim_tier_grant'`) under the IFPA-approved blanket policy that maps each legacy standing (honors, paid history) to its 2026 equivalent, annual to lifetime. A seat on the legacy Board of Directors roster at cutover, when that roster is current, is inherited the same way: the claim sets board standing and Tier 3, with the other bases setting the underlying tier it reverts to. The per-standing mapping is the success criteria of `M_Claim_Legacy_Account`; a record showing only honors is granted on that basis as one outcome of that mapping, not a separate mode. Unclaimed `legacy_members` rows have no ledger row. No tier cache columns exist on `members`; membership-tier reads go through `MembershipTieringService.getTierStatus(memberId)`; Active Player reads go through `ActivePlayerService.getStatus(memberId)`.


**Club leader bootstrap classification.** The wizard's bootstrap leadership confirmation classifies each `(member, club)` candidate via combination gates over five structural signals (`listed_contact`, `affiliation`, `hosting`, `roster`, `mirror_text`). Three modifier signals (`tier_signal`, `recent_activity`, `geographic_alignment`) display alongside structural signals in member-facing and admin surfaces but do not change classification. When the prospective member completes the wizard, a confirmed or corrected bootstrap row promotes to a live `club_leaders` row regardless of classification strength, when the member holds Tier 1 benefits before the claim, because only a member leads a club; the classification (strong, weak, none) is recorded in audit metadata for post-cutover analytics. A declined one transitions to `'rejected'` at the same moment. A successful claim returns an inactive club to `'active'`, audit-logged as a revival; an archived club is final and its leadership is never claimed. Rules are encoded in service code, not stored as data; revisions follow observed false-positive data.

**Legacy-data cleanup.** Club-roster reads include unconfirmed `'pending'` legacy affiliations alongside confirmed members. Nobody from the old records is shown as a club's leader: `club_bootstrap_leaders` rows only decide who is asked at sign-up whether they lead the club. Every old club is a candidate until its people sign on; a chosen set is listed at launch so the directory is not empty, each marked as not yet joined. How both are shown is specified in `M_View_Club`. Cleanup of that residue is admin-driven, not a background process: the `A_Periodic_Club_Cleanup` queue shows what the `crowdsource_club_viability` and `leaderless_active_club` rules would settle, and an admin applies them with its "Apply the rules" button; the club rules make inactive what they settle and surface one-click recommendations for the rest; unconfirmed residue is retired by an explicit per-club de-list (`legacy_person_club_affiliations` 'pending' to 'former_only'), also cascaded when an administrator makes a club inactive or archives it. A `'pending'` row also drains when the member's confirm or decline from the onboarding wizard is applied at its completion. Duplicate club candidates are merged before cutover by a curator-confirmed directive in the pipeline (the kept candidate absorbs the duplicate's roster and affiliations, recording source keys). After cutover one duplicate check serves every way a club is added or changed, and an administrator combines the records it, or they, find; no two records are ever combined automatically. Rationale: the migration-window `pending` backlog is made honest by labeling rather than hidden, and is retired only alongside the club it belongs to or by an explicit admin de-list; bounded admin effort comes from one-click per-club actions guided by an advisory age signal, not an unattended worker; and the handful of true duplicate clubs are reconciled by a deterministic curator merge that unions rosters rather than dropping data. Admin remains the sole decision authority for every judgment case (mistaken linkage, junk override). Club content is edited directly by co-leaders with no review queue; activity signals are collected only in the onboarding wizard, counted one signal per member, and the cleanup queue names negative voters to the admin while authorship never renders publicly.

Rationale:

- Separating the historical pipeline from the legacy member import allows historical content and clubs to proceed independently, reducing go-live risk.
- The imported-row model preserves legacy identity without granting premature access.
- Club bootstrap ensures clubs are present on day one. Leaders can manage clubs once they register.
- Ledger-only tier handling carries no cache to keep in sync, and makes imported-row tier state auditable from day one.
- Live matching with no staging, no mail and no background pass: nothing applies silently, no queue of suggestions exists to drain, withdraw or reconcile, and the member's explicit claim is the gate. Settling duplicates and links upstream keeps identity resolution with the curated human decisions that own it. Honors-bearing claims need no separate administrator pre-screen, because the surname rule and, wherever the claim reaches an old account, corroboration gate them, backed by a-priori validation of the honor flags against the public rosters and the dispute-revert path; administrator involvement is reactive, not gating.
- Combination gates for bootstrap classification were preferred over a weighted score because audit transparency matters more for migration-time identity work than tunability. An admin reviewing a weak-classified case reads which signal combinations fired, not an opaque scalar; a wrong gate is debugged by inspecting the rule, not by retuning a weight.

Requirements:

- Bulk loaders default to dry-run. An explicit `--apply` flag is required to write, and every apply emits an audit CSV (rows changed, before/after values for non-trivial mutations) plus a rollback SQL script before the transaction commits. A loader cannot mutate the database without producing both artifacts.
- The Footbag Hacky system member, which owns the administrator-curated content, its 2025 Beaver Open showcase event and result, and its historical-person record are permanent production data, loaded in every environment, production included. Test personas are the synthetic data that never reaches production.
- Loaders enforce foreign-key checks (`PRAGMA foreign_keys = ON`); a loader cannot disable FK enforcement to land data. A row that violates a foreign key is a loader bug to fix, not a constraint to bypass.
- One step alone reads the legacy repository: the refresh step checks the final export against the original copy and writes vetted CSVs and a findings report into the maintainers' private repository. A publish step writes the finished member CSV from those vetted CSVs, and the data build reads CSVs only, never the legacy dump or the mirror.

Trade-offs:

- Members must take an active step to claim their legacy identity; nothing is linked for them.
- Treating an old address as a key without proof means anyone who knows a person's old address can claim that person's old account; the evidence recorded on every claim and the administrator dispute path are the remedy.
- A person whose account and record the pipeline left unlinked claims one half self-serve and asks an administrator for the other.
- Club bootstrap depends on mirror-derived data quality; clubs with ambiguous or low-confidence leader data require admin review.
- No automated rollback of the migration; recovery is fix-forward or an operator-run platform restore.
- Matching only on an explicit claim, with no notification emails, means a member who never signs in to the new platform never has effects applied. Pre-existing identity stays unclaimed for never-signed-in members; passive members get nothing automatically. The trade-off favors correctness (no silent grants) over coverage (some legitimate members go unconfirmed).
- Adjusting bootstrap gate rules requires a code revision rather than a data update.

## 6.5a Sealed Legacy Email Archive

Decision:

The legacy IFPA group-message archive (the `ifpa_group_messages` corpus and any equivalent legacy private mail or list data) is sealed and retained privately. It is never imported into the platform, never processed, and never exposed publicly. Privately cast committee votes within it are permanently non-publishable. It is IFPA governance data: any future disposition (preserve a subset as historical record, redact, publish any portion, or destroy it) is the IFPA secretary's records decision, not an operator or maintainer decision.

The seal is enforced technically, not by policy alone. The archive is held as an encrypted container in the maintainers' private repository, never in the public repository. Its password is held in the maintainers' credential vault, and the container and the password are never kept together, so access to the repository alone cannot unseal the archive. The legacy-site webmaster is the authoritative source for facts about its contents; he is not its decision authority.

Rationale:

- The corpus intermixes private and public discussion and privately cast votes, and is heavy with spam and moderation residue. Importing or exposing it carries irreversible privacy risk with no v1 product need.
- IFPA owns these records, so the authority to release, redact, or destroy them belongs to the IFPA secretary, not to whoever operationally holds the files.
- A technical seal (encryption plus separated key custody) makes private-by-default enforceable rather than aspirational; separating the key from the store prevents single-boundary exposure, and a backup key-holder prevents accidental permanent destruction.

Requirements:

- The encrypted container is never committed to the public repository, and neither it nor its password is placed in issues, logs, tests, or AI prompts. Concrete custody details (store, folder, vault entry) are kept out of the public repository entirely. Their home is the maintainers' private repository, which is access-controlled and already holds the vault's entry map, the inventory of sensitive material, and the operations runbooks. A store or folder name recorded there discloses nothing on its own, because the credential that opens the container lives separately; leaving those details in no written place at all is what allows a custody gap to go unnoticed.
- Unsealing requires the IFPA secretary's explicit authorization.

Trade-offs:

- The dataset persists in private storage and must be kept access-controlled for as long as IFPA retains it; the cost of preserving optionality is ongoing custody, not a one-time action.
- Nothing from the corpus is available to the platform or to members unless and until the IFPA secretary decides to release a classified subset.

## 6.6 AWS Service Integration

Decision:

All AWS services (S3, SES, SQS, Parameter Store, KMS, CloudWatch) are accessed through dedicated adapter modules. No direct AWS SDK calls from business logic. Every SDK client is built with a connection limit and a socket-inactivity limit, so a silent AWS endpoint ends the call instead of holding it.

Rationale:

- Enables environment-specific configuration (dev, staging, prod buckets differ).

- Facilitates testing via adapter mocking.

- Centralizes error handling, retries, and logging for external calls.

- Maintains clean separation of concerns between business logic and infrastructure.

Trade-offs:

- Additional abstraction layer adds code volume.

- Adapters require maintenance when AWS SDKs change.

Impact:

- Services layer never imports AWS SDKs directly.

- Test strategy can mock adapters without AWS dependencies.

- Configuration changes isolated to adapter initialization.

- A retry against an outside service waits an exponentially growing delay with random jitter, so callers that failed together do not retry in step, and stops after a bounded number of attempts. No call path carries a circuit breaker: bounded retries already keep a failing dependency from being called without limit, and a breaker's open state is one more mode to test and slows recovery once the dependency returns.

## 6.7 Static Assets and CDN Strategy

Decision:

Static assets (CSS, JS, images, fonts) are served from the Lightsail origin under stable filenames and cache-busted by a content-hash version token in the query string (`/css/style.css?v=<hash>`). The token is computed at runtime from each file's bytes; no build step or bundler generates hashed filenames. CloudFront edge-caches every static-asset path under a cache policy that includes the version token in the cache key, so a changed file is a distinct edge entry and a deploy self-cache-busts with no manual invalidation.

Rationale:

- A content-hash token makes each asset URL immutable (the token changes when the bytes change), giving the same cache-correctness as hashed filenames without a build pipeline.

- Runtime fingerprinting keeps the build to `tsc` only, matching the project's simplicity and volunteer-maintainability goals.

- Serving from the Lightsail origin avoids a second static-asset origin (S3 sync, bucket policy, origin access control); with immutable assets edge-cached at a 1-year ceiling the origin is reached at most once per edge location per asset, so a dedicated S3 static origin would add operational complexity for no meaningful gain.

- Overwriting files in place on deploy means old versions never accumulate, so no asset-cleanup job is needed.

Trade-offs:

- The version token must be present on every asset reference. References the app emits in templates get it via the `asset` helper; references embedded inside CSS (`url(...)` for fonts and background images) are fingerprinted when the CSS is served, so coverage is uniform.

- A query-string token cache-busts at CloudFront only when the cache policy includes the query string in the cache key; every static-asset cache behavior therefore uses that policy. The managed `CachingOptimized` policy, which strips query strings, is not used for these paths.

- Deployment is atomic: templates, CSS, and the assets they reference deploy together in one Docker image, so references and bytes always match.

Impact:

- No build-time asset step; the `asset` helper computes and appends `?v=<hash>` at render time, memoized per process.

- CSS is served through a fingerprinting pass that rewrites embedded `url(...)` references to carry the same `?v=<hash>` token, so fonts and CSS-referenced images are versioned uniformly.

- CloudFront serves assets from the edge with near-zero origin requests; each distinct `?v=` token is its own immutable edge entry.

- JavaScript is delivered as per-page or per-feature script files (no bundler); a page is either fully interactive (its scripts load) or clearly non-interactive with a \<noscript\> message, never partially wired.

Cache control header strategy:

- Static assets carrying a `?v=` token (CSS, JavaScript, images, fonts): Cache-Control: public, max-age=31536000, immutable.

- API endpoints, authenticated HTML, and any personalized/user-specific content: Cache-Control: private, no-store, set by Express middleware on every authenticated response. CloudFront's default cache behavior uses the AWS managed `CachingDisabled` cache policy for all HTML routes (public, mixed-state, and authenticated alike): the app frequently varies HTML by viewer state across many routes, and rather than per-route classification, all HTML is routed to origin so the middleware is the single mechanism for HTML cache control. Static assets (which never vary by viewer) continue to be edge-cached aggressively per the static-asset bullet above. Member-uploaded photos and system-account-owned media (`/media-store/*`) are edge-cached via a CloudFront cache policy that includes the query string in the cache key, supporting URL-versioned cache-bust (e.g. `?v={media_id}`).

- Public unauthenticated routes that render a single-use token in HTML (the password-reset form is the canonical example: it embeds the reset token in the form `action` URL) MUST also send `Cache-Control: no-store, no-cache, must-revalidate, private` and `Pragma: no-cache`. Without this, a shared HTTP proxy or browser back-button cache could capture an unconsumed token. The app middleware that sets `private, no-store` for authenticated responses does not apply here because the route is anonymous; controllers must set the headers explicitly on both the GET render and any 422 re-render that includes the token.

- Edge-cached content (static assets and media) is content-versioned by its `?v=` token, so a changed asset is a new URL and never needs invalidation; HTML is not edge-cached, so it has nothing to invalidate. Manual CloudFront purge remains a System Administrator / DevOps escape hatch for emergencies, not an Application Administrator control.

## 6.8 Image Processing

Decision:

Images are processed synchronously on upload to eliminate malware and generate two variants: Thumbnail and Display (800px width), both stored as JPEG at 85% quality in S3. A photo thumbnail preserves the photo's aspect ratio, bounded at 600 pixels on its longest edge, and the square frame a gallery tile needs is applied by the stylesheet where it is displayed rather than stored. An avatar thumbnail is the exception and is cropped square at 300×300 pixels, because its frame never varies. Original files are discarded after processing.

Rationale:

Re-encoding through the Sharp library destroys malware by converting images to raw pixels and back, discarding everything except visual content. This eliminates the need for antivirus scanning (ClamAV container, 500MB RAM, ongoing updates, performance overhead). Processing is synchronous, users wait 2-5 seconds for completion and receive immediate success or failure feedback, simplifying implementation by avoiding background workers and notification systems.

Multiple size variants optimize bandwidth and page load times. JPEG output at 85% quality balances visual quality with file size, achieving approximately 85% storage reduction per photo. Metadata stripping removes all EXIF data (GPS, camera info) and ICC profiles for privacy and security.

Security Pipeline:

- Format restriction: JPEG and PNG only (GIF excluded due to Sharp animation limitations)

- Magic byte verification: File headers must match declared type

- Size limits: 5MB (avatar) / 25MB (photo) file size, 4096×4096 pixels

- Re-encoding: Sharp converts to raw pixels and back, destroying malware

- Metadata stripping: All EXIF and ICC profiles removed

- Variant generation: 600px longest-edge photo thumbnail or 300×300px square avatar thumbnail, 800px width display (or smaller if original is smaller)

Trade-offs Accepted:

- Users wait 2-5 seconds during synchronous processing (acceptable for immediate feedback)

- Quality loss from 85% JPEG compression (acceptable for web display)

- No animated GIF support (use video embedding instead)

- No video file uploads from members in version one (links to YouTube, Vimeo, TikTok or Instagram reduce complexity and cost). System-account video bytes are accepted via the curator path with full ffmpeg transcode for malware sanitization; see Curator Media Processing below. In version two, a Tier 2 member an administrator has granted video hosting uploads through the same pipeline, within member limits on size, duration and total storage that are configured values.

- Members cannot download original high-resolution photos (only processed variants available)

Benefits:

- Zero antivirus maintenance burden

- Standardized image quality across platform

- Simpler deployment (no separate antivirus container)

- 85% storage reduction per photo

- Immediate user feedback on upload success/failure

Impact:

Upload controller validates format and size limits. Image processing occurs server-side via Sharp library.

Malformed image protection: Attackers can upload crafted images with corrupted headers that cause image processing libraries to allocate excessive memory or enter infinite loops. Protection measures for synchronous image processing:

Pre-processing validation: Reject uploads exceeding the per-type byte cap (5MB avatar, 25MB photo) before processing begins. Validate magic bytes to ensure only JPEG and PNG formats are accepted, preventing processing of disguised executables. Minimum dimensions and aspect ratio are upload rules set in `M_Upload_Photo`.

Processing resource limits: Set processing timeout of 30 seconds per image via sharp's timeout option. Any processing exceeding this duration throws an exception, preventing infinite loops. Configure sharp library with limitInputPixels(16777216) preventing processing of images larger than 4096×4096 pixels (enforces the documented size policy limit).

Concurrency control: Limit concurrent image processing via a semaphore sized per host (one on the small staging instance, two in production). If the semaphore is full, the worker returns 503 with a Retry-After signal so the caller retries shortly. This prevents resource exhaustion when multiple users upload simultaneously during high-traffic events.

Error handling: Processing failures reach the uploader without implementation details or library error messages that could aid attackers.

Both processed variants are stored in S3 and edge-cached under the single immutable `/media-store/*` cache policy, versioned by the `?v={media_id}` token (§6.7). Error responses: 422 with an inline form error for a limit rejection, 429 for a rate-limited upload, and 503 when the image worker or photo storage is unavailable, except that a profile save returns its form at 422 with the submitted values, and an event or club just created with a cover photo stays created and its success message says the photo was not saved.

Curator Media Processing:

Curator-uploaded photos go through the standard Sharp pipeline (the same re-encoding, metadata stripping, and variant generation applied to all uploaded photos). The Sharp-based malware mitigation (pixel-roundtrip re-encoding) applies uniformly regardless of uploader.

Curator-uploaded video (uploaded by the system member account, see the System Member Account section) goes through an ffmpeg full-transcode pipeline that provides the equivalent malware-mitigation property: re-encoding the streams through ffmpeg, with explicit stream selection and metadata stripping, destroys container-, codec-, and metadata-level malware by rebuilding the bytes from the essential signal. Pipeline:

- Input format whitelist: mp4, webm, mov (operator/admin-provided; a code constant).

- Magic byte verification: file headers must match declared type.

- Size limit: configurable upper bound on input size (a code constant; nominal target on the order of tens of MB for typical curator content), enforced before any processing.

- ffmpeg full transcode with explicit malware-stripping options:
    - `-map 0:v -map 0:a?`: select only video and audio streams (drops subtitle, data, and attachment streams that can carry payloads).
    - `-map_metadata -1`: drop all input metadata.
    - `-map_chapters -1`: drop chapter markers.
    - `-c:v libx264 -c:a aac`: re-encode video and audio streams (no `-c copy` shortcuts; re-encoding destroys codec-level malware).
    - `-pix_fmt yuv420p`: web-safe pixel format.
    - `-movflags +faststart`: streaming-friendly output.
    - Encoder-quality knobs (CRF, preset, audio bitrate, frame rate) are code constants; nominal targets parallel the settings the legacy site capture transcoded its videos with.
    - Every ffmpeg run is time-bounded and the bound is deploy-time config. A malformed input can put the encoder into a loop that consumes a core and produces no output; unbounded, it holds the worker's video slot indefinitely and the media job neither completes nor fails. On expiry the encoder is killed, the temp directory removed, the slot released, and the job marked failed like any other transcode error. The bound is required to be shorter than the HTTP boundary the caller waits on, so the encoder always dies before the caller abandons the request; the inverted ordering is refused at boot.

  Operator/admin delivers any reasonable input; platform produces a standardized output with stream selection, metadata, chapters, and codec-level malware all stripped.

- Output: single MP4 rendition capped at a configured height, defaulting to 1080p, never upscaled, so a source at or below that resolution passes through unscaled and a larger one is reduced. The cap bounds the per-frame encoding cost of an arbitrary upload, which together with the accepted-size limit and the encoder time budget is what keeps the advertised limit honourable on a host whose two vCPUs are shared with the web application. Those three settings are chosen against each other: raising the height ceiling or the accepted size without revisiting the time budget and the encoder preset leaves uploads that fail on the clock rather than at validation. No automatic resolution variants; variant generation for bandwidth-tiered playback is deferred. WebM variant deferred unless browser parity demands it.

- Accepted limitation: the size limit is a byte ceiling, but encoding cost tracks duration and resolution, which relate to byte count only through bitrate. A file at the ceiling encoded at a normal bitrate finishes inside the time budget; the same byte count at a very low bitrate is several times longer in duration and does not. Such an upload fails when the encoder's budget expires rather than at validation, with the encoder killed, the worker slot released, and the job marked failed with the reason stated. This is accepted rather than closed. Rejecting it at validation would require probing duration before acceptance, adding a decode step to the upload path for a case that does not arise in practice; and lowering the byte ceiling far enough to make the pathological shape fit would refuse ordinary short high-bitrate video that transcodes comfortably. The failure is bounded, reported, and reachable only by an upload shape the curator path does not produce.

- Poster image: a companion image goes through the standard Sharp pipeline to produce thumbnail and display variants. Stored alongside the transcoded video.

Insertion paths: the operator-run curator-content seeding script (acknowledged in §1.5; details in DEVOPS_GUIDE.md (private GitHub repo)) and the interactive admin act-as upload path (`A_Upload_Curated_Media`). Member upload controllers reject `video_platform='s3'` to enforce this restriction at the controller boundary.

The same malware-stripping pipeline (Sharp for photos, ffmpeg with the options above for video) is applied uniformly to media sourced from any upstream origin: interactive member upload, interactive admin curator upload, operator-run curator seed, and legacy archive ingestion via the mirror program. Implementation consolidates the settings so a single update tightens every source path equivalently.

Asynchronous orchestration for interactive admin video upload:

The interactive admin upload path (`A_Upload_Curated_Media`) wraps the ffmpeg pipeline above in a media-job lifecycle so the user-visible HTTP request stays short. Source bytes flow browser to S3 directly via presigned PUT URLs, bypassing nginx and CloudFront for the body; transcode runs in the worker container after the fact and reports state changes back to the admin's browser via Server-Sent Events. The operator-run curator seeder retains the synchronous orchestration described above, since it has no proxy-chain timeout window and runs on a host with adequate memory.

Three browser-side calls form the user-facing flow:

- POST /admin/curator/upload/sign. Web validates the admin's claimed video and poster sizes and content types, mints a media_jobs row in pending_upload state, and returns presigned PUT URLs (one per file, time-bounded).

- Direct PUT from browser to S3 for each file. Bytes never traverse nginx or CloudFront. The signed URL binds Content-Type so the browser cannot upload arbitrary types under the signed key.

- POST /admin/curator/upload/finalize. Web HEADs both source keys to confirm the bytes landed, transitions the row to pending_transcode, and HTTP-pushes the job id to the worker container. The browser is redirected to a status page.

The status page subscribes to SSE on /admin/curator/upload/jobs/<id>/events. The worker, on each state transition, HTTP-pushes a small payload to /ipc/job-events on the web container, which fans the event out over the SSE connection to any subscribed status pages. Heartbeats from the server keep nginx and CloudFront idle timers warm during long transcodes.

State machine for media_jobs:

- pending_upload: row created at /sign; expires_at set so an upload abandoned before /finalize (browser closed) reads as abandoned once it passes.

- pending_transcode: bytes confirmed in S3 by /finalize; job dispatched to worker, where it waits unclaimed for the encoding slot.

- processing: worker has claimed the row via optimistic UPDATE; lease_expires_at set so a row stranded by a crashed or restarted worker can be reclaimed once its lease expires.

- succeeded: media_items row written and pending source keys deleted.

- failed: terminal after the configured max attempts; admin re-uploads to retry.

- abandoned (derived, never stored): a pending_upload row past its TTL.

The only sweep is the worker's expired-lease scan for orphaned processing rows, run once at boot and repeated on a slow reap cycle; matched rows reset to pending_transcode for re-dispatch. The recurring pass exists because a lease can outlive the process that held it: a row claimed shortly before a restart still holds a live lease when the boot scan runs, is correctly left alone there, and its lease then expires with no further boot coming. Only expired leases are ever reclaimed, so a live claim is never touched whatever process topology is running. Every other transition is driven by an HTTP push event. A pending_upload row past its TTL needs no transition at all: the admin status surface, the only one with any use for the distinction, reads it as abandoned.

The worker-side transcode is streaming end to end: the image container downloads the source to a disk temp file in bounded chunks under a running byte cap, runs ffmpeg file-to-file, and uploads the result from disk with an explicit Content-Length, so no video bytes are ever held whole in memory and peak memory is the encoder's working set regardless of file size. Before any encode starts, the worker compares the host's available memory against a configured admission floor and answers busy (503 with Retry-After) when the host is too low; the dispatcher treats that as pressure, waiting the advised interval and re-attempting a bounded number of times without consuming the job's retry budget. The job lease is validated at boot to exceed a full transcode attempt plus the maximum busy wait, so an expired lease remains proof that its holder is gone.

Authentication seams: web-to-worker dispatch and worker-to-web event push share an INTERNAL_EVENT_SECRET; /ipc/* routes on web are dropped at the nginx perimeter so they are reachable only from the docker internal network. SSE is gated by the admin session cookie. Direct-S3 PUT is gated by the bucket CORS policy (allowed_origins limited to the canonical public origin) and the time-bounded signed URL.

S3 layout for pending uploads under the asynchronous flow:

- Pending source video at `s3://footbag-media/pending/<jobId>/source.{mp4|webm|mov}`.

- Pending source poster at `s3://footbag-media/pending/<jobId>/poster.{jpg|png}`.

- An S3 lifecycle rule expires anything under `pending/` after a day, and its bytes are gone about two days after upload, as defense in depth against orphaned uploads.

- Final media keys after success follow the Path Structure section below; pending sources are deleted by the worker on success.

Trade-offs specific to curator video:

- ffmpeg dependency added to the image-processor container (~50MB; modest growth in the constrained Lightsail nano envelope). Same ffmpeg the historical mirror program already uses for archive ingestion, so a shared utility can serve both.

- Transcode time is typically 1-2 min per video. The operator seeder accepts this synchronously, since seeding has no HTTP-timeout window. The interactive admin path accepts the same transcode cost asynchronously via the orchestration above, so the user-visible HTTP request returns immediately and the admin watches progress on the status page.

- Asynchronous orchestration adds moving parts: a media_jobs table, a worker dispatch endpoint, a server-side event bus on web, and an SSE channel. Justified by the user-visible latency that the synchronous shape cannot avoid through nginx and CloudFront. The seeder retains the simpler synchronous shape because it does not face that constraint.

- Asynchronous browser flow requires JavaScript, an exception to progressive enhancement confined to curator video upload.

- Small quality loss possible at the chosen output bitrate. Mitigated by selecting reasonable encoder settings.

- Single output rendition for the initial design (no automatic resolution variants). Future variant generation deferred.

Path Structure:

Member or system-account photo, gallery-attached: `s3://footbag-media/{member-id}/{gallery-name}/{media-id}-{variant}.jpg`

Detached photo (no gallery, e.g., avatar): `s3://footbag-media/{member-id}/detached/{media-id}-{variant}.jpg`

Curator video (always system-account-owned; gallery-attached or detached): bytes at `s3://footbag-media/{system-member-id}/{gallery-name-or-detached}/{media-id}-video.{mp4|webm}`; poster at `s3://footbag-media/{system-member-id}/{gallery-name-or-detached}/{media-id}-poster-{variant}.jpg`.

The `detached` path segment is a sentinel for `gallery_id IS NULL`. Path literals (segment names, file extensions) are code constants.

Named galleries are URL bookmarks, not buckets. A `member_galleries` row provides a stable URL slug, owner, name, description, and cover photo; content membership is computed at request time by tag-AND match against the gallery's `member_gallery_tags` set (per `docs/DATA_MODEL.md` §4.17 and `docs/USER_STORIES.md` §V_View_Gallery). Curator URL-reference content (YouTube/Vimeo) is uploaded as detached and surfaces in named galleries purely via tag matching. Per-bookmark URLs follow the `gallery_<descriptive_slug>` convention (parallel to `event_{year}_{slug}`). Storage URLs use a dedicated `/media-store/*` prefix, disjoint from the `/media` app section, so the CDN cache-behavior layer routes binary bytes to the S3 origin and the app section to the app origin without sharing a URL namespace.

External-platform reference video thumbnails are fetched directly from the platform CDN (`i.ytimg.com` for YouTube, derivable from the video id; `i.vimeocdn.com` for Vimeo, supplied per-asset because Vimeo thumbnails are not derivable). The CSP `img-src` allowlist permits both CDNs.

Availability of external-platform reference URLs is verified via the platform oEmbed endpoint (`https://www.youtube.com/oembed?url=...&format=json` for YouTube; `https://vimeo.com/api/oembed.json?url=...` for Vimeo) at every ingestion path (operator-run curator seed, admin act-as upload, one-shot migration scripts). Page-URL HEAD checks are insufficient because both platforms serve HTTP 200 for removed, private, or unavailable videos, and YouTube serves a generic placeholder for the derived `i.ytimg.com/vi/{video_id}/hqdefault.jpg` thumbnail of some removed videos. Sidecars whose oEmbed call fails are rejected at ingestion. Verification runs at ingest only; stale URLs that decay post-ingest surface as broken thumbnails and are corrected by removing or rehosting the affected sidecar.

One shared URL check in code decides the platform of every video link the site accepts or shows (member and curator media, curated sidecars, freestyle record videos), tied to each platform's own hosts, and the media integrity check refuses a database holding a video link outside YouTube, Vimeo, TikTok and Instagram. TikTok reference URLs are verified through TikTok's public oEmbed endpoint (`https://www.tiktok.com/oembed?url=...`) like the other two. Instagram reference URLs are checked by URL pattern only, because Meta licenses its oEmbed endpoint for embedding, which this site does not do. TikTok and Instagram items carry no thumbnail and are never embedded.

Requirements:

- The image-worker container holds no AWS credentials. The web container generates short-lived presigned GET URLs (read source) and PUT URLs (write final variants) and passes them to the worker. The worker's only AWS-network access is through those signed URLs, scoped to the per-job key set.
- The image-worker container is given none of the web application's environment contract, and no module it loads reads that contract. It decodes untrusted media unprivileged with capabilities dropped, and the web contract carries the session secret, public base URL, and database path, which that process neither should hold nor can satisfy. Its encoder bounds are read at its own entry point and passed into the transcode path as arguments, so each bound keeps one definition across both processes.
- Presigned PUT URLs use the lowest TTL that still covers the upload window (single-digit minutes). The `/sign` controller does not issue long-lived URLs and does not pre-sign keys outside the active job.
- User-facing error messages from the transcode pipeline truncate ffmpeg stderr to a documented byte limit and never include filesystem paths or container-internal identifiers. Full stderr is written to the worker log, not surfaced to the browser.
- `markDeadLetter` writes a NULL `body_text`, unconditionally: the worker classifies a send failure only as throttling, ambiguous, or definitive, so it has no toxicity signal to branch on, and dead-letter is terminal with no resend path behind it. This keeps a live token out of the dead-letter table and stops that table becoming a replay vector when an operator triages the queue. The two manual-review endings deliberately keep their bodies, because that status exists for an operator to read the message and decide whether to resend it.

## 6.9 Voting

<< V2 SCOPE >> Voting and elections are version-two scope. This section is design intent for
that build and is not part of the v1 launch.

This is not an external service integration, except to the extent that we rely on AWS. Voting is implemented entirely in-house. This section is grouped with external services for structural convenience only; no third-party voting service is used. AWS KMS (an external service) is used for ballot encryption.

Decision:

All Voting implemented in-house using server-side ballot encryption. Ballots submitted as plaintext over HTTPS and encrypted by application before storage. Platform provides complete election administration: ballot casting UI, vote encryption, secure tallying, and cryptographic verification.

Rationale:

Full platform control over critical democratic infrastructure ensures governance independence and long-term sovereignty. One-time development investment eliminates permanent vendor dependency and ongoing costs. Server-side encryption keeps keys secure (never exposed to browser). Bespoke implementation aligns with project philosophy: simplicity, transparency, member ownership.

Trade-offs:

- Security responsibility: Cryptographic implementation correctness becomes platform responsibility (mitigated by using well-reviewed libraries).

- KMS dependency: Ballot encryption uses KMS envelope encryption. The public web runtime can encrypt ballots but cannot decrypt them; decrypt permission exists only in controlled tally operations under a separate role.

Impact:

- VotingService implements lifecycle, server-side encryption/decryption, tallying, verification.

- Admin interface for management, tallying operations (explicit decrypt flows), results publication.

- Audit logging for all decryption operations and election administration actions.

- KMS CMK used for ballot envelope encryption per environment. Web runtime role has kms:GenerateDataKey but not kms:Decrypt. Tally operations run with a privileged role that has kms:Decrypt.

- Allow results totals stored as a single JSON blob per vote.

Ballot encryption key management: The system uses AWS KMS envelope encryption per ballot. For each ballot submission, the server requests a fresh data key from KMS (GenerateDataKey), encrypts the ballot using AES-256-GCM, and stores only the ciphertext plus the encrypted data key alongside it.

Decryption pattern: Tally operations retrieve each ballot’s encrypted data key and ciphertext, call KMS Decrypt (privileged role only) to recover the per-ballot data key, then decrypt the ciphertext. This keeps the web runtime unable to decrypt ballots, supports key rotation via KMS, and ensures each ballot remains independently decryptable only during controlled tally operations.

Ballot submission atomicity: Submission uses atomic validation within a write transaction. BEGIN IMMEDIATE acquires a write lock, then vote status and close_datetime are checked within the transaction before inserting the ballot. This ensures the vote cannot close between validation and insertion. Unique constraint on (vote_id, member_id) prevents duplicate ballot submissions under concurrent requests.

Tally authorization and audit: Only administrators (users holding the admin role) may decrypt ballots. The `can_tally_votes` permission is implied by the admin role and is not a separately managed flag. Tallying is permitted only when vote.status equals 'closed' AND current timestamp exceeds vote.close_datetime. Audit events record TALLY_VOTE_START and TALLY_VOTE_COMPLETE with admin_id, vote_id, and timestamps. Individual decrypted ballots are never logged; the system aggregates totals in memory and discards ballot contents immediately. These tally audit events are written to the append-only `audit_entries` table (the canonical audit log; immutability enforced in application code), and are preserved off-host inside the encrypted database snapshot backups that the cross-region DR bucket protects with S3 Object Lock in governance mode, which no ordinary credential can lift.

These authorization and timing checks are enforced in application services. The database schema provides the required vote state, timestamps, and immutable audit-supporting structures but does not implement the voting workflow state machine.

Alternative Considered: Third-Party Vendor (ElectionBuddy): Evaluated to reduce development effort. Would provide hosted ballot casting, encryption, tallying, integrity verification. Rejected because: Development savings consumed by ongoing vendor costs, and also the ElectionBuddy integration would not be a small effort either. Vendor dependency for critical democratic infrastructure creates governance risk. Data sovereignty concerns. Architectural inconsistency (external API vs file-based simplicity). Server-side encryption approach keeps keys secure vs vendor-controlled encryption. One-time investment of time preferred over permanent vendor relationship.

## 6.10 Stripe webhook signing secret environment scope

Decision:

Stripe webhook signing secrets are environment-scoped: each
environment has its own STRIPE_WEBHOOK_SECRET env var sourced from
an environment-specific origin. Local development sources a rotating
secret from `stripe listen` CLI output; staging runs
PAYMENT_ADAPTER=stub and validates against a per-deployment
generated stub secret (§5.7); production sources the Live-mode whsec_ from AWS SSM
Parameter Store. Webhook verification accepts only the secrets of the
active environment, and during a rotation it accepts two of them: the
current secret and the outgoing one. The provider signs every delivery
with both for the length of the roll window, so accepting either is what
allows the secret to be rotated without dropping deliveries. Each
candidate is checked with the same constant-time verifier, and a delivery
satisfying neither is rejected exactly as a single-secret failure would
be. The outgoing secret has no automatic expiry, so clearing it once the
roll window closes is a step in the rotation runbook rather than
something the platform does on its own.

Rationale:

- Mixing Test-mode and Live-mode Stripe webhook secrets across
  environments is the most commonly debugged Stripe signature-error
  class. Environment-scope eliminates the failure mode at the
  configuration layer rather than at signature-verification runtime.
- Live secrets in non-production environments are a frequent source
  of accidental cross-environment leaks: a developer running staging
  locally with the production secret can sign events that production
  will accept. Environment-scope makes this impossible by
  construction.
- Source-per-environment (Stripe CLI for dev, a generated
  per-deployment value for staging, SSM for prod) matches the §3.6 secrets-management
  pattern: every secret has exactly one canonical source per
  environment with no fallback or default that could mask a missing
  configuration.
- Reading the secret once at boot, with rotation requiring a
  restart, simplifies the in-process state machine: no thread-safe
  secret reload, no race between rotation and incoming webhook
  handling. The cost (app restart on rotation) is paid by operator
  action, not by application complexity.

Requirements:

- STRIPE_WEBHOOK_SECRET env var is read once at boot via
  src/config/env.ts.
- In local development, the secret value comes from
  `stripe listen --forward-to localhost:3000/payments/webhook`
  output (Stripe CLI prints a fresh whsec_ per invocation).
- In staging, the live secret value is unused at runtime; staging
  runs PAYMENT_ADAPTER=stub and signs and verifies with
  STRIPE_WEBHOOK_SECRET_STUB, a value generated per deployment and
  held in the host env file. The adapter's co-located literal (§5.7)
  is the fallback for development and test only, because it is
  committed source. Boot refuses a staging stub host that supplies no value of its own.
- In production, the secret value comes from an environment-specific
  AWS SSM Parameter Store entry. Production boot refuses an empty or
  default value.
- Production boot refuses any secret value that matches the stub
  literal pattern. Stub and live secrets are never interchangeable.
- Rotation: an operator updates the SSM parameter and restarts the
  application. The application reads the new value at boot and
  discards in-flight events signed with the prior key (Stripe will
  retry).

Trade-offs:

- Rotation requires app restart. Acceptable: rotation is infrequent
  (incident-driven, not scheduled), restart is fast (under 30
  seconds per the Container Memory Allocation section), and the alternative
  (live secret reload with thread-safe state) adds complexity for
  negligible operational benefit.
- Local dev requires the Stripe CLI installed and running alongside
  the app. Acceptable: the CLI is a one-time install, the
  developer's workflow already involves multiple terminal panes for
  dev/test, and the CLI provides bonus features (event triggering,
  dashboard linkage).

Impact:

- src/config/env.ts declares STRIPE_WEBHOOK_SECRET as required when
  PAYMENT_ADAPTER=live and reads from a single env var.
- Production deployment populates STRIPE_WEBHOOK_SECRET from SSM at
  container start, alongside other §3.6 secrets.
- Local development against live Stripe runs
  `stripe listen --forward-to localhost:3000/payments/webhook`
  alongside `./run_dev.sh` and copies the printed whsec_ into the
  local environment.
- Cross-environment secret leakage (e.g., a dev environment
  accidentally using a production secret) becomes a boot-time
  configuration error rather than a silent acceptance of
  inappropriate webhook events.

## 6.10a PayPal Payments

<< V2 SCOPE >> PayPal as a second way to pay is version-two scope. This section is design
intent for that build and is not part of the v1 launch.

Decision:

PayPal is a second way to pay, alongside card payment through Stripe, for every payment the platform takes: membership tier purchases, donations one-time and recurring, and paid event registrations. Money is taken into IFPA's own PayPal business account, and IFPA remains the intermediary for event fees exactly as in Stripe Payments. The integration is direct, against PayPal's REST APIs, because Stripe offers PayPal as a Checkout payment method only to accounts based in Europe. PayPal follows the Stripe Payments design wherever PayPal's behaviour allows; where it does not, the PayPal-specific rule is stated here and the Stripe rule is left as it is.

- One-time payments use PayPal Orders with intent CAPTURE, by a pure server redirect: the platform creates the order with its return and cancel addresses, records the pending payment with the provider and the PayPal order id, and redirects the buyer to PayPal's approval page. Approval moves no money. The platform captures the order when PayPal's verified CHECKOUT.ORDER.APPROVED webhook arrives, sending a stable request id so a repeated capture is harmless, and fulfils only on the verified PAYMENT.CAPTURE.COMPLETED webhook. The buyer's return to the site is a GET, which only reads (Every GET Is Read-only): it shows that the payment is being confirmed.
- The one-time state machine is Stripe's, keyed to PayPal objects: pending to completed on PAYMENT.CAPTURE.COMPLETED; pending held on PAYMENT.CAPTURE.PENDING until PayPal completes or denies it; pending to canceled when the order lapses unsettled; completed to refunded on PAYMENT.CAPTURE.REFUNDED or PAYMENT.CAPTURE.REVERSED. A declined capture records the attempt and leaves the payment pending, as a declined card attempt does.
- PayPal sends no event when an unapproved order lapses, so a scheduled job (SYS_Expire_Abandoned_PayPal_Orders) settles a pending PayPal payment as canceled once PayPal's order lifetime has passed and PayPal reports the order unapproved. A released order needs no provider call: the platform controls capture, so an order it never captures never takes money.
- Pending captures are accepted. Stripe Payments pins card-backed methods because a delayed settlement had no representable outcome there; PayPal reports a pending capture and its later completion as distinct events, so the outcome is representable and the payment simply stays pending until PayPal settles it.
- Recurring donations use PayPal Subscriptions on a yearly plan. A donor-chosen amount is carried on the subscription itself, by overriding the plan's price when the subscription is created. PayPal owns the renewal schedule and its retries, as Stripe does. Each collected renewal (PAYMENT.SALE.COMPLETED) books one payment record. A member's cancellation ends the PayPal subscription at once, because PayPal offers no period-end cancellation; for a gift this only stops future charges. A subscription PayPal suspends after its failure threshold is treated as terminal, mapped to canceled, so a gift PayPal has stopped collecting never stays past_due indefinitely.
- No platform-initiated refunds, recording a provider-side refund, reversal or dispute as an audit entry and administrator work item, the monotonic state machine, and claim-inside-the-transaction idempotency all apply unchanged. PayPal events are claimed in a processed-event store of their own, keyed on the PayPal event id, and the webhook endpoint subscribes to exactly the event set the PayPal dispatcher declares beside its handlers.
- No payer data is stored. The platform keeps only PayPal's order, capture and subscription ids; PayPal has no merchant-side customer object, so account erasure has nothing to delete at PayPal.

Rationale:

- Members who pay with PayPal rather than a card, as the legacy site's dues and donations allowed, can keep doing so.
- Capturing on the verified approval webhook keeps every money-moving step on a verified, idempotent, redelivered channel and keeps the buyer's return a read-only page view.
- Reusing the Stripe state machine and idempotency rules keeps one model of payment state for both providers, so reconciliation, payment history and the admin views read the same shapes.

Requirements:

- A fifth arming switch, PAYPAL_ARMED, extends Arming Switches: a side-effect switch, seeded dark in production, inert below production, derived by the deploy into the PayPal adapter selector, and moved in both directions by the arming script. Its precondition is a typed confirmation that the PayPal webhook has been removed at PayPal, the PayPal equivalent of disabling the Stripe endpoint. PayPal is armed and disarmed independently of Stripe; the payments pause switch stops both.
- The PayPal adapter follows Dedicated Adapters and Adapter contract parity: a stub in development, staging and a dark production, sharing the stub payment ledger, and the live adapter only on a production host armed for PayPal. Both sides refuse an unverified delivery identically.
- The PayPal credential is an OAuth client id and client secret, held in Parameter Store under Secrets Management and set by the activation script. The adapter exchanges them for an access token, caches it for its stated lifetime, and refreshes it on expiry or refusal.
- PayPal has no test or live key prefix; the mode is the configured environment, sandbox or live, and the adapter calls the matching PayPal host. PayPal sandbox credentials are admitted on production only while a PayPal-live marker reads exactly "false", mirroring the Stripe key-match guard, so PayPal can be exercised end to end on production before it takes real money.
- Every PayPal client call carries a per-attempt time limit and a bounded retry count whose worst case ends inside the reverse proxy's wait for the app.
- The CSP form-action allowance and the Origin-check exemption gain PayPal's approval host and the PayPal webhook path.

Trade-offs:

- A second provider doubles the webhook, reconciliation, arming and rotation surface an operator must keep healthy.
- PayPal's REST APIs are versioned by path rather than by a pinned date, so payload stability rests on golden payloads captured from the sandbox and checked in tests rather than on a version pin.
- An immediate cancellation tells the member their gift has ended at once rather than at the end of the year already given; for a donation no access depends on it.
- Yearly renewals can be observed before launch only on a short-interval sandbox plan, because PayPal's sandbox has no clock to advance.

Impact:

- The payment record, the donation subscription record, the transition ledgers and the reconciliation issues carry a provider, with PayPal identifiers in columns of their own, added by migration after go-live; no Stripe column is renamed.
- Nightly reconciliation runs once per provider. The PayPal passes look up each local PayPal order, capture and subscription by id and find PayPal transactions with no local record through PayPal's transaction search, raising a missing record only after a grace period of at least three hours, because PayPal's transaction search can lag settlement by hours. An order PayPal reports approved but uncaptured is flagged.
- The admin payments dashboard gains a PayPal panel, and the scrubbed-copy rule covers every PayPal identifier as it covers Stripe's.

## 6.10b PayPal webhook verification and environment scope

<< V2 SCOPE >> PayPal as a second way to pay is version-two scope. This section is design
intent for that build and is not part of the v1 launch.

Decision:

PayPal webhooks are environment-scoped as Stripe's are: each environment registers its own PayPal webhook, and the PayPal webhook id is per-environment configuration read once at boot. PayPal signs deliveries with a certificate rather than a shared secret, so the platform verifies each delivery locally: an RSA-SHA256 signature over the transmission id, the transmission time, this environment's webhook id and the CRC32 of the raw body, checked against the certificate named in the delivery, which is fetched only from PayPal's own host and cached. A delivery that fails verification changes no state and is refused as a Stripe signature failure is. The stub adapter signs and verifies with a key pair generated per deployment, so the stub never verifies against anything committed to source.

Rationale:

- Local verification adds no network call to webhook handling and keeps verification inside the adapter, the same shape as Stripe's local signature check.
- Binding verification to this environment's webhook id makes a delivery meant for another environment fail verification, the property Stripe's environment-scoped secret provides.
- A per-deployment stub key keeps the dark and staging webhook path verified end to end, as Stripe Payments requires of its stub secret.

Requirements:

- The PayPal webhook id is configuration, not a secret, and is required when the PayPal adapter is live; boot refuses a live PayPal adapter with no webhook id.
- Certificates are accepted only from PayPal's documented certificate host over HTTPS; any other host named in a delivery fails verification.
- The webhook is created and verified against the dispatcher's declared event set by script, so the subscription and the handling cannot drift apart.

Trade-offs:

- PayPal offers no two-secret rotation window. Rotating the PayPal credential is a new client secret issued at PayPal and set by script, followed by a restart; the webhook id does not change.
- The first delivery after a restart fetches the signing certificate, so that one delivery depends on reaching PayPal's certificate host.

Impact:

- A PayPal webhook route sits beside the Stripe route, with the same raw-body handling and Origin-check exemption.
- A PayPal delivery failure counts toward the webhook delivery failure alarm and the PayPal panel's health indicators.

## 6.11 How the `footbag.org` Namespace Is Served

Decision:

The `footbag.org` zone is authoritative on Route 53 under IFPA-controlled access, and Terraform owns every record in it. `www.footbag.org` is the canonical host, served as a Route 53 ALIAS to the production CloudFront distribution; the apex is an ALIAS to the same distribution, which 301-redirects it to `www`. No separate apex redirector exists: an ALIAS at the apex carries no CNAME-at-apex limitation and costs nothing, while a redirector would be an instance to run and to patch. Legacy infrastructure is not in the live path — no reverse proxy or front door on a legacy server, and no legacy TLS certificate — so the proxy chain is CloudFront then nginx, two hops, and CloudFront sees client addresses directly.

Mail routing is independent of the web records in mechanism, and not in requirement. In mechanism: MX is unaffected by address-record changes, and nothing in the web path touches it, so either can be changed without touching the other. In requirement they are not separable at all. The site is not fully functional, and cannot be exercised as this design specifies, unless both are under IFPA control: the zone gates the certificates, the platform's own names, the archive and sender authentication, and the apex mail records gate every address the site publishes to receive on. They are needed together and they are changed separately, in the same cutover: the web records move first and the apex mail records follow in the next change, so the legacy site's mail keeps working, sending and receiving, until the moment the legacy site leaves the live path.

Two mechanisms can withhold the site at the edge and they are not interchangeable. A viewer-request function on the default behaviour answers per hostname, so it can hold one name back while another stays reachable; the Stripe webhook path is exempt inside the function, and the health path needs no exemption because it rides its own ordered behaviour the function never runs on. The `enable_planned_maintenance` origin swap replaces the default behaviour's origin, and that behaviour serves every hostname on the distribution, so it blanks all of them together. The swap is therefore the right mechanism for the automatic 5xx origin-failure fallback and for a deliberate maintenance window, and the wrong one wherever a single hostname must stay reachable.

Recovery is fix-forward or a platform restore. No legacy server is kept running as a rollback target, and post-go-live legacy retention is limited to encrypted, non-public artifacts under IFPA-controlled access.

Rationale:

- Implements the Legacy Independence at Go-Live decision (§6.12): DNS is one of the functions that may not remain dependent on legacy infrastructure.
- Keeping legacy infrastructure out of the live path entirely means no legacy TLS certificate to maintain, no critical-path dependency on legacy hardware, and CloudFront seeing client IPs directly — the proxy chain stays CloudFront then nginx, two hops, with no third front-door hop at any milestone.
- Holding the zone under IFPA-controlled access removes the last infrastructure dependency on the legacy operator: the apex is served as a free ALIAS record (no CNAME-at-apex limitation, no Anycast fee, no redirector instance to run), and any emergency DNS change is operator-executed.
- The simplest recovery is platform-side: fix-forward or a restore; when a DNS change is needed, a low-TTL zone converges in minutes.
- Mail is decoupled from the web records in mechanism: MX routing is independent of A/AAAA changes, and the web path never touches MX, so either is changed without the other. It is not decoupled in requirement. The site needs both to be fully functional, the zone for the certificates and authenticated sending and the apex mail records for the addresses it publishes to receive on, so neither alone is a testable system.
- Outbound authentication starts permissive and tightens on evidence: the apex SPF authorizes the platform's own senders (SES for outbound, Google for mail sent from a hosted role mailbox), starting softfail with DMARC in monitor-only mode and tightening only after clean aggregate reports prove no legitimate mail would be quarantined.
- Historical content is served from the platform-controlled `archive.footbag.org` on its own CloudFront distribution and us-east-1 certificate (the Legacy Archive decision, §6.4), so no legacy subdomain is needed for it.
Requirements:

- The production distribution carries the apex and `www.footbag.org` as alternate domain names with a matching ACM certificate in us-east-1; the archive distribution carries `archive.footbag.org` with its own us-east-1 certificate.
- Records-actor: Terraform owns every record in the zone, and the operator applies them there.
- Any CAA record on the zone must authorize the issuing certificate authority before issuance is attempted, and a name taking a certificate from a different authority carries its own CAA record created in the same change as the name.
- `TRUST_PROXY` is 2 in staging and production, with no topology change at any milestone.
- Post-go-live legacy retention is limited to encrypted, non-public artifacts under IFPA-controlled access; a catastrophic-failure fallback is a read-only reconstruction from a tested encrypted artifact, never a standing legacy server.

Trade-offs:

- Apex URLs cost one redirect hop; `www` is the canonical host everywhere.
- A DNS change is not instantaneous for clients that cached the prior records; a low cache lifetime bounds this to minutes.

Impact:

- `terraform/production/route53.tf` carries the hosted zone and its records; the migration-notice flag rides the viewer-request function in `terraform/production/cloudfront.tf`, while `enable_planned_maintenance` serves the 5xx fallback and post-launch windows; no apex-redirector Terraform exists.
- GO_LIVE_PLAN.md (private GitHub repo) carries the cutover sequence itself: the zone move and registrar change, which flags flip at which step, the temporary preview name and its removal, the launch-day smoke gate, and the abort weighting. That material expires at launch and lives where it can be retired with the event.

## 6.12 Legacy Independence at Go-Live

Decision:

The migration is one coordinated production go-live. No required website, email, mailing-list, DNS, data, media, registration, or application function remains dependent on legacy infrastructure after go-live. Preparation may run in advance, but advance preparation is not phased delivery: every required service activates together at go-live, and "keep it running on legacy" is not an allowed final disposition. That is a statement about disposition, not about record mechanics: the independence of mail routing from the web records (§6.11) is about which records a change touches, never about whether both are required. Both are. Every legacy function is migrated, replaced, archived, or deliberately retired before shutdown. Post-go-live retention of legacy material is limited to encrypted, non-public recovery and reference artifacts under IFPA-controlled access.

Rationale:

- The platform is all-new and has no hard dependency on legacy technology; the cleanest design keeps it that way, concentrating complexity, risk, and coordination in one well-rehearsed event instead of an open-ended parallel operation.
- A phased production migration would keep legacy services live indefinitely, each a standing dependency on aging software, a single operator, and plain-HTTP hosts that could never safely share the platform's domain-wide login cookie.
- A single go-live gives every stakeholder one date, one requirement set, and one shutdown checklist; anything believed to need continued life is named, evidenced, and dispositioned before the switch rather than discovered after it.

Requirements:

- Every legacy function is inventoried and receives exactly one disposition before go-live: migrate, replace (Google Workspace, Google Groups, a platform feature, or another approved non-legacy service), archive read-only, or retire with notice; an unresolved active communication need blocks go-live.
- Requirements discovery works from current users and organizational participants (group owners, moderators, committee members, the people sending and receiving through each address, event organizers, the IFPA board), never from database flags or stale generated aliases alone.
- Content is preserved, not application engines: WordPress, MediaWiki, forum software, Majordomo, the legacy list server, legacy login, and legacy PHP do not remain live; selected content is copied into IFPA-controlled storage; anything not preserved gets an explicit accepted-loss decision.
- No legacy password, session, or login survives, and recovery never relies on a running legacy system: a catastrophic-failure fallback is a read-only reconstruction from a tested encrypted artifact.

Trade-offs:

- Go-live inherits more gates (discovery, replacements, archive custody) and therefore more up-front schedule risk; accepted in exchange for zero legacy tail.
- Rare post-go-live lookups read encrypted artifacts instead of a convenient live legacy system; accepted, since convenience is how indefinite dependencies start.

Impact:

- The go-live plan (GO_LIVE_PLAN.md, private GitHub repo) gates go-live on this principle; the maintainers' private tracker tracks the workstreams that satisfy it, the transfer of both the zone and the apex mail records among them.
- The decision on how the namespace is served (§6.11), the Closed Namespace decision (§6.13), the Legacy Archive decision (§6.4), the Sealed Legacy Email Archive decision (§6.5a), and the canonical email architecture (§5.5) implement it.

## 6.13 The Closed `footbag.org` Namespace

Decision:

From go-live, every name under `footbag.org` is operated by IFPA, and the platform's served set is exactly the apex, `www.footbag.org`, and `archive.footbag.org`: no pre-cutover name and no mirrored legacy name survives the go-live cutover. The Workspace tenant's own prefix domain and its aliases are IFPA's own infrastructure rather than a third party's, and their records are served from this zone rather than delegated. No Workspace function needs a DNS record under them: sign-in, administration and account recovery do not use DNS, so those records carry only mail addressed at those names. The records leave the zone once every account and group has been renamed onto `footbag.org`, at a time the IFPA secretary decides, by default at the go-live cutover. No subzone is delegated to a third party past go-live, and no name under the domain resolves to infrastructure IFPA does not control. A name IFPA wishes to retire is retired; a party wanting a name of their own is directed to a domain they hold.

Retaining any name or mailbox under the domain past go-live requires two things together, and neither alone suffices: a written technical justification, weighed against the reasons below; and written approval by both the CTO and the IFPA secretary, given with those risks stated to the retaining party. Convenience is not a justification.

Where a name under the domain resolves to infrastructure IFPA does not control, two things together bound the risk and neither is sufficient alone. The apex certificate-authorisation record permits only the authority the platform's own certificates come from, which stops any other authority issuing for a name under the domain. That authority also accepts proof of control by mail to a fixed set of system addresses at the domain, so the second half of the bound is that IFPA receives all of them: `administrator@`, `hostmaster@`, `postmaster@`, `webmaster@` and `admin@`. A name whose operator receives any one of them can obtain a certificate the record permits.

Rationale:

- Browsers offer saved credentials by registrable domain. A sign-in page on any `footbag.org` name is offered members' `footbag.org` passwords by their own password manager, so a name IFPA does not control can collect member credentials with the browser's assistance and without any member error.
- Certificate authorization is read at the closest node, so a delegated child publishing its own CAA record overrides the apex record entirely. The operator of a delegated name can obtain a publicly trusted certificate for a `footbag.org` name from any certificate authority, and it appears in the public transparency logs under IFPA's domain.
- A delegated zone publishes its own SPF, DKIM and DMARC records, which take precedence over the organizational policy at the apex. The operator can send authenticated mail from a `footbag.org` address, and the apex subdomain policy does not prevent it.
- The archive's three signed cookies carry the parent-domain scope by necessity (§6.4), and cookie domain matching is suffix matching with no exclusion syntax. Every name under the domain answering over HTTPS receives a signed-in member's archive credentials. The confinement described in §3.9 bounds what those cookies grant; it does not bound who receives them. A closed namespace is what makes that confinement sufficient.
- Domain and sender reputation, including blocklisting and mail filtering, is assessed at the registrable domain. Content on one name under the domain carries consequences for every member's mail and for the site as a whole.
- The archived legacy site contains absolute links to historical sibling hostnames under `footbag.org`. None of them is served from go-live, and the apex certificate-authorisation record publishes with the zone rather than at the flip.
- None of the above is preventable by agreement or by restricting what a party publishes, because the browser resolves and attaches credentials by name without regard to whose content is served. The control is the namespace, not the arrangement.

Requirements:

- Terraform owns every record in the zone. No child `NS` record set survives go-live under `footbag.org`, and the absence is asserted mechanically rather than left to convention.
- The apex CAA record publishes with the zone, ungated, rather than at the alias flip, because the mirrored legacy names resolve to hosts IFPA does not control from the moment delegation lands and a certificate obtained before the record exists outlives it by months. It reaches the whole domain, which holds only while no child zone exists, and it governs which authority may issue rather than who may prove control to that authority: the five system addresses the permitted authority accepts as proof are IFPA-held receive addresses for that reason (§5.5). Any name under the domain taking a certificate from another authority carries its own CAA record, created in the same change as the name itself so no ordering can separate them.
- A name serving content IFPA does not own or moderate is not published under the domain, whether by delegation, by alias, or by redirect.
- Adding a name to the served set is a design change recorded here, not an operational convenience.

Trade-offs:

- IFPA cannot offer a subdomain as a courtesy to a community project or a sponsor, and the alternative offered is a name on a domain that party controls.
- Any future use of the domain by a partner requires IFPA to operate the name itself, including its certificate and its content.

Impact:

- Any migration-window delegation, and any request to retain a name past go-live, is coordinated in the go-live plan (private GitHub repo) rather than here.
- `archive.footbag.org` retains its parent-scoped signed cookies (§6.4, §3.9) on the strength of this decision.
- The strict-transport subdomain directive commits the names beneath the host that sends it, and only the canonical host reaches the application: the apex is answered by an edge redirect that sets no security headers, and the archive is served from storage through its own distribution. So the directive reaches `www.footbag.org` and its subtree, not sibling names under the domain. A future preload submission would commit the whole domain, which is consistent with this decision rather than constrained by it.

# 7. DevOps

## 7.1 Dev/Prod Parity

Decision:

Development, staging, and production use the same application architecture, the same major service boundaries, and the same containerized deployment shape where practical. Differences are limited to environment-specific configuration, infrastructure sizing, live-vs-stub adapter wiring, and the documented runtime credential mechanism, not to divergent business logic or route behavior.

Rationale:

- Developers should be able to reproduce production behavior locally or in staging with minimal surprises.
- Reduces "works in dev, fails in prod" issues caused by diverging stacks.
- Preserves the adapter model: the code should behave the same whether it is wired to local stubs or to production AWS services.

Trade-offs:

- Configuration complexity is managed through explicit environment-scoped settings, including environment name, bucket names, sender identities, CloudFront distribution identifiers, feature flags, and Parameter Store paths under the `/footbag/{env}/...` hierarchy.
- Production Lightsail runtime access to AWS differs from local development: local development may use stubs by default and may optionally use a local AWS profile for hybrid testing, while production uses the explicit runtime assumed-role model defined by the AWS Lightsail and Credentials decision.
- Resource usage in staging may be smaller than production while still preserving architectural parity.

Impact:

- A single set of application images is used across all environments; the images are built on the operator workstation and shipped to the host (§7.4), not built by CI.
- Environment selection is done via configuration and adapter wiring, not via conditional feature implementation or alternate business logic.
- Test plans should validate that staging uses the same routes, adapters, and behavioral expectations as production.
- JWT signing remains KMS-based in production; no `JWT_SECRET` production design is introduced by this decision.


## 7.2 AWS Lightsail and Credentials

Decision:

Production runs on AWS Lightsail, but host shell access and workload AWS API access use two distinct mechanisms. For host shell access, by administrators and dev-and-testers alike, the Lightsail host uses hardened SSH, not Session Manager. SSH access exists only for documented operational tasks such as deployment, restore, patching, and incident diagnostics; it is not the general administration model for the system.

Administrative host work runs on exactly one shared non-root account with `sudo`, retained deliberately and not a deviation: it is the administrators' routine host route and the bootstrap path onto a host that has nobody on it yet, where there is no existing key to authorize a newcomer against. Each administrator reaches it with an SSH key pair of their own, authorized on it individually, so one person's access is withdrawn without touching anybody else's. An action taken on that account could have been any administrator's, which is the accepted cost of administrators having no named host account. Every other person with host access is a dev-and-tester, on a named non-root account of their own with `sudo`, on staging only. No other shared shell account exists. Shared private SSH keys are not allowed. Password authentication must be disabled, direct root login must not be the normal operator path, and port 22 must be restricted to the administrators' approved source addresses, with each dev-and-tester admitted from their own address on staging's port 2222 only.

If the cloud image or Lightsail default login account is used during first bootstrap, that account is bootstrap-only and must not remain the long-term shared administration path once the shared account holds the administrators' keys.

Host SSH has two paths and they are not peers. The routine path is direct CLI SSH from an allowed address: the administrators' declared CIDR list in the values file, which may carry multiple narrow `/32` entries or wider CIDRs to cover an administrator who roams between networks, joined on staging with each dev-and-tester's own `/32` addresses, listed in their own address parameter, one or more per person. The second is the Lightsail access path, opened by declaring the `lightsail-connect` source-IP alias permanently on port 22 in the firewall HCL, and it is the way back in rather than a path for ordinary work: it is what reaches a host when no address on the allow-list still works, when the named accounts are damaged, and when a brand-new host has nobody on it to authorize a key against. An administrator whose own address has changed edits the allow-list and applies it rather than reaching for this, and can always do so from wherever they are: the change is made through the AWS API as the directly authenticated identity, which no source address restricts, and needs no connection to a host; a dev-and-tester's addresses are set by onboarding them again, or by writing their full list through the allow-list script, which replaces it. Who may use it is decided by the AWS permission that mints its short-lived credential, so the control lives in the identity layer where it is declared in code, rather than on the host. The two paths differ in what they rest on, which is the point of keeping the second: the routine path requires the person's own public key in the host account's `authorized_keys`, while the Lightsail path does not — it returns temporary credentials for the default account, which is what lets it reach a host whose named accounts are damaged or which has nobody on it yet. That is also why the permission to make that call is the whole control, and why the job role is denied it. Host break-glass means that call and nothing else: it is made through one shared script library, only by the break-glass playbook, a pin rebuild and a host restore, each naming itself in the call so every use is attributed, and every call raises an alarm to every alarm subscriber. Routine scripts never make it, judging host keys from the operator's own pin instead.

Administrators act on AWS as the directly authenticated IAM user `footbag-operator`, described below. A dev-and-tester's AWS identity is a named IAM user of their own, and the principal that acts is a session of the job role rather than that user. Each dev-and-tester authenticates as their own IAM user and assumes one shared job role to act, so the credentials every action carries are short-lived and scoped to the job. The named user holds no service permission of its own: its single inline policy allows one action, `sts:AssumeRole`, against one role. This departs from the AWS Well-Architected security pillar, whose guidance on temporary credentials pairs the move away from long-lived credentials with a move away from IAM users in favour of federation, and whose guidance on a centralized identity provider carries no exception for an estate of this size. The departure is deliberate and is accepted as a cost rather than claimed as compliance. What the design keeps is the part that carries the weight: no human credential reaches a service directly, and the credential that does reach services expires.

The named user's access key can do nothing but assume the job role, whose sessions are bounded by that role's own policy and a four-hour expiry, as the security pillar recommends where a long-term credential must exist. Keys are replaced for cause rather than on a clock: a dev-and-tester leaving, a suspected exposure, a credential that has been somewhere it should not. Time passing is not a reason, because a rotation cadence tests a promise to perform a ritual, while a recorded owner, issue date and written procedure test a fact on the day.

Dev-and-testers assume one shared job role rather than one role each. A role models a job, not a person, so dev-and-testers doing the same job assume the same role and one policy governs them all; two roles holding the same policy would drift apart the first time only one was updated. That role carries staging and the reads a deploy makes, and reaches no production resource except to read the Legacy Archive, because deploying to production is a closely guarded operation and a contributor who develops and tests does not need it. Sharing costs no attribution, because the role's trust policy requires the session name to equal the assuming user's own user name: the trail records the person rather than only the job, answering who acted never requires opening a second identity, and a workstation configured otherwise is refused at the point of assuming the role rather than quietly logging somebody else's name. This is the security pillar's design principle of maintaining traceability, carried by the pattern AWS documents for it, a trust policy requiring `sts:RoleSessionName` to equal `${aws:username}`. It names the person for the hop that assumes the job role and no further: a job-role session that chains into the staging runtime role carries a session name the SDK generates, so an action taken under the runtime role is traced to the person through the recorded assumption of that role, not by a name it carries itself. Source identity (`sts:SetSourceIdentity`), the mechanism AWS provides for carrying the person through a chain, is not part of this design. The policy is derived from the observed usage of every dev-and-tester who assumes the role, not one of them, since a policy derived from a single person's history under-grants the others and surfaces as a permission error mid-task. A second role is warranted only when somebody needs permissions this one does not carry.

The job role holds no permission over its own definition, and that restraint is carried as explicit denials inside the policy the role itself holds, because a single-account organisation has nowhere else to put it. An organisation service control policy never applies to the management account, and in an organisation of one the only account is the management account, so the guardrails such a policy carries elsewhere are structurally unavailable here rather than merely disproportionate. The denials name the role's own definition, organisation membership and account closure, every mutation of the directly authenticated identity and its second factor, and the whole lifecycle of a dev-and-tester: creating or deleting a user, minting or revoking an access key, attaching a policy, registering a second factor. That last denial is what makes the lifecycle tooling's own refusal more than a convention, because a dev-and-tester who bypasses the wrapper and calls the API directly is refused by AWS rather than by a script they chose not to run, and revoking access is never the slower half. It follows that the Terraform tree declaring the role is applied by the directly authenticated identity rather than by the role, which its own denials keep from ever applying it. Declaring a role is privileged administration, rare and deliberate, and it is ordinary work for the identity that does it rather than an emergency. What does not change is that the role and its policy are declared in code like all other steady-state IAM, since the restriction is on who applies that tree and not on whether it exists.

A directly authenticated identity exists that does not depend on the job role being assumable. If that role or its trust policy fails, every job-role session fails with it, so a way back in routed through the same mechanism would be unavailable exactly when it is needed; the security pillar names that dependency as an anti-pattern in its guidance on establishing an emergency access process, and the same guidance sanctions a small number of pre-created identities holding long-lived credentials for exactly this purpose. That identity is the IAM user `footbag-operator`: its credentials are held by the operators who carry the whole estate, every onboarding and offboarding runs as it, and it applies the tree declaring what a dev-and-tester may do, which the job role is denied by design. It stands alongside a hardened account root rather than in place of it: root is the account's own last fallback and its custody is governed separately, but root has no least-privilege story at all and no way to act as anything narrower, so a directly authenticated identity narrower than root and broader than a scoped role is the rung between them. Because an identity that cannot resolve the failure is no use as a fallback, breadth of permission on it is acceptable where breadth of permission in a scoped role is not.

`footbag-operator` carries routine administration as well as the way back in. Its rotation runs on a named trigger: an operator leaving, a suspected exposure, a credential that has been somewhere it should not. The failure modes that count are written down, confirming one is a documented step rather than a judgement call in the moment, and the path is walked on the named triggers the operations runbook sets, so its first real use is not its first use. A dedicated emergency AWS account, organisation-level protection of the cross-account roles and a central log-archive account are out of scope at this project's size. The account root user is reserved for account recovery and billing, and its one registered MFA device is a time-based code seed held in the credential vault, so every custodian's copy of the vault generates its codes and a lost phone loses nothing. AWS's root-user guidance strongly recommends registering several MFA devices for resilience; this departs from it, because the vault's copies give that resilience without a second enrolment to keep in step. Security risks are assessed in the maintainers' private operations documentation.

The default for every run is the directly authenticated identity on AWS and the shared `footbag` account on the host, and a run acts as a named person, on both halves together, only when one flag deliberately puts it there: the wrapper, given that person's account name. Neither half is selected by an environment variable an operator must remember to export. Which host account a run connects as is decided by the SSH alias in that workstation's own `~/.ssh/config`, as `ssh -G` resolves it: no script passes `-l` or `user@host`, and no file in the repository names a person. The alias's own stanza names the shared account and is never edited by onboarding or offboarding. Accepting an onboarding adds one block beside it that applies only while the wrapper has put the run on the job role, so a wrapped command connects as the named account and every other run as the shared one; offboarding removes that block. Both show the change before making it and nothing is maintained by hand: a stanza a workstation does not carry is written by script, with the change shown first, and one it does carry is never edited. The operator's staging sudo credentials follow from it mechanically: one file per host account, each holding one credential permanently: the shared account's staging file and a dev-and-tester's single staging file, side by side on a workstation that holds both. No file ever holds a different credential at a different time, because a file whose meaning depends on when it is read gives an operator nothing to check, and the failure is a permissions error on the host that reads as a broken account. A run whose selected file is absent is refused by name rather than falling back to the other account's file, since a silent fallback attributes a dev-and-tester's work to the shared account. Production's host sudo password is never filed: a production run that reaches the host asks for it once at the terminal, or takes it from the run that started it, because a typed confirmation proves a person is present but not which person, and a password readable from a workstation file would let anyone who can read that file and reach a terminal change production. Staging keeps its file, because its data is disposable and typing a password on every staging run buys nothing. The AWS credential is selected through a profile, which the shared script library supplies for the same reason, and the only profile it ever supplies unasked is the directly authenticated identity's. The directly authenticated identity keeps the profile name every operator script already uses, and the credential behind it is unchanged, so no script, no runbook and no established operator's everyday work learns a new name. The job role takes a profile of its own, chaining from the dev-and-tester's own named-user profile, so the two never collide. Which identity a command ran as is what STS reports for the caller, never which profile supplied the credential. The directly authenticated identity remains the default for every run, and a command acts as the job role only where it has deliberately been put there, by being run through the wrapper that settles that profile and then proves the session it obtained; nothing is exported and the choice dies with the command. A run that reaches both a host and AWS derives a person's name twice over, once from each mechanism, and the two are held to being the same person: a run whose STS session name and whose host account disagree is refused before it acts, because its two halves would otherwise be recorded under two names with nothing saying so. That comparison applies only where the AWS side is a session of the job role, which is the one principal here that carries a person's name; the directly authenticated identity has no session name at all, and a runtime role's describes a workload.

An administrator who has also been onboarded as a dev-and-tester can therefore connect as the shared `footbag` account at one time and as their named account at another; any one run connects as exactly one of them: the shared account by default, the named account when the run is wrapped as that person. In the same way, they act as the IAM user `footbag-operator` in one run and as a session of the job role, through their named IAM user, in another; any one run acts as exactly one of them, the one STS reports. Holding both credentials on one workstation is a fact about the machine, never one person acting as two principals. A dev-and-tester has only their named host account and their named IAM user, and so acts only through the wrapper; an unwrapped run of theirs has no credential and fails. That is a consequence of the shared account remaining the administrators' routine host route rather than a transitional state.

A dev-and-tester is onboarded in one run by a `footbag-operator` holder, and the run is the same whoever is onboarded: a holder onboarding themselves runs it at their own keyboard and accepts on the same machine, exactly as anybody else does on theirs. That run creates their named host account and their named IAM user, puts their address on the staging allow-list, and seals what they need to the SSH public key they sent: the host account's one-time password, their access key, the account's role ARNs, and the staging host's pinned keys, which their job role is denied the call to read. It is sealed with `age`, a small open-source tool that encrypts a file to an SSH public key so that only the matching private key opens it, so nothing readable is left on any disk or in transit. The run places the sealed file in the newcomer's own home on the staging host, readable by their account alone, and nobody carries it. The encryption the estate already runs does not fit this job: AWS KMS needs an AWS identity the newcomer does not yet hold, the vault holds no personal credential and gives a dev-and-tester no access, and ballot encryption is internal to the application. The one-time password is not expired, because it is replaced by script rather than at an interactive first login: the newcomer runs one command on their own machine that fetches the file from their own host account, proves it was issued in this project's AWS account to their named IAM user before trusting anything in it, writes and proves their own profiles, pins the host, writes their SSH configuration, replaces the one-time password with one they choose, proving sudo with it, and removes the host copy. The one input it takes beyond their account name is the staging host's address, which the onboarding run prints in the command it hands over and which carries no trust, because the proven delivery must name the same address. No secret is read aloud, mailed or pasted, and no key of theirs is placed on the shared account. A lost private key is not patched: the account is offboarded and re-onboarded under the same name with a fresh key pair, and the re-onboarding refuses any key the account was retired with. A host rebuilt onto a fresh instance carries no named account, so each dev-and-tester is re-issued onto it, from the public key their onboarding card records, and accepts again; a host restored from its snapshot keeps them.

Offboarding a dev-and-tester ends every access that could do harm, and nothing more. One run retires their host account, together with any delivery left unaccepted in it, their AWS identity, the job-role sessions they already hold, and their address on the SSH allow-list, each proved ended by the step that ends it. The maintainer withdraws their GitHub and Discord access by hand, separately. Their sessions end through a deny the run writes onto the job role, limited to sessions issued before the offboarding that carry their name, so nobody else's session is cut. A staging runtime session they chained before the offboarding carries no name to refuse it by, and ends within the hour AWS allows a chained session. What they keep is what anybody has: the public code to run, and pull requests from a fork. Their own machine is not cleaned, because every credential on it is dead. No named identity has a vault entry: who holds access is read live from the host, IAM and each dev-and-tester's own address parameter, and the onboarding card in the maintainers' private tracker records who approved it, so no hand-kept copy of live state exists to drift.

The runtime role's trust policy may also list a non-host AWS principal (the IAM user `footbag-operator` on both environments, and on staging the `FootbagDevTester` role) so a workstation holding either can chain into the runtime role for read-only health probes such as the staging readiness smoke test. The chained AssumeRole derives short-lived credentials and inherits only the runtime role's narrowly scoped permissions. No second factor is used on the chained AssumeRole, which keeps unattended smoke runs possible; the bound is the runtime role's own narrow scope, which on staging reaches only staging resources.

For workload AWS API access, the deployed application does not rely on an implicit EC2-style instance role attached to the Lightsail host. Instead, production uses one or more explicit runtime IAM roles assumed through the AWS shared config/shared credentials chain. A root-owned host AWS config/credentials setup provides the source profile needed to assume the runtime role, and the deployed services use the assumed role as the runtime principal via standard AWS SDK / CLI credential resolution (`role_arn`, `source_profile`, `AWS_PROFILE`, or equivalent SDK configuration).

The authoritative production runtime principal is therefore the assumed runtime role, not the source profile, not any person's identity, and not a host-attached instance role. Runtime permissions remain narrowly scoped to only the AWS APIs the application actually needs, such as S3, SES, Parameter Store, CloudWatch, and KMS, depending on the environment and service path.

Terraform's role as the authority for IAM, firewall, and related infrastructure is established in §9.6. The host-user creation and public-key installation path may begin as documented bootstrap work but must be reproducible, reviewable, and reflected in the runbooks.

Rationale:

- The platform intentionally uses Lightsail for cost and operational simplicity, but still needs a documented host shell-access path and controlled runtime use of AWS APIs.
- For this project’s scale, hardened SSH, on separate paths for administrators and dev-and-testers, is proportionate and simpler than treating the Lightsail host as a non-EC2 managed node for Session Manager.
- Separating people's access from workload runtime access keeps the design easier to reason about and audit.
- A documented AssumeRole-based runtime model preserves temporary credentials and least privilege without removing the existing AWS integrations from the design.
- Authorizing each administrator's own key on the shared account withdraws one person's access without shared-key cleanup, and named accounts give dev-and-testers attributable host access of their own.

Requirements:

- Deploy SSH uses a pinned `known_hosts` file with `StrictHostKeyChecking=yes`. First-use TOFU is not used for production deploys; an unrecognized host fingerprint fails the deploy and forces an out-of-band fingerprint check before the operator updates the pin.
- The pin governs **every** connection to a deployed host, and it achieves that by every connection being made by a script rather than by an operator. Scripts pass `StrictHostKeyChecking=yes` and `UserKnownHostsFile` on their own command line, which outranks any configuration file, so the pin holds regardless of how a workstation is set up. No runbook, card or guide hands an operator a raw `ssh` or `scp` command against a deployed host: a hand-typed command cannot carry the pin without the operator editing their own SSH configuration, which is theirs rather than this project's, so the answer is that the command is a script. That rule is what closes the gap, not a setting on anybody's machine. A runbook step that reaches a host by hand is a defect in the runbook. One connection precedes the pin by design: a dev-and-tester's acceptance fetching their sealed delivery from their own host account, before they hold any pin. It sends no secret and writes nothing, and authenticates with their own key. The host key it meets is then checked against the pins carried inside the delivery, which the acceptance trusts only after proving with the delivered AWS key that the delivery was issued in this project's AWS account to that person's named IAM user. A host key outside those pins aborts the acceptance before anything is written.
- The pin is built by script from the cloud provider's host-key record and the environment's Terraform output, never hand-assembled. It is written for every algorithm on every SSH port the hosts listen on, since a non-default port matches only in the bracketed form, and the result is proved by reading it back rather than trusted. A hand-built pin fails silently: a malformed line is not found rather than rejected, and the symptom arrives much later as a refused connection that reads as a network fault. Beside the pin the script records which instance the keys were read from, by name, ARN and creation time. A routine check judges the pin current against that record and the provider's description of the instance, which issues no credential, so only a missing, stale or unproven pin is rebuilt from the host-key record.
- Both environments authenticate the workload the same way: a source-profile IAM user on the host chains by `sts:AssumeRole` into `footbag-<environment>-app-runtime`, with no condition on either trust, and each runtime role also names the directly authenticated user `footbag-operator` by literal ARN, permanently — that is the way back in when the job role is what failed, and AWS resolves a literal-ARN trust to the user's internal unique id, so removing it is not undone by recreating the user. The two trusts differ in exactly one principal, deliberately: staging's list carries the shared job role `FootbagDevTester`, because the reads a deploy makes are part of that job, and production's tree declares no variable that could add it. That absence is the enforcement rather than a divergence to reconcile: the role's bound, staging and the reads a deploy makes, is a property of the configuration instead of of anyone's care. The identity tree reinforces it by scoping that role's `sts:AssumeRole` grant to the staging runtime role alone, and the account-baseline check audits the pair for opposite answers — staging must name the role, and production naming it is a finding whose remedy is to remove the principal and apply production.
- The shared job role `FootbagDevTester` carries the staging deploy, its tests and the reads they make, and writes no infrastructure: every Terraform apply, staging's included, runs as `footbag-operator`, and the role only plans staging, to prove a deploy's infrastructure matches its tree. It is granted reads on staging's resources by name where a name can scope them, the staging Terraform state key and the write of its lock, the reads the operator scripts and a deploy make, read access to the dev-and-tester addresses the staging plan joins to the allow-list, and `sts:AssumeRole` into the staging runtime role alone, every other role being explicitly denied to it. Every create, update and delete of infrastructure is explicitly denied to it on every resource, so a resource whose ARN and tags cannot carry its environment is refused as surely as one that can. It never holds: any IAM write, even over staging's own principals, because that write is most of the distance to administrator; a write to any allow-list address, an administrator's or a dev-and-tester's; any permission over its own definition; any mutation of `footbag-operator`; the lifecycle of a dev-and-tester; organisation membership or account closure; the Lightsail call that mints a host-access certificate, on any instance; the firewall and delete calls on any instance not tagged staging; or attaching, detaching or releasing a static IP, because Lightsail cannot tag one and its ARN carries a generated id, so no condition could keep those calls off production's address. No second factor is used on this role or its chain; each grant is bounded instead. Every denial is simulated against the live role by `scripts/verify-dev-tester-role-denials.sh` and pinned by a unit test against the Terraform.
- systemd units run with the hardening directives appropriate to what the unit actually executes, and a documented start-rate limit so a crash loop cannot overwhelm the host. The distinction is what the unit runs, not what it manages. A unit whose command is a client for the container runtime confines only that client, never the containers it starts, because those are spawned by the container daemon and inherit nothing from the unit; such a unit takes `NoNewPrivileges=true` and `PrivateTmp=true`, and its containers are confined by the compose-level capability and privilege settings above instead. A read-only system tree does not apply to it, since talking to the runtime means writing to the runtime's socket. A unit that runs a real workload takes the full set: a read-only system tree with only the paths it writes granted back, a private temp directory, no new privileges, and home directories read-only where it reads a credential file. Every granted write path is stated literally in the unit rather than derived from an environment variable, so the sandbox and the script cannot drift apart unnoticed.
- Operator scripts that read deployed env files use a dedicated key-reader (parses one key, prints one value) rather than `sudo cat <env-file> | grep`. Cached `sudo` credentials must not flow stdin into a generic command that could leak the file contents into outputs or logs.
- Scripts that edit env files in place (sed `-i.bak` and equivalents) delete the `.bak` artifact on exit via a shell trap, so a failed script run cannot leave a credential-bearing backup file on the host filesystem.

Trade-offs:

- SSH requires opening port 22 to the administrators' approved source addresses and, on staging, each dev-and-tester's own address, and maintaining that allowlist deliberately.
- The project must document host-account and SSH-key lifecycle procedures clearly: how a public key is approved and installed, how ownership and key fingerprints are recorded, and how access is removed immediately during offboarding.
- Private keys remain in the custody of the person who holds them, administrator or dev-and-tester, and must never be committed to the repository, stored in Parameter Store, copied into application containers, or placed in shared team storage.
- If administrators' or dev-and-testers' source addresses change often, firewall maintenance is more manual than a no-inbound-port model.

Impact:

- DEVOPS_GUIDE.md (private GitHub repo) and the onboarding documentation must define the canonical SSH operating rules: the shared `footbag` account and named non-root dev-and-tester accounts, `sudo` usage, public-key installation flow, private-key custody rules, firewall source-IP restriction, host access read live from the host rather than from any stored record, onboarding steps, offboarding steps, and break-glass expectations.
- Docker and deployment configuration must mount only the required AWS config/credentials material into the containers that need AWS access, read-only, and must select the intended runtime profile explicitly.
- Parameter Store, KMS, SES, S3, and CloudWatch decisions elsewhere in this document remain valid, but their wording must refer to the runtime assumed role and not confuse it with the host operator path.
- Terraform-managed infrastructure must include the IAM roles/policies, Lightsail firewall restrictions, and any documented bootstrap inputs required by the SSH access model.

Alternatives Considered:

- Session Manager on the Lightsail host through the non-EC2 managed-node / hybrid activation path: Rejected because it adds hybrid-registration complexity (activation ceremony, orphan managed-node registrations, outbound network dependency for credential refresh), SSM Agent CVE history requiring ongoing Agent updates, and IAM privilege-minimization pitfalls, without enough compensating value for the expected single-operator workflow. Cost of the Session Manager service itself is not the driver; Advanced Instances Tier charges apply only if Advanced Instances are enabled.
- EC2 instead of Lightsail to preserve a no-inbound-port Session Manager shell path: Rejected for this stage because it increases platform complexity and moves the project away from the intentionally proportionate Lightsail-first deployment posture.
- Shared SSH private key or shared shell account: Rejected because it weakens accountability, complicates offboarding, and conflicts with the project rule against shared privileged identities.

## 7.3 Docker

Decision:

Docker and docker compose run the stack (web app, worker, test stubs) in the production container shapes with a single command, as the local container parity mode; the default local loop runs the application directly, as the Local Development decision sets out.

The minimum required Docker artifact set is:
- `docker/web/Dockerfile`
- `docker/worker/Dockerfile`
- `docker/nginx/nginx.conf.template` (rendered to `/etc/nginx/nginx.conf` at container start by `docker/nginx/40-render-nginx-conf.sh`; rendering substitutes `${X_ORIGIN_VERIFY_SECRET}` after shape-validating it as 64 lowercase hex chars)
- root `docker-compose.yml` for local development
- root `docker-compose.prod.yml` for Lightsail deployment overrides
- a documented service wrapper (for example `ops/systemd/footbag.service`) for the production compose stack

The minimum required runtime containers are:
- `nginx`
- `web`
- `worker`
- `image`

The TypeScript build emits only JavaScript, so non-compiled runtime data files (Handlebars views, static assets, IFPA rules content) reach the runtime image only through an explicit COPY in the image Dockerfile. The §1.15 convention gate verifies every runtime read resolving under the repository root has a matching COPY, so a new data dependency cannot ship a runtime image that is missing its files.

Rationale:

- Rapid onboarding for volunteers; no need to install and configure multiple services manually.

- Local environment closely matches production container environment.

Environment differences limited to:

- STORAGE_BACKEND=filesystem (dev) vs s3 (prod).

- STRIPE_MODE=test (dev) vs live (prod).

- SES_MODE=stub (dev) vs live (prod).

- AWS credentials: local stubbed adapters in development, versus the documented runtime assumed-role model in production. 

- Feature flags: May differ for testing unreleased features.

All other configuration (application code, adapters, business logic) identical across environments.

Trade-offs:

- Requires Docker installed and some familiarity with container tooling.

- Local resource usage can be higher than a bare-metal setup.

Impact:

- Repository includes docker-compose configs for dev. `npm run compose:dev` launches a working system on http://localhost.

- Dev images use local file-system and stub services in place of AWS, but interfaces remain the same.

Health Checks and Restart Policies:

All containers configured with health checks (30-60s intervals, 3 retries) and restart policies. All four containers use restart: unless-stopped, so a container comes back after an occasional crash or out-of-memory kill, and stays down when an operator stops it, a start of the service fails, a deploy or restore never reports ready, or the crash-loop breaker trips it. A failed start takes the whole stack down, and a deploy or restore whose stack does not come up stops it, so a container that cannot start fails fast to the maintenance page and its alarm rather than restarting indefinitely. CloudWatch monitors container health status, crashes and out-of-memory kills and alerts on each. A restart loop after a successful start is bounded, never left to cycle: a container with five crashes or out-of-memory kills within thirty minutes is tripped by the host's crash-loop breaker, which takes the whole site to the maintenance page for the web app or nginx and stops only that container for the worker or the image processor, keeps it down through deploys and reboots, and keeps its unhealthy alarm firing until an operator clears the trip. Docker's own retry cap is not used, because it counts over a container's whole life and does not bring a container back after a daemon restart.

## 7.4 GitHub

Decision:

CI runs the test and security checks using GitHub Actions, and the project code lives in an open-source GitHub repository. Images are not built or published by CI: they are built on the operator workstation, saved with `docker save`, rsynced to the Lightsail host so only changed layers travel, and loaded there with `docker load`. There is no image registry.

Rationale:

- Integrated with GitHub; no separate CI service required.

- The Lightsail host is too small to build images, so they are built on the operator workstation and shipped directly; an image registry would add IAM and operational complexity for no gain at this scale.

- GitHub is the standard place to store project code and track code changes.

- The primary maintainer reviews every change another contributor makes, and GitHub does not let an author approve their own pull request, so the admin bypass is what lets the primary maintainer's own changes merge.

- Green CI is enforced where a change reaches members: the production release gate refuses a deploy unless CI passed on that exact commit, so `main` carries no required status check.

- The git history is the change record.

Requirements:

- Every GitHub Actions workflow declares a top-level `permissions: { contents: read }` and elevates per-job only where required (e.g. `security-events: write` for the CodeQL job). Default-write tokens are not used.
- GitHub Actions are pinned by commit SHA (`actions/checkout@<sha>`), not by floating tag or major version. SHA bumps are approved by the maintainer, ideally through a pull request; no action runs at a mutable reference. CI runners are named by release (`ubuntu-24.04`), never `*-latest`, which moves to a new operating system on the provider's schedule.
- After launch, once the primary maintainer switches it on, the `main` branch is protected against force-pushes and deletion, and every change reaches it through a pull request that the primary maintainer reviews: the ruleset requires one approving review, and the repository-admin role alone may bypass it, so the primary maintainer can merge their own. Until then the maintainers push to `main` directly. The ruleset is committed beside `scripts/github-ruleset.sh`, which compares the live ruleset with it and puts it back when they differ. Secret scanning and push protection are enabled at the repo level.
- Each project MCP server package is an exactly pinned devDependency governed by the lockfile, and `.mcp.json` runs it from `node_modules/.bin`, never through `@latest` or an `npx` fetch. A version bump is approved by the maintainer, ideally through a pull request, not a transparent upstream change.
- Every dependency, devDependency and override in `package.json` is pinned to an exact version (no `^` or `~`), enforced by the version-pin convention gate (`scripts/ci/check_version_pins.sh`). The lockfile is the canonical source for transitive versions, and installs read it with `npm ci`. A version in `package.json`, an override among them, is changed, and a new package added (`--add`), only by `scripts/pin-npm-package.sh`, which moves that one package in the lockfile and refuses any other change to it.
- The Node and Python runtimes are pinned exactly in `.nvmrc` and `.python-version`. CI, the local runners and the workstation setup script all read those two files, so no second copy of either version exists to drift.
- Python packages are hash-pinned: each `requirements.in` names the direct dependencies and compiles to a `requirements.txt` pinning every package in the closure with its file hashes, installed with `--require-hashes`. The compiled files are regenerated only by `scripts/lock-python-deps.sh`. The requirement files and the lock script serve only the pre-go-live data-load Python and are deleted with it; the pinned runtime stays for the developer and CI tooling.
- Every Terraform tree declares an exact `required_version`, equal to the version CI runs.
- A remote image a script runs (the secret-scan container, the ZAP scanner) is pinned by digest, and a CLI a script fetches is pinned by version.
- Operating-system packages are pinned through the image that carries them (the named CI runner release, the base image digest) rather than by per-package `package=version` pins. Packages on a deployed host follow the security-patching cadence.
- ffmpeg, with ffprobe, is the one operating-system program whose version decides what the platform serves, so it runs at production's version wherever it runs. The video transcode is the malware-stripping step, and before go-live part of the media production serves is encoded off the servers: the curator seeder runs on the operator's workstation, transcodes each curated video through the application's own transcode function, the one the image worker runs, and the deploy ships the result to the media bucket as is; the legacy mirror program also encodes archive video on a workstation. The transcode tests and the development image worker also run on workstations and CI runners. Those machines carry their own operating system's ffmpeg, a different release from the image container's, so their encodes and test results would say nothing about production. `scripts/ffmpeg-pinned.sh` therefore puts `ffmpeg` and `ffprobe` shims first on the PATH of every workstation and CI runner; each runs the image container's pinned package on its pinned base, so the calling code is the same everywhere and a pin bump moves every environment together. Alpine's branch index keeps only the newest build of a package, so a pinned version can stop being installable on Alpine's schedule; when it has, the CI installer runs the version Alpine serves with a warning, rather than failing a commit that changed nothing, and moving the pin stays the maintainer's decision. The same holds for the pinned compiler packages the sqlite3 build uses, and the local runner's bare run warns when any of these pins is no longer served. No other dependency needs this: npm and Python packages are pinned by their lockfiles (Sharp carries its own image library as an npm package), and nginx runs only in its container. Staging needs no shim, since it runs the image container itself, but testing there does not cover the seeder: a server's image container transcodes only videos uploaded through the website, while the seeder encodes its videos on the operator's machine and the deploy uploads them ready to serve. After go-live the seeder and the mirror program retire, and every curated video enters through the admin upload page, on staging to test and on production for real, and is transcoded by the deployed image container; no media production serves is then encoded on a workstation except a video an archive edit adds or replaces, which `scripts/archive-edit.sh` encodes through the shim so it matches production's release; otherwise the shim serves only local development and the tests.
- Developer workstation tools are installed by `scripts/setup-dev-workstation.sh`: idempotent, installing each tool at its pinned version only when absent, verifying every download against a pinned checksum, and changing nothing without a typed confirmation. No install step is left as hand-typed commands in a document.
- A transitive dependency carrying an advisory is patched through an `overrides` entry rather than by upgrading the package that pulls it in. The alternative that tooling proposes is usually a major upgrade of the direct dependency, which is a body of work with its own risk, offered as if it were a version bump. An override states the intent exactly: this one transitive package, at this one version, for a stated reason.
- The application does not use `qs`, and its query parser is set to `simple` so that Express does not either. Express defaults `query parser` to `extended`, which routes every request through `qs` with `allowPrototypes: true` — the option that lets an attacker-supplied key name reach `constructor` and prototype names, and the stated precondition of more than one advisory against that library. Nothing here needs what it provides: every query parameter the application reads is a flat scalar, and no route, view or link uses bracket notation. Request bodies already made the same choice with `express.urlencoded({ extended: false })`. Repeated keys still arrive as an array, which is the only multi-value shape in use.
- Test-only packages (e.g. `@playwright/test`) live under `devDependencies`, never `dependencies`. Production images do not install dev dependencies.
- Repo git hooks live under `.githooks/` and are activated by `scripts/install-git-hooks.sh`, which points git at that directory, makes each hook executable, and verifies the result; git otherwise looks inside its own directory, finds only sample templates, and silently runs none of them. Activation is automatic: npm's install-time `prepare` step, `run_dev.sh`, `run_all_tests.sh` and the workstation setup script each run it. It does nothing outside a git checkout, and nothing inside a linked worktree, whose main checkout activates its own hooks. The pre-commit hook runs the staged-scope secret scan so a secret cannot be committed without the operator explicitly overriding the hook; where no scanner is available on the machine, the hook warns and allows the commit. The pre-push hook reports the open high or critical CodeQL alerts on each branch being pushed and always allows the push: patching is the maintainer's call, so a finding is a warning, never a refused push or a red build.

Trade-offs:

- None. GitHub is standard and works great.

- Some deployment steps (e.g., actual Lightsail rollout) remain scripted/manual.

Impact:

- Pushes and pull requests trigger CI pipelines that run the test and security checks.

- Deployment runbooks describe building images on the operator workstation and shipping them to the host as a `docker save` archive, rsynced so only changed layers travel, then loaded with `docker load`.

## 7.5 Local Development

Decision:

Local development supports three modes: (1) default fast-iteration mode, `./run_dev.sh`, which runs the application under `tsx` with filesystem storage and local service stubs; (2) container parity mode with Docker Compose, the same stubs inside the production container shapes; (3) optional high-fidelity mode with real AWS services for integration testing. The first two need no AWS account or credentials. Environment variables control which backend implementation is used. All environmental differences hidden behind abstraction layer.

Rationale:

- Fast default workflow: Local stubs provide instant feedback (no network latency, no AWS API calls) without requiring AWS credentials for basic development.

- High-fidelity option: Real AWS services validate actual integration behavior, email rendering, and secrets management before staging deployment.

- Flexible development: Contributors choose appropriate testing level based on what they're working on (frontend changes use stubs; payment work uses the programmable Stripe stub, whose provider records sit in one ledger beside the database that every process of the stack reads, because the live payment SDK boots only on production).

AWS Credentials:

- AWS profiles are written by the repository's scripts, never configured by hand; only operators and dev-testers hold them, and only the high-fidelity mode uses them.

- Credentials passed to containers via environment variables (AWS_PROFILE, AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY), never committed to code or baked into images.

KMS Development Environment:

JWT signing uses KMS asymmetric keys in production and ballot encryption uses KMS envelope encryption. Development supports: Default mode: local stubs (no AWS required). High-fidelity mode: local-kms (for zero-cost KMS API parity) or staging AWS KMS keys.

In development the `JwtSigningAdapter` selects its `LocalJwtAdapter` implementation, which uses a file-based RSA-2048 keypair generated on first startup at `database/dev-jwt-keypair.pem` (gitignored). In staging/production the same interface selects `KmsJwtAdapter`, which calls real KMS via the runtime assumed role. No `local-kms` Docker service is required because the adapter abstraction makes the dev impl self-contained; if a future ballot-encryption path needs API-level KMS parity in dev, a local-kms container (e.g., LocalStack) can be added behind `BallotEncryptionAdapter` at that time.

Required IAM permissions for dev profile:

- SES: SendEmail, SendRawEmail on verified test domain.

- Parameter Store: GetParameter on /footbag/development/\* path.

- KMS: Sign, GetPublicKey (JWT); GenerateDataKey, Decrypt (ballots, in dev only).

- S3: Limited to dev/test buckets only (no production access for devs).

- Stripe: no API keys in dev environments; the live payment SDK boots only on production, and payment work below production uses the stub adapter.

Requirements:

- Project AI-agent hooks (under `.claude/hooks/`) deny `git -C <path> commit` and equivalent path-form invocations, not only the unprefixed form. An agent cannot bypass the commit prohibition by changing working directory or by passing `-C`.
- Project AI-agent hooks deny unbounded `UPDATE` and `DELETE` statements (no `WHERE` clause) against the dev database, with an explicit allowlist for migration scripts. Bulk mutation is operator-explicit, not agent-implicit.

Trade-offs:

- The high-fidelity mode needs AWS credentials (staging account access); developer onboarding for the other two modes needs no AWS account.

- Must maintain both local stub implementations and real adapter implementations (doubles adapter test surface).

- Real AWS services incur small development costs (\$1-2/month per active developer for SES, Parameter Store access).

- Potential for dev/staging environment pollution if developers don't clean up test resources.

Impact:

- CI/CD strategy: CI pipeline uses local stubs for speed (test suite completes in \<2 minutes). Staging deployments use real AWS services for integration validation. Production runs the live backend for every capability whose arming switch is armed; a dark side runs its stub deliberately, which is what makes a pre-launch production clickable without a real-world side effect (§5.8).

- Stub implementations must match real AWS service behavior.

## 7.6 Health Endpoints

Decision:  
The application exposes HTTP health endpoints for use by AWS health checks and deployment automation:  
- GET /health/live = liveness check (process is running).  
- GET /health/ready = readiness check (safe to receive traffic).

Rationale:  
AWS best practice is to build health checks into every service to support safe deployments and automated recovery.

Constraints:
- `/health/live` is cheap and does not call external dependencies.
- `/health/ready` validates the two serve-traffic gates: SQLite connectivity and container memory pressure. A 503 from this endpoint (e.g. memory above the §9.5 threshold) leads CloudFront to serve the maintenance page on subsequent organic traffic.
- Health endpoints must not call Stripe, SES, KMS, S3, or any other external dependency. These are alarm-surfaced operational concerns, not readiness gates.
- Backup freshness and restore posture are surfaced via §9.4 alarms, not via readiness.

Impact:  
- Deployment runbooks and any load balancer, target health checks use these endpoints.  
- Alarms may trigger on sustained readiness failures.

## 7.7 Environment Naming Convention

Decision:

The platform uses one canonical environment name per environment (`development`, `staging`, `production`) and composes a project-prefixed form (`footbag-{env}`) only for identifiers that share a namespace with other projects or other operators. The unprefixed short form is the only name in code; the prefixed form is a Terraform composition (`local.prefix = "footbag-${var.environment}"`). The two forms are never interchangeable.

Rationale:

- AWS namespaces with cross-project collision (S3 bucket names globally, IAM users and roles account-wide, KMS aliases account-and-region-wide, Lightsail resource names account-wide) require a project prefix to prevent name collision when multiple projects share an AWS account or compete in a global namespace.

- SSH aliases live in the operator's workstation `~/.ssh/config`, which is shared across all projects the operator works on. Prefixing the alias prevents a `production` alias from another project shadowing this project's.

- Project-internal identifiers do not face the same collision pressure. `FOOTBAG_ENV` is read by an env var whose own name already starts with `FOOTBAG_`; SSM parameter paths are rooted at `/footbag/`; Terraform tag values live alongside an explicit `Project = "footbag"` tag. Adding `footbag-` to the value in those contexts is redundant noise.

- Composing the prefixed form from the unprefixed canonical name (rather than maintaining two separate constants) keeps the rule mechanical: there is one source of truth (`var.environment`), and the prefix appears wherever AWS or SSH requires it.

Requirements:

- The canonical environment values are `development`, `staging`, and `production`. No abbreviations (`dev`, `stage`, `prod`) appear as configuration values anywhere in code, schema, IaC, or operational scripts.

- `FOOTBAG_ENV` accepts only the canonical short forms; `src/config/env.ts` rejects anything else at boot, including the prefixed forms.

- `--target` accepts only `staging` and `production`, and it is the one way an operator names an environment. Every environment-specific resource a run touches (the host, buckets, parameter paths, Terraform directory, credential file) derives from it and is never named by a separate flag or variable. Every script refuses a missing value except `deploy_to_aws.sh`, which defaults to staging deliberately: it is the deploy run every day, a forgotten flag lands on the environment whose data is disposable, and production is protected by the typed confirmation every production deploy requires. A script whose subject exists in one environment only, such as the production-live marker or the cutover notice, takes no `--target`: there is no second environment for a forgotten flag to land on. `DEPLOY_TARGET` (`footbag-staging` or `footbag-production`) is internal: the deploy entry points set it for their worker scripts and refuse one inherited from the shell.

- Before a script changes or reports on a host, the host confirms its own environment: its recorded `FOOTBAG_ENV` must be present and equal to the target, or the run refuses with nothing changed. The first bring-up step records it. The host's recorded `PUBLIC_BASE_URL` is the address the post-deploy checks use.

- A deploy ships only onto infrastructure that already matches the Terraform in the tree it ships. Code and the infrastructure it needs travel in one tree but land by two acts, an apply and a deploy, and a deploy run first ships code against permissions or resources that are not there yet, failing only when a member reaches the feature. So every deploy, staging and production, plans its environment's Terraform before anything is built or shipped and refuses unless the plan is empty, naming the apply to run first; the check applies nothing. Terraform's own plan is the comparison, so nothing is recorded to keep in step, and values-file changes and edits made outside Terraform are caught too. A plan needs the environment's values file from the private operations checkout: on production its absence is a refusal, since only `footbag-operator` deploys production; on staging, a dev-and-tester's machine never holds it, so their deploy proceeds and says on every run that the check did not run, and a maintainer's next staging deploy makes it.

- Terraform composes the prefix exactly once per module: `local.prefix = "footbag-${var.environment}"`. AWS resource names use `${local.prefix}` (or interpolate `var.environment` via `local.prefix`); they never hand-write `"footbag-production"` as a literal.

- SSM parameter paths use `${local.ssm_prefix}/...` where `local.ssm_prefix = "/footbag/${var.environment}"`. The path interpolates the unprefixed name; the project is already in the literal `/footbag/` segment.

- Tag values use `var.environment` (unprefixed). The `Project = "footbag"` tag carries the project identity separately.

- IAM user, role, and policy names; KMS aliases; S3 bucket names; Lightsail resource names; and CloudFormation/CloudWatch identifiers use `${local.prefix}-...` (prefixed).

- SSH aliases in `~/.ssh/config` are `footbag-staging` and `footbag-production` (prefixed); operator-facing documentation never references unprefixed alternatives.

Trade-offs:

- Two visible forms (short and prefixed) require a one-time rule to learn. The trade-off is acceptable because the rule is mechanical (prefix added in shared namespaces, omitted in project-scoped namespaces) and the alternatives are worse: unifying on the unprefixed short form causes S3 bucket name collisions globally and IAM collisions account-wide; unifying on the prefixed form produces redundant identifiers (`FOOTBAG_ENV=footbag-production`, `/footbag/footbag-production/...`, `footbag-footbag-production-runtime`).

- The composition rule depends on `var.environment` being the only canonical input. A module that introduces a second separate `environment` variable or a hard-coded `"footbag-production"` literal breaks the rule and must be refactored.

Impact:

- Adding a new environment (e.g., a pre-prod or QA environment) is a single Terraform input change plus an SSH alias addition; the prefix and SSM-path composition follow automatically.

- New AWS resources land with the correct prefix by default because they use `${local.prefix}`. Hand-written literal names are a review-time smell and must be changed to the composition.

- Operators who maintain SSH config across multiple projects can keep all alias names project-prefixed without conflict.

- The shared target check enforces `--target`, and the host's recorded environment confirms the host a run reached.

## 7.8 Security Patching

Decision:

Patching runs on the System Administrator's judgment, never on a schedule. Whenever they choose, they run the on-demand vulnerability report, which checks every pinned version against published advisories and ranks each finding by known exploitation and exposure; they pick the versions to patch, and a person reviews each bump before it lands. No scan of the project's own runs on a schedule, GitHub's vulnerability alerts watch the pinned dependencies, and no bot opens a version bump. The procedure lives in DEVOPS_GUIDE.md (private GitHub repo), "Routine Security and Platform Operations".

Rationale:

- The practice follows AWS Well-Architected's "Perform vulnerability management" (SEC06-BP01), with on-request scans in place of continuous ones. Fixes are made on a best-effort basis with no deadline, the most urgent first: a known-exploited flaw on a publicly exposed system ahead of the rest.

- A bot that opens version bumps replaces a deliberate review step with an unreviewed upstream change, which is the opposite of why dependencies are pinned at all.

- Vulnerability alerts open no pull request and change no code, so every bump stays a person's reviewed decision, while an advisory published against a pinned package reaches the maintainers between on-request reports.

- Once production is live its database is the only copy of members' data, so every way back from a patch must keep every write: the snapshot recovers the host, and the backup proved after the stop holds every write up to it. Checking the host against main's tip rather than the deployed commit keeps the host and the code CI proved in step, and allows a code rollback without moving the host.

Requirements:

- Dependency versions are reviewed and bumped by hand. No bot opens or merges a version bump.

- A new version is taken only once it has been published for at least seven days, so a faulty release has been found and withdrawn before it reaches the project. The maintainer may take a younger one: a fix for a flaw known to be exploited on a publicly exposed system, taken as soon as it is published and reviewed, or any release the maintainer chooses to take early. `scripts/pin-npm-package.sh` and `scripts/bump-tool.sh` refuse a younger npm version or Amazon Linux release unless told to take it early.

- Only the System Administrator decides when a pin moves. No script refuses to work, and no tracker card is opened, because a newer version exists.

- Patching happens when the maintainer decides. Repository vulnerability alerts are on and email the maintainers when a pinned package gains a critical or high advisory; Dependabot security-update pull requests are off. The advisory and staleness reports over the pinned versions run on request.

- The dependency audit reports advisories at moderate severity and above, and the pull-request dependency review inspects what each change introduces. Both report as warnings and never fail CI: an advisory is published upstream on its own schedule and can land on a commit that changed nothing, so acting on it is the maintainer's patching decision, not a red build.

- Host operating-system packages and container base images are patched when an advisory or an upstream fix applies to them, with the health endpoints and logs verified after any restart.

- A patch reaches production by the release path: the changed pins land on main with CI green, are deployed and proven on staging, then ship to production through the release gate. Once production is live, staging runs a copy of production's database and production takes the patch as a code-only deploy; a dependency change that needs a schema change arrives as a numbered migration.

- A host release moves with `scripts/step-amazon-linux.sh`, staging first. On production the step holds the release gate, takes a manual instance snapshot and a proved database backup, stops the service behind the maintenance page CloudFront serves for any origin error, reboots when the new kernel or core libraries need it, and reports success only once the host matches the pins and the readiness endpoint answers.

- Every production deploy compares the host with the pins at the tip of main and refuses on any difference, so production's host is stepped as soon as staging proves a host-pin bump. Patching never moves a host in use backwards: its only way back is the snapshot taken before the step. A new host is brought to the pinned release whichever side of it its image boots, so building one never requires the pin to move. A code rollback to an earlier commit reaches production only after that commit is deployed and proven on staging on the same host versions.

- Every production deploy and production host step reminds the operator that the commit and host versions must already be proven on staging. The reminder reads nothing from staging.

Trade-offs:

- Bumping by hand is slower than merging a generated pull request. The project accepts the delay in exchange for every dependency change being read by a person before it lands.

- Between merging a host-pin bump and stepping production, production deploys are refused. The project keeps the window short by stepping production as soon as staging proves the bump.

Impact:

- Patching is System Administrator work, assigned to the System Administrator patching story in DEVOPS_GUIDE.md (private GitHub repo).

## 7.9 Production Release Gate

Decision:

Only `footbag-operator` deploys production, and production ships exactly what continuous integration proved: a clean tree whose HEAD is on the canonical repository's main, with CI's aggregate check green on every run for that commit. CI and the local run carry the same tests, so that green tick is the test proof, and no deploy runs the test suite itself. Anything less is refused, with one exception before go-live: while the production-live marker reads exactly false and the cutover log names no release-candidate tag in the commit's history, CI that has not finished is a warning, so testing on production does not wait for it; from the freeze tag every production deploy, the final member load included, waits for CI to finish green. Red CI is still refused, and the launch sequence requires green CI before the final member load. A HEAD that is an earlier commit of main is a rollback to a commit CI already proved, and is allowed with a warning. Before go-live production has exactly two modes: code-only, and code with a database built in the run from committed inputs (all the data except the test personas, never the legacy mirror or dump); once production is live it is code-only, with schema changes arriving as numbered migrations. Staging is no part of a production release: what staging runs, and whether the read-only staging checks passed there, neither stop nor warn on a production deploy. Every path that ships code to production checks the rules before it touches a host, and also refuses a verification or safety step switched off, a test seam set, and, on a deploy that ships a database, any data-quality check failing on the database it built or any development residue in it. Staging is held to none of it, because staging is where uncommitted work is tried.

Rationale:

- A production release is proven by the commit itself: CI on that exact commit. Uncommitted or unpushed work has no test record anywhere, so it never reaches production. Staging is where uncommitted work is tried, so its state is no evidence about the tree being released.
- The read-only staging checks read a deployed environment, so they need at minimum the dev-tester role, which the IAM user `footbag-operator` also holds: an operator runs them directly, and a dev-tester through the dev-tester switch.
- Switches that serve staging iteration become risks on production, where skipping a check or killing a database lock holder unasked acts on real members' data.
- A production database is built in the run it ships from, never reused from a local file, because a local database can carry test personas and development settings.

Requirements:

- One sourced library holds the rules. A standalone check previews them on request, and the production deploy entry point and each script it hands off to run them before touching a host, so a script reached some other way is held to the same rules.
- A production deploy refuses a working tree that is not clean, a HEAD that main does not contain, an origin other than the canonical repository, a canonical main that cannot be fetched, a CI aggregate check that is not green on every run for the commit (finished red, still running, or unreadable), a test seam, and a built database that fails any data-quality check or carries development residue. It warns, and goes on, only for a HEAD that is an earlier commit of main, and, while the production-live marker reads exactly false and no release-candidate tag is logged in the commit's history, for CI that has not finished. A cutover log or tags that cannot be read count as a logged tag.
- A production deploy refuses `SKIP_SMOKE`, `FOOTBAG_SKIP_SCHEMA_DRIFT_CHECK`, `FOOTBAG_KEEP_DB_ACK_SCHEMA_DRIFT` and `FOOTBAG_AUTO_KILL_DB_LOCK_HOLDERS`, and refuses the gate's own test seam.
- A code-only deploy refuses a deployed schema it cannot read, and one missing a table or column the release's `schema.sql` has. On production the host half takes this comparison as root before promoting, on every code-only deploy, so a stopped or crash-looping stack is checked too; a database holding more than the release knows, as a rollback past an additive migration meets, passes. Once the production-live marker reads anything but exactly false, a production deploy refuses a release without the frozen schema baseline (`database/baseline-schema.sql`), and the host half refuses one whose baseline is not the schema the database was built from (the ledger's baseline row).
- A production deploy refuses every database mode but the one that builds all the data from committed inputs in the run: a rebuild from the legacy mirror, a rebuild without the member intake, a reused local database, and the test-persona flags are refused, in the deploy entry point and again in the orchestrator behind it.
- No test writes to a deployed environment. The staging checks are read-only, and the check after a production deploy is an operator-run browser pass that signs in as nobody and submits nothing.
- The OWASP ZAP scan of the local stack runs before a production deploy, not in every local run: it is report-only and slow, and the blocking security probes that run every time cover the same ground. It is an operator step the gate does not enforce, and a scan stopped at its time limit reports NOT RUN, which is not a clean scan. The dependency audit is the same kind of check, report-only and read from the live registry, so it too runs before a production deploy rather than in every local run; CI reports it on every push.

Trade-offs:

- A defect that only a deployed environment reveals is first met on production rather than on staging; the post-deploy smoke gate against production and the anonymous production browser check are what catch it.
- From go-live, every production change, an urgent fix included, waits for a push and a green CI run. The incident levers (the payment and bulk-mail pauses, a host restart, a database restore) need no deploy, and a rollback to an earlier commit of main needs no new CI run.
- The gates the local run carries and CI does not (the pentest harness, the pre-go-live data-load Python, the two real-data rows, the machine-local harness check) are proved on a workstation only; each is recorded with its reason in `scripts/ci/check_ci_parity.sh`.

Impact:

- The production procedure is: the change committed and pushed to main, CI green on every run for that commit, the standalone check, the production deploy, then the anonymous production browser check. The runbook lives in DEVOPS_GUIDE.md (private GitHub repo), and `docs/TESTING.md` owns what each test tier proves.

# 8. Logging, Monitoring & Abuse Prevention

## 8.1 Structured Logging

Decision:

Application logs structured JSON to stdout/stderr, aggregated into CloudWatch Logs; development prints the same entries as plain text. All log entries include: timestamp, level, message, and structured metadata. Every entry written while handling a request also carries a correlation ID, with which the operator finds all the entries one request produced, in nginx's access log and in the application's, and, once known, the signed-in member's id. Every entry a scheduled job writes carries its job-run id. An unexpected error's entry carries the error's class, code and stack, redacted like every other field.

The application log is the technical operator's record of what the running site did and what went wrong, and the application's only source of alarms. It is not the record of who changed what: that is the audit log (Immutable Audit Logs with Privacy-safe Fields). A failure affecting a member that needs an audit entry is written to both.

An error entry means a person must act, and it raises the operator alarm. A failure nothing will retry is an error, unless the person it affected was told and can retry, or a work item was opened for it. A degraded dependency the visitor can retry past, such as a busy database, is a warning, and a mistake in what a client sent is neither.

Rationale:

- JSON enables programmatic parsing and querying in CloudWatch Insights.

- Correlation IDs trace requests across layers.

- stdout/stderr follows 12-factor app principles.

- CloudWatch provides managed aggregation without operating log infrastructure.

Trade-offs:

- JSON logs less human-readable than plain text for casual inspection.

- CloudWatch costs scale with log volume (mitigated by retention policies).

- No sophisticated log analysis tools (ELK stack).

Impact:

- All services use shared logger module with consistent structure. The image worker, which carries none of the application's configuration, writes its own entries in the same format through the same redaction.

- CloudWatch retention policies configured per log group.

- Troubleshooting relies on CloudWatch Insights queries.

- Logs MUST redact tokens, JWTs, cookies, Stripe secrets, webhook signatures, AWS access key IDs and secret access keys, the value of `SESSION_SECRET`, raw JWT cookie values, and any §3.8 single-use account-security token (email verify, password reset) regardless of whether the token appears in URL path, query string, or request body; use allowlist logging; never log raw email or full message subjects. KMS key ARNs are not secrets but should not be logged at request scope.

- An emailed link carries its single-use token in the query string, never the path: CloudFront's access log records the path of every request and leaves the query string out.

Requirements:

- AWS CloudTrail runs as one multi-region trail recording read and write management events, with log-file validation on, delivering to its own bucket, `footbag-production-cloudtrail`, and to the CloudWatch log group the security alarms read. The bucket is versioned and SSE-S3 encrypted, deletes each object automatically 365 days after it is written, by a lifecycle rule that also removes superseded versions after 30 days, and its log group drops entries after 90 days, and its policy admits writes only from this account's trail and denies object and version deletion to every principal; neither the runtime role nor the dev-and-tester role holds any grant on the bucket or the log group. No data events are recorded: object-level activity is analysed by GuardDuty's S3 protection, which reads those events without storing a second log nothing queries. The trail is watched as well as kept: alarms fire on root use, console sign-in failures and sign-in without MFA, IAM writes, KMS key disable or scheduled deletion, KMS and Parameter Store errors, host access minted, any change to the trail, its bucket, its log group or the alarm path itself, and any change to the retention, replication, access or encryption of a production backup bucket or the bucket it copies; and high-severity GuardDuty findings and every active Access Analyzer finding reach the alarm topic.
- A separate log-archive account, Object Lock in compliance mode, and MFA delete are not used: the first costs an organisation member account and permanent cross-account access separation, the second cannot be undone for the retention window, and the third cannot coexist with lifecycle expiry; all three defend only against a compromised operator credential, which is an operational concern handled by the operator access posture rather than by this design. Customer-managed KMS encryption of the trail is not used, for the reason the encryption decision gives: the same administrator would hold both bucket and key.

## 8.2 Monitoring and Alerting

Decision:

CloudWatch metrics and alarms monitor key system health indicators: application errors (5xx rates, exceptions), Lightsail instance health (CPU, memory, disk, CPU burst capacity), each container's memory, crashes, out-of-memory kills and health, site availability from outside, rate-limit refusals, S3 operation failures (which surface through the application error alarm), SES bounce rates, backup failures, scheduled-job failures and missed runs, Stripe webhook processing failures. SNS topics deliver alarms to the administrator mailbox, including alarms on KMS errors (auth signing, ballot encryption) and on denied Parameter Store access; critical alarms also reach the operations group's mailbox through a topic of their own.

Rationale:

- CloudWatch native integration with AWS services requires no additional infrastructure.

- Threshold-based alarms catch operational issues before user impact.

- SNS provides reliable notification delivery.

Trade-offs:

- No sophisticated APM (Application Performance Monitoring).

- Manual investigation required after alarm fires.

- CloudWatch limited compared to commercial monitoring platforms.

Impact:

- Alarm configuration documented in infrastructure-as-code.

- On-call procedures reference specific alarms and runbook responses.

- Metrics inform capacity planning decisions.

## 8.3 Rate Limiting and Abuse Prevention

Decision:

In-process rate limiting via an in-memory bucket service (not a route middleware; see the Layered Architecture: Controllers, Services, Middleware, Adapters section): the credential and identity-discovery actions, and those that spend money, storage or other members' attention at scale, are bucketed per action and request-derived key (per-member, per-IP, per-target), with bucket sizes and windows from system config: sign-in, registration, verification resend, password reset and change, claims, uploads and media reports, member search, broadcast announcements, and payments. A signed-in member's other writes take no bucket; they are bounded by the verified account, the submitted-twice guarantee, and an administrator's power to suspend the account. App-side rate limiting state (including IP-based counters for login/reset) is kept in memory only: no counter and no key is persisted to the database or written to a log. Each refusal writes one warning line, which feeds the refusal-count metric. It names its action and carries the correlation ID and signed-in member's id every request's entries carry, never the query or the IP. Cloudflare Turnstile CAPTCHA gates login, register, password-reset, and verify-email-resend form submissions; the server verifies the Turnstile response token before any DB read. Turnstile runs in Managed mode (Cloudflare-recommended default), which completes without user interaction for low-risk sessions and escalates to a checkbox challenge for higher-risk sessions. AWS Shield Standard, automatic on the CloudFront distribution, covers volumetric L3/L4 DDoS at no additional cost. A CloudWatch origin-spike alarm notifies the operator when sustained per-minute origin request volume exceeds the configured threshold. No edge-layer application abuse rule engine. No managed WAF or AI-based bot detection beyond Turnstile's risk scoring. The bucket store is bounded twice: expired buckets are swept on a schedule amortised across ordinary writes, and a hard ceiling evicts when a flood outruns the sweep. Every bucket is judged against its own action's window, because one store holds all of them and the windows differ by action. A caller may also set a cooldown, a lockout that outlives the counting window and runs from the attempt that crossed the ceiling; login uses one, so the penalty for exhausting the attempts does not shrink the later in a window an attacker starts. A completed password reset clears that account's sign-in buckets, because it proves control of the mailbox and replaces the password they were protecting. A bucket serving a cooldown counts as actively refusing and is not evicted. Eviction takes buckets that are not refusing attempts ahead of any that are, so reaching the ceiling can never clear a limit that is actively being enforced. A free account's first club join is the one self-service way to Tier 1 benefits such as media upload, so the club's co-leaders are its human check: their join email asks them to report a name they do not recognise, and a club with no co-leader refuses a join from a member without Tier 1 benefits.

Rationale:

- In-process limiting protects origin from overload.

- Per-IP and per-user limits cover different attack vectors.

- Shield Standard handles volumetric DDoS at the CDN edge for free.

- Turnstile operates at the form boundary on the credential and identity-discovery endpoints, regardless of how request load is spread across IPs. Chosen over hCaptcha for unlimited free volume, no user-data resale, and Cloudflare-managed risk scoring.

- Managed mode chosen over Invisible mode because Managed renders a visible spinner that gives users a recovery affordance (a checkbox challenge to click) when risk scoring escalates, while Invisible mode has no failure UI for users blocked by privacy tools or accessibility software.

- The CloudWatch origin-spike alarm is the detective backstop for general traffic floods that bypass form-based gates, such as unauthenticated GET storms. Application controls block; the alarm escalates anything that gets through.

- A managed WAF is not used: Shield Standard, Turnstile, in-process rate limiting, and the structural app controls (parameterized queries, CSP, Helmet, origin-pin CSRF, anti-enumeration) cover the need, and managed-rule false positives on legitimate long-form text would add recurring tuning burden.

Requirements:

- Authenticated member-search endpoints enforce a search-specific rate limit (per-IP and per-member quotas) stricter than the baseline anonymous/authenticated limits, defending against scraping the member base at the legitimate-traffic threshold without exceeding it.
- A member-search rate-limit hit writes an application-log warning naming the actor member id, never the query; abusive search patterns show in the logs without any read being recorded (Every GET Is Read-only).

Trade-offs:

- Legitimate users behind shared IPs may hit anonymous limits.


- The origin-spike alarm escalates to the operator rather than auto-blocking.

- Turnstile depends on a third-party service. Fail-mode is fail-closed with an alarm: if the siteverify endpoint is unreachable or the secret cannot be read, the form submission is refused with a 503 and a `Retry-After` header, never let through, and a warning log line raises the operator alarm. A Cloudflare outage therefore blocks sign-in, registration and password reset until it clears, and the form boundary stays guarded throughout.

- Turnstile may escalate to an interactive checkbox for users on privacy-hardened browsers, Tor, or accessibility software, adding friction for a small fraction of legitimate users.


Impact:

- Rate limiting configuration tunable via system config.

- CloudWatch tracks rate limit hits for capacity planning.

- Upload operation caps (application-level, per member) are admin-tunable via `system_config_current`; the normative default values live in USER_STORIES.md "Configurable Parameters" / DATA_MODEL.md "Seed Data" (`photo_upload_rate_limit_per_hour`, `video_submission_rate_limit_per_hour`).

- In-process counters of operations per member are memory-only.

- Turnstile site key rendered server-side into the protected forms; secret key held in Parameter Store (read at boot, never logged); siteverify called server-side from the route handler before any DB read, except the password-reset repeat check (Every State-changing Action Is Safe to Submit Twice).

- CloudWatch origin-spike alarm fires to the existing operator SNS topic, the one every other platform alarm uses.

## 8.4 Content Moderation Policy

Decision:

Moderation is human: members flag and administrators decide, as specified in `M_Flag_Media` and `A_Moderate_Media`. No automated or AI content moderation runs, and every moderation action is logged immutably.

Rationale:

- Community-scale content volume manageable via manual review.

- Member flagging leverages community self-regulation.

- Transparent moderation maintains trust (all actions logged, with any reason given).

- AI moderation complexity and cost unjustified.

Trade-offs:

- Inappropriate content may remain visible until flagged and reviewed.

- Admin workload scales with content volume.

- No proactive detection of problematic content.

Impact:

- Moderation actions recorded in audit logs.

- Future AI moderation could augment, not replace, this system.

# 9. Performance, Cost and Scalability

## 9.1 Performance Target Architecture

Decision:

All query operations target less than 1 second response time (an optimistic goal not a promise).

Rationale:

- 1-second threshold provides acceptable UX for community site.

- Server-Side Rendering: HTML rendered on the server and delivered immediately. HTML is never edge-cached; CloudFront caches static assets and media at edge locations.

- Lightweight JavaScript: plain per-page scripts are intentionally small. Fast parse and execution time avoids heavy framework overhead.

- SQLite has low latency compared to database server alternatives.

- Important: JavaScript downloads, parses, and executes on all devices. Performance gains come from lightweight JavaScript (fast parse), not from maintaining a no-JavaScript path.

Trade-offs:

- Performance degrades linearly with data growth.

- Complex queries (multi-attribute searches) may approach or exceed 1-second target.

- No text search capability beyond substring matching on names, which ignores accents.

Impact:

- Query implementations must be profiled against 1-second budget.

- User expectations set for "adequate" not "instant" performance.

## 9.2 Cost Constraints

Decision:

Target operational cost: \$50-100/month. Single Lightsail instance (\$24/month), S3 storage/transfer, CloudFront, SES. No high-availability cluster, no managed database, no sophisticated monitoring tools.

Rationale:

- Cost ceiling sustainable on volunteer-run organization budget.

- Single-instance simplicity dramatically reduces infrastructure costs.

- AWS managed services (S3, SES) eliminate operational overhead.

- Community scale doesn't require enterprise infrastructure.

Trade-offs:

- Single point of failure (instance outage equals site down).

- Manual intervention required for scaling beyond single instance.

- Limited monitoring compared to commercial APM solutions.

- AWS Cost Anomaly Detection is not used, which departs from the Well-Architected cost optimization pillar's anomaly notification practice (COST01-BP05): spend is one fixed-size instance and a few metered services against one ceiling, so the budget's forecast notification and the estimated-charges alarm already report an unexpected rise within the month.

- Performance ceiling constrained by vertical scaling limits.

Impact:

- Infrastructure decisions evaluated against cost impact.

- Monitoring tracks actual spend vs budget.

- Future growth may require architectural changes if costs exceed ceiling.

- Spend is watched by two controls against one ceiling: an AWS Budget that mails the operator, and the operations group once its address exists, on actual and forecast spend, and a CloudWatch alarm on estimated charges that raises in the application so an administrator acknowledges it on record. The budget warns on a forecast, before the money is spent; the alarm carries a state, so it reaches an administrator, records the acknowledgment, and clears when charges reset at the month boundary.

## 9.3 Scalability

Decision:

Vertical scaling only (up to 8GB RAM on Lightsail). No horizontal auto-scaling, no multi-instance architecture.

Rationale:

- Community traffic patterns (hundreds of active users) fit single-instance capacity.

- Vertical scaling simpler operationally than horizontal (no load balancer, session management, distributed state).

- File-based storage on S3 separates data from compute (instance replaceable).

Trade-offs:

- Hard capacity ceiling (8GB instance max on Lightsail).

- Downtime required for vertical scaling (instance recreation).

- No automatic response to traffic spikes.

- Future horizontal scaling requires architectural changes (load balancer, session management, stateless design already supports this).

Impact:

- Capacity planning based on single-instance limits.

- Traffic growth monitored against vertical scaling headroom.

- Migration to multi-instance architecture documented as future decision point.

## 9.4 Backup and Recovery

Decision:

Three backup operations provide data protection with minimal cost. Two protect the data; the third protects the machine it runs on. This approach balances cost (roughly \$3/month total at steady state: about \$1 for the database backup stream and about \$1 per host for the instance snapshots) with comprehensive protection.

Continuous Database Backup (every 5 minutes):

Purpose: Fast recovery from common issues (corruption, bugs, accidental deletion).

Process: A host systemd timer executes: (1) `VACUUM INTO` writes a consistent snapshot from one read transaction, the write-ahead log included, (2) upload to the primary S3 bucket with retry (3 attempts, exponential backoff), (3) update the health timestamp and emit the backup-age and consecutive-failure metrics.

Retention thins with age rather than keeping every snapshot for one flat window. Each upload lands in the fine-grained stream; the first of each hour and the first of each day are additionally copied into an hourly and a daily generation, server-side. Lifecycle rules keep the fine-grained stream for two days, the hourly generation for a month, and the daily generation for just over a year. Each object is a complete database, so any one of them restores on its own with no chain to replay. A promotion that fails leaves the run successful, because the snapshot is already safe and the next run in the same window promotes in its place; a promotion failing on every run for an hour raises its own alarm, because that is the state in which the generations stop advancing and the recovery window collapses to the fine-grained stream's two days.

Cost: about \$1/month, storage and cross-region transfer together. The generations are what make that figure reachable: holding every snapshot at full granularity for a month is roughly a hundred gigabytes of near-identical copies, and it still leaves nothing at all to restore from once the window passes.

Recovery: RPO 5 to 10 minutes for the most recent point, which the generations never affect. Reaching further back, the granularity available is what the generation for that age retains: within two days, the fine-grained stream; within a month, the nearest hour; within a year, the nearest day.

Cross-Region Disaster Recovery Replication (continuous):

Purpose: The data survives the loss of the primary region.

Process: S3 replication copies every generation from the primary snapshots bucket to the backup region as it is written. The fine-grained stream goes to its own unlocked bucket, which keeps two days to match the primary's window, under S3 Replication Time Control, which delivers within 15 minutes; an alarm fires when delivery runs 15 minutes late. The hourly and daily generations go to a second bucket with Object Lock in governance mode and its own lifecycle rules. The stream stays out of the locked bucket because Object Lock holds every object it receives for the full retention window, so a snapshot every few minutes would buy ninety days of near-identical copies.

No backup job, scheduled sync or cron process copies snapshots between regions, exactly as none copies media. The object store's own replication does it, so no platform code participates, there is no run to record and no job status to show. A scheduled job would duplicate a native mechanism and add a failure mode the native one does not have. What is watched instead is the replication itself: failure and sustained backlog each raise an alarm, because the object store never retries a failed replication.

Cost: Marginal, and dominated by the transfer rather than the storage.

Recovery: losing the whole region costs at most the five-minute backup window plus replication lag, which Replication Time Control bounds at 15 minutes and an alarm watches. Every other failure restores from the primary bucket at the 5-to-10-minute figure above.

Host Snapshots (daily):

Purpose: Host-level recovery. The two operations above protect the database and nothing else. Everything on the instance that is not the database is hand-bootstrapped and declared nowhere: Docker, the systemd units, the runtime environment file, the AWS credential files, the pinned host key. Without a host snapshot, losing the instance means rebuilding it by hand before any database restore can begin, which makes the "rapid recovery" that §9.7 accepts single-instance architecture in exchange for unavailable in the one scenario that most needs it.

Process: Lightsail automatic snapshots, enabled as an `add_on` on the instance in Terraform. Daily, seven retained, incremental across successive snapshots. Scheduled away from the deploy window so a snapshot never captures a half-migrated database.

Cost: billed on space actually used at \$0.05/GB-month; approximately \$1/month per host.

Recovery: restore the instance from a snapshot and reattach the static IP, then restore the database from its own backup stream to close the gap since the snapshot. RPO for the host is 24 hours, which is appropriate because host state changes only on deploys and bootstrap actions, not continuously.

S3 bucket configuration: point-in-time recovery comes from the snapshots themselves, each written under its own timestamped key and aged out by the lifecycle rules for its generation. Versioning is enabled on the primary backup bucket as a safety net against an overwrite or a stray delete, with its own expiry for superseded versions, a week for the fine-grained and hourly generations and 90 days for the daily one, because in a versioned bucket every lifecycle expiry or delete leaves the snapshot behind as a superseded version, and past the cross-region copy's 90 days the daily generation has no other copy; it is not the mechanism that provides the recovery window. The cross-region bucket for the hourly and daily generations uses Object Lock in governance mode, so the application and every ordinary credential cannot remove a copy, and carries lifecycle rules matched to that lock; the cross-region bucket for the fine-grained stream is unlocked and expires its copies after two days. Cross-region protection is provided by continuous replication of every generation.

Container shutdown (SIGTERM): On shutdown signal, the application performs graceful shutdown to prevent data loss: (1) Stop accepting new requests. (2) Wait for in-flight transactions to complete (30-second timeout). (3) Execute PRAGMA wal_checkpoint(TRUNCATE) to commit final transactions. (4) Close database connection cleanly. (5) Exit. Once the containers have stopped, the host's service unit takes one final backup of the quiescent database. This ensures no data loss during planned restarts or deployments.

Backup failure handling: Retry with exponential backoff and random jitter (3 attempts: delays of up to 1s and 2s, each at least half that). Alert CRITICAL after 3 consecutive failures. CloudWatch alarm if backup age exceeds 15 minutes. This ensures operators are immediately aware of backup issues.

Recovery procedure: Download the latest S3 snapshot, confirmed newest by the data it holds rather than by its name alone, run PRAGMA integrity_check to validate database integrity, replace local database file only once the database being replaced is proved off the host, by its final backup or, where the backup refuses it, by uploading it as it stands, re-apply the recorded erasures while the application is stopped (a replay that does not complete leaves it stopped), restart application containers, verify health endpoints return OK. Target RTO (Recovery Time Objective): ~5 minutes from failure detection to service restoration. On live production the restore refuses a snapshot that does not hold the database's newest audit row, naming the writes it would discard, unless the operator declares that loss with the exact newest audit time the refusal printed; one host-wide lock keeps a restore, a code deploy and a rebuild from running at once.

Continuous replication verification: CloudWatch alarms watch the S3 replication metrics on every rule that carries a snapshot, media or archive object to its off-region copy, and each failed replication also lands on a dedicated queue as an event naming the object key and the reason. The failure alarms sit in the primary region with the source buckets; the backlog and latency alarms sit in us-west-2, because S3 publishes those metrics only in the destination bucket's region. S3 does not retry a failed replication, so recovery is re-uploading the object or running a batch replication job to clear the backlog. An alarm also fires when the hourly snapshot tier has replicated nothing for three hours, because silence on that stream is the only sign a rule was lost or disabled. A read-only check reads the hourly and daily copies and each copy's Object Lock, and fails on any delete marker in a snapshot bucket that the bucket's own lifecycle expiry does not explain, since a marker hides the backup beneath it while every alarm stays healthy. Objects written before a rule exists are copied by a batch replication job.

Restoration drills, run when there is a reason (before go-live, after any change to the backup or restore path, after an incident that touched the database): on the production host, `scripts/restore-db.sh --drill` restores a snapshot from the primary bucket or the off-region bucket into a scratch copy that is never served, verifies its integrity, confirms the member and payment data answer queries, records how recent the restored point is and how long the restore took, and destroys the copy. Production data never leaves the production host for a drill, and no person handles it. Each drill's results are recorded and the runbooks updated from what it found. These drills validate that recovery procedures work correctly and identify gaps in runbooks. Between drills, a weekly host timer restores the newest cross-region backup into scratch and checks it, and its alarm raises when no such test has passed in eight days, so a backup that cannot be restored is found within a week rather than at the next drill.

Rationale: Five minute backup interval provides acceptable RPO (Recovery Point Objective), which is acceptable for community site operations. `VACUUM INTO` guarantees consistency by copying from one read transaction that sees the write-ahead log, and unlike the page-by-page backup API it never restarts when another process commits, so it finishes while members are writing. Single file upload is simple and reliable compared to multi-file or incremental approaches. Timestamped snapshots aged by per-generation lifecycle rules provide point-in-time recovery. Graceful shutdown with final WAL checkpoint prevents data loss during deployments and restarts.

The selected approach keeps snapshots in S3 Standard and thins them by age, which costs approximately $1/month while providing acceptable RPO (5-10 minutes) and recovery points reaching back just over a year, at a cost appropriate for a volunteer-maintained platform. Storage-class automation is not used: the fine-grained stream is deleted at two days, well inside the thirty days any automatic tiering waits before moving an object, so it would transition nothing while adding a per-object monitoring charge, and the off-region copy already sits in a cheaper class than tiering would select.

Restoration drills, run when a change or an incident gives a reason, validate end-to-end recovery procedures and uncover gaps in runbooks before they matter. Work on a volunteer project is done as needed rather than on a calendar: the backup alarms catch a broken backup between drills, and a drill nobody has a reason to run proves nothing new.

Acceptable data loss: recoverability is never traded away, but a small loss of recent writes is. No backup is deleted inside its retention window, and a restore stays possible at any time, with no deadline on the ability to restore. A restore returns the database to the most recent good backup and accepts losing the writes made since it, the five-to-ten-minute recovery point above: members resubmit what they entered and administrators correct the rest. Backup frequency is set from that recovery point rather than made as frequent as possible, because a shorter interval multiplies near-identical copies for no meaningful gain in what can be recovered. The one restore that discards more is the snapshot taken immediately before go-live, which throws away everything written since launch: it is the catastrophic option during the 48-hour watch after launch and is not used after it, when catastrophic recovery goes to the last good routine backup.

Trade-offs:

- Data loss of up to 5 minutes if instance fails between backups.

- Costs are bounded by the lifecycle rules that expire each generation at the end of its window.

- RTO of 5 minutes requires manual intervention (download, verify, restore, restart). There is no automated failover to a standby instance. This trade-off favors operational simplicity over automatic recovery, which is appropriate for volunteer-maintained community platform.

- Manual recovery procedures introduce human error risk. This is mitigated through comprehensive runbooks, drills run when a change or incident calls for one, and the backup alarms that catch a broken backup between drills.

- Restoration drills run on events rather than on a schedule, which departs from the Well-Architected reliability pillar's periodic recovery testing (REL09-BP04): each event that triggers a drill is a moment the recovery path could have changed, and the backup and replication alarms catch a broken backup between drills.

Impact:

A host-side systemd timer runs the backup script every five minutes. CloudWatch monitors backup success rate, backup age. Alerts trigger on backup failures (3 consecutive) or stale backups (\>15 minutes old).

DEVOPS_GUIDE.md (private GitHub repo) documents step-by-step recovery procedures with validation checklists. Drills, run when a change or incident calls for one, validate that the recovery process works as documented and identify needed updates to procedures.

Integration tests validate the S3 upload contract (retry logic, error handling, promotion into the hourly and daily tiers). The replication alarms provide ongoing assurance that the off-region copies keep pace.

Backup retention windows support data deletion policy. On the primary snapshot bucket the recovery window is set by the per-generation lifecycle rules: in production, two days of the fine-grained stream, thirty days of the hourly generation, four hundred days of the daily one; staging keeps deliberately shorter windows. The Object Lock retention on the cross-region disaster-recovery bucket is 90 days, set in Terraform beside the bucket it governs rather than in the configuration store, because nothing in the application reads or changes it. Each expiry in these versioned buckets leaves a superseded version behind for a further window, so a daily snapshot's bytes last about 490 days on the primary bucket (400, then 90 as a superseded version) and about 91 days on the cross-region one (90, then one as a superseded version). The full copy taken at launch, in the same cross-region bucket, is removed one year after launch; a rehearsal's copy on staging is removed after thirty days.

Write-ahead log handling: the copy needs no checkpoint first, because `VACUUM INTO` reads every committed change still in the log, so a reader holding the database open never delays or skips a backup. A copy that fails, or a run killed by a signal (the final backup on stop included), counts as a failed run toward the three-consecutive-failures alarm.

Alternative considered: The AWS free tier does not provide viable continuous database backup at required RPO. Free tier S3 includes 5GB storage and 20,000 GET requests monthly, which a several-minute backup cadence exceeds on both counts within days: each snapshot is a complete database, so the stream is measured in gigabytes a day rather than megabytes. Trade-off analysis: Free tier would require hour-scale backup intervals (unacceptable RPO). The paid solution is appropriate given budget constraints, and the tiered retention is what holds it at roughly a dollar a month rather than the cost of keeping every snapshot at full grain.

Photo Backup (S3 replication):

Photos are backed up separately from database due to data volume. Amazon S3 cross-region replication handles photo backup automatically and continuously. The primary media bucket (`<env>-media`, us-east-1) replicates all photo objects to a dedicated DR bucket (`<env>-media-dr`, us-west-2) using S3 One Zone-IA storage class for cost savings on DR storage. Replication is continuous; per-object propagation typically completes within minutes. S3 Replication Time Control (RTC) is not enabled, so there is no formal RPO SLA. No backup job or cron process is required; S3's native cross-region replication feature handles this automatically. Photo backup is completely decoupled from database backup cycle. The DR bucket preserves the primary's S3 key structure exactly (replication preserves keys), so a recovery scenario can restore objects without remapping. Object Lock is intentionally not applied to the photo DR bucket: photo deletion must propagate to the DR side to honor member-account-erasure (§1.5 "When member deletes account: member's photos automatically hard-deleted"). Operator-recovery headroom is provided by S3 Versioning plus 30-day `NoncurrentVersionExpiration` on both buckets. Only the operator user can remove a version from the DR bucket; erasure still reaches it, because a member's delete replicates as a delete marker and the version beneath it expires with the noncurrent window. An alarm fires when more media objects are deleted through the API in five minutes than one member's account deletion explains, counted per object from the bucket's delete events, so a bulk delete is seen while its versions can still be restored. A photo restore, from the DR bucket or from earlier versions, brings back only what the live database still describes, so a file a member erased or deleted stays gone; after a disaster the database is restored first.

Recovery procedure: restore objects from the DR bucket to a new primary bucket in the primary region (replication-preserved keys make this mechanical).

## 9.5 Failure Modes

Decision:

The platform uses two operational states:

- Normal (all features available).

- Maintenance (CloudFront error page displayed).

Rationale:

Binary operational states (working vs. down) are simpler to understand, monitor, troubleshoot, and communicate than hybrid degraded states. For a volunteer-maintained platform, complex degradation handling is not justified; we prefer clear maintenance mode plus fast restore procedures.

Trade-offs:

Complete outages vs. partial degradation: Users cannot access site during origin failures. Complete maintenance mode is simpler and clearer than attempting read-only access, and reduces operational and testing complexity.

Impact:

Simplified monitoring (binary availability states), simplified troubleshooting (clear recovery procedures), simplified codebase (no degraded-mode state management), reduced testing surface.

Container memory limits: Docker memory limits are explicitly set for each container preventing unbounded memory consumption. Configuration: the `deploy.resources.limits.memory` directive, env-driven per environment (production: web 512M, worker 384M). These are deployment configuration values for container resource management, not Administrator-configurable application parameters.

Health check integration: The /health/ready endpoint returns 503 when the container's working-set memory, its charge less the reclaimable file cache, exceeds 90 percent of its limit. During this condition, the origin responds with 503 and CloudFront serves the configured maintenance/error experience; alerts fire so operators can intervene or restart containers. (CloudFront does not perform active health checks.)

Monitoring and alerts: Alert if memory usage remains above 80 percent for five consecutive minutes indicating sustained pressure requiring investigation. Every container restarts automatically after a crash or an out-of-memory kill, and each crash or kill raises an alarm, and one that fails five times within thirty minutes is stopped by the crash-loop breaker and stays down, still alarming, until an operator clears it.

## 9.6 Infrastructure as Code

Decision:

All steady-state AWS infrastructure is defined in Terraform configuration files version-controlled in the repository under `/terraform`. A one-time manual bootstrap is allowed only to provision the AWS account baseline, the first operator principal that subsequently runs Terraform, and the Terraform remote-state S3 bucket; all steady-state IAM (source-profile users, the human job role and its policy, runtime roles, policies, instance profiles) is defined in Terraform. The bootstrap principal is the directly authenticated IAM user `footbag-operator`, and it is what the identity model is then built with, so it is the one identity that cannot itself be declared in code. Named dev-and-tester users are the deliberate exception and are not declared in Terraform at all: their lifecycle mints and revokes access-key secrets, and a secret Terraform creates is a secret held in its state, so they are created and retired by a tested script instead. That script is infrastructure discipline rather than an ad-hoc manual path, carrying caller preconditions, a deterministic policy shape, secret-safe credential handling, verification, offboarding, cleanup semantics and companion tests. After that handoff, every change reaches AWS only through a reviewed, tested and audited script (Terraform through `scripts/terraform-apply.sh`, or, for a change with its own exact-change gate, through that change's own script, which plans to a saved file shredded on exit, applies only that plan, and refuses one that deletes or replaces the web instance as the wrapper does; secret values through the provisioning scripts); there is no console or hand-typed exception. Terraform remote state is held in an S3 bucket with S3 native locking (`use_lockfile = true`, Terraform >= 1.11); DynamoDB locking and Terraform Cloud are excluded.

Rationale:

- Reproducible environments: Dev, staging, production created identically from code (eliminates "works in staging but not production" issues).
- Infrastructure changes are approved by the maintainer after reviewing the planned changes (terraform plan output), ideally through a pull request.
- Disaster recovery through code: complete AWS-side rebuild possible from Terraform state. Host-side state recovers separately.
- Eliminates tribal knowledge; infrastructure documented as executable code with comments explaining rationale.
- Supports long-term volunteer maintainability (new admins can understand infrastructure by reading .tf files).
- Enables infrastructure testing in isolated environments before production deployment.

Infrastructure Managed by Terraform:

- Lightsail instance configuration (size, region, OS, firewall rules, static IP allocation).
- S3 buckets with complete configuration (the primary snapshot bucket with versioning and per-generation lifecycle rules; the cross-region snapshot bucket with Object Lock).
- CloudFront distributions.
- IAM roles and policies, including the runtime assumed role model and any distinct privileged roles.
- Lightsail firewall rules and any approved infrastructure-side inputs needed for the documented SSH operator-access posture.
- Parameter Store structure.
- KMS keys and key policies.
- CloudWatch resources, including log groups and alerting resources used by operations and application/platform monitoring.
- Route53 DNS records.
- SES email identities (sender, plus future bounce and complaint feed configuration).
- Budget alerts and SNS topics.
- Account-level security controls: the account-wide public-access block on storage, the IAM account password policy, IAM Access Analyzer with the account as its zone of trust, one in each region that holds the account's resources (us-east-1 and us-west-2), and the account's operations and security alternate contacts, which name the operations group's mailbox (billing notices stay with the account's root mailbox). These belong to the account rather than to an environment, so they live in the shared tree and are applied by the directly authenticated identity; the human job role cannot read that tree's state.

Host-State Boundary:

Terraform manages AWS API resources. Host-side filesystem and systemd state on the Lightsail VM (installed packages, agent config files, daemon lifecycle) are managed by idempotent shell scripts under `scripts/` and by documented procedures in AWS_OPERATIONS.md (private GitHub repo), "Host bootstrap". Terraform `remote-exec` and `local-exec` provisioners are excluded as a canonical pattern.

Constraints driving the split:

- Lightsail runs an instance's `user_data` launch script once, when the instance is created, so it cannot maintain a host's state. It does one thing: sshd answers on port 2222 as well as 22, so the first login works from a network that blocks outbound port 22.
- SSM Hybrid Activation is deferred. Documented CVE history (CVE-2022-29527 sudoers privilege escalation, March 2025 path-traversal RCE-to-root, CVE-2025-21613 go-git dependency); the SSM Agent vends credentials at `/root/.aws/credentials`, widening the host's attack surface; the 30-minute credential refresh has no cached fallback under network disruption. Re-evaluate when a second SSM-driven need amortizes the activation cost.
- Terraform provisioners couple state to SSH reachability, fail opaquely on partial success, and resist safe re-running. HashiCorp recommends them as last resort.

Canonical pattern: idempotent scripts in `scripts/` are reviewable, version-controlled, and re-runnable; host-state changes share the same git history as the AWS-side declarations. Examples include `scripts/install-cwagent-staging.sh` for the CloudWatch Agent and `scripts/deploy-code.sh` for application code.

A script of this kind owns the whole operation rather than the mutating step in the middle of it: the preconditions that must hold before it runs, the confirmation that a person is choosing to proceed, the verification that the intended outcome actually happened, and the removal of anything it created if it does not finish. None of that is left for an operator to carry, because a procedure held in someone's head is not reviewable, not version-controlled and not re-runnable, which is the premise this pattern rests on. A step that genuinely cannot be scripted, such as a console-only account setting or a credential a person must file by hand, is a step the script stops at and names, not one it omits. The authoring conventions this implies live in `.claude/rules/operator-scripts.md`.

Variable-value custody:

Committed HCL carries each variable's declaration and description; the values live in a `terraform.tfvars` per environment, and that file is not held in this repository. It lives in the maintainers' private operations checkout and is reached from `terraform/<environment>/` through a gitignored symlink whose name is canonical on every maintainer machine, so Terraform loads it from the working directory exactly as it would a local file and no command, script, or document changes. What decides the placement is the content, not whether the file feels operational: the values carry operator CIDR ranges, which are personal data, and a gitignored file in a public repository is kept out of the history but not out of reach of an accidental commit. Any variable its declaration marks `sensitive` is excluded from that file and from every repository, and is supplied instead through a companion `secrets.auto.tfvars` reached by the same symlink convention, with the credential vault holding the canonical copy; Terraform auto-loads that filename, so no secret is ever passed as a command-line argument where any account on the host could read it. Hiding a value is not itself a security control — the controls are least privilege on the credentials and the audit trail — so what this buys is keeping personal data out of a public repository and denying a reader a free map of the estate, and nothing more is claimed for it. `terraform.tfvars.example` stays tracked here and carries placeholders that a variable validation or a `lifecycle` precondition rejects, so a placeholder cannot reach an apply.

Secrets Management:

Terraform creates Parameter Store parameters (paths and metadata) but does not store secret values in version control. Secret values (Stripe API keys, Stripe webhook secrets, and other non-KMS credentials) are set by the reviewed provisioning scripts under `scripts/` after Terraform creates parameter structure, never by a hand-typed command or a console. Terraform references secrets via parameter names, and every secret parameter is declared as a shell — the name, the type and the KMS key — carrying a placeholder value and `lifecycle { ignore_changes = [value] }`, so no secret value appears in a `.tf` file or in state. That shape is not cosmetic and the exception below is the reason it is stated so plainly: a value Terraform generates or reads back is written to state in plaintext by construction, and a saved plan is a zip archive that no text-based secret scan can see into. There is exactly one deliberate exception: the origin-verify shared secret, which CloudFront must carry as a custom header, so its value is part of the distribution's own configuration and therefore in state no matter how the parameter is provisioned. It is treated accordingly — rotatable in one apply, and named in the incident-response procedure as a value to burn if state is ever exposed. JWT signing keys and ballot encryption keys use AWS KMS (non-exportable key material) and are provisioned via Terraform KMS resources; they are never stored in Parameter Store.

Requirements:

- Each environment's `backend.tf` names its state bucket and key as literals. The bucket is shared across environments and the key scopes each environment to its own object, so the values are reviewable in the repository and cannot vary per operator; supplying them at `terraform init` time instead would let an omitted or mistyped flag initialize against the wrong state silently. Locking is S3-native (`use_lockfile = true`); no lock table exists to configure.
- Deploy scripts read environment-specific identifiers (CloudFront distribution ID, S3 bucket names, KMS key IDs) from environment variables or `terraform output`, not from hardcoded constants in script source. A new environment does not require editing a script literal.
- Every production deploy stops for a typed confirmation, read from the terminal device rather than from the credential stream the wrapper pipes onward, and refuses outright when no terminal is attached. This holds for every mode, including a code-only deploy that leaves the database alone, because the release it replaces is what the public is served. No flag and no environment variable supplies the confirmation in advance, so a scheduled job, a continuous-integration runner or an agent session cannot deploy to production unattended. Staging is deliberately not gated this way: its data is disposable and its host serves nobody.
- Every typed confirmation in every operator script asks for the same word, `APPLY`; a yes-or-no question is answered yes or no. What is being confirmed is stated in full immediately before the prompt, never encoded in the word itself. A different phrase per script gives the operator something to look up, and looking it up is what teaches them to reach for whatever flag skips the prompt; it also made the phrase a second statement of something the command line had already said.
- Terraform shared/global state (the `terraform/shared/` workspace) lives outside the repo working tree (separate clone, separate workspace, or external mount). The state files cannot be accidentally committed to the application repo by a `git add -A`.
- All four Terraform trees (`identity`, `shared`, `staging`, `production`) declare the same exact `required_version`, equal to the version CI runs, and `staging` and `production` declare the same provider version constraints. A required-version bump is a coordinated PR that touches every tree and CI in the same commit.

Trade-offs:

- Initial setup cost: must define all infrastructure as code.
- Learning curve: Contributors must understand basic Terraform syntax and workflow.
- State file management requires multi-operator coordination on the shared S3 backend. Native locking serializes concurrent applies; operators still coordinate before invasive changes.
- Requires discipline: every change goes through the apply script or a provisioning script, with no console exception, so nothing drifts from what the repository records.
- AWS provider major version is pinned. Provider major upgrades require explicit review of the migration guide and a coordinated apply across all workspaces, not a casual `terraform init -upgrade`.
- Two control surfaces: AWS-side resources land via `terraform apply`, host-side state via on-host script execution. Operators run scripts on each host after the corresponding apply for a full bootstrap. Script-side failures are not visible in `terraform apply` output.

Impact:

- Terraform must remain the authority for IAM roles, policies, Parameter Store structure (per the Secrets Management via AWS Parameter Store section), KMS resources, CloudWatch resources, Lightsail instance configuration, Lightsail firewall rules, and any infrastructure-side inputs required by the SSH operator-access posture and the runtime-credential model in §7.2.
- Deployment/bootstrap documentation must clearly separate one-time bootstrap actions from steady-state Terraform-managed infrastructure.
- Workspace layout: `terraform/shared/` for one-time bootstrap (state bucket, account baseline); `terraform/staging/` and `terraform/production/` for per-environment resources, each with its own remote state; and one account-level tree, `terraform/identity/`, which declares what a dev-and-tester may do and is applied only by the directly authenticated bootstrap principal, because a role able to rewrite its own policy has no least-privilege story. Who the dev-and-testers are is not a tree, because joining and leaving mint and revoke key material that must not enter Terraform state, and revoking somebody's access must never be the slower half.
- Resources are created only by Terraform: one made outside it is declared with an import block beside its definition and taken in through `scripts/terraform-apply.sh`, never by a hand-typed terraform import and never deleted to be recreated. The plan-clean drift check lives in DEVOPS_GUIDE.md (private GitHub repo). A clean `terraform plan` is the check for drift within declared resources, and it is not a completeness check: a policy, role, or rule created outside Terraform is invisible to it, because a plan reconciles only what the configuration declares. Detecting an undeclared resource requires enumerating what the account actually holds and comparing it against the configuration, which is an audit step rather than a plan.
- Any agent or daemon needing host-level access (e.g. CloudWatch Agent reading host CPU/memory/disk) is bootstrapped through an idempotent script under `scripts/`, not through Terraform provisioners or AWS Console clicks.


## 9.7 High Availability and Recovery

Decision:

The platform uses a single-instance architecture with CloudFront custom error pages for graceful degradation during failures. High availability is achieved through rapid recovery procedures, automated monitoring, and backups rather than redundant compute infrastructure.

Rationale:

- Volunteer-run community platform does not justify operational complexity of multi-instance architecture.

- Additional cost (financial and volunteer time) of redundant infrastructure outweighs benefit of avoiding approximately 52 minutes of downtime per year.

- The recovery this trades redundancy for is bounded, not merely asserted: the recovery-time objective for host or application failure in-region is four hours, recorded with the per-scenario recovery objectives in DEVOPS_GUIDE.md (private GitHub repo).
- The data is guaranteed to survive the loss of the primary region, temporary or permanent: the database backups and the photos are replicated to the recovery region, the five-minute database backups within 15 minutes, the hourly and daily database copies are locked against early deletion by the application and every ordinary credential, an alarm fires if the copy stops arriving or runs late, and a restore from the recovery-region copy is proven before go-live. The service itself is not run from the recovery region; a regional outage is tolerated as downtime, with the maintenance page still served from its recovery-region bucket, and the platform returns when the primary region does. After a permanent loss, only where the service runs next is decided at that time. Four hours reflects what a volunteer-run community site can tolerate while a maintenance page is served, rather than the fastest achievable restore; setting it to the achievable figure would force recovery work more elaborate than the workload warrants. Host-level recovery is what makes the objective reachable at all — restore the instance from its automatic snapshot and reattach the static IP, then restore the database from its own continuous stream — which is why host snapshots are one of the three backup operations rather than an optional extra.

- Design prioritizes rapid recovery over failure prevention through comprehensive monitoring, automated alerting, and documented recovery procedures.

- Transparent failure modes: users see either fully functional site or clear maintenance page, no ambiguous partial failure states.

Trade-offs:

- No automatic horizontal scaling or multi-instance redundancy.

- Site unavailable during Lightsail failures (approximately 52 minutes per year expected).

- POST/PUT/DELETE requests receive connection errors during outages (CloudFront limitation).

- Recovery requires manual admin intervention for most scenarios.

Impact:

- CloudWatch Monitoring: Key metrics tracked: OriginAvailability (a Route 53 health check on the readiness endpoint through the distribution), Origin5xxErrorRate, ApplicationErrorRate (which carries S3 operation failures), CPUUtilization, StripeAPIErrors.

- Critical alarms: Origin availability / 5xx rate \>5% for 2 minutes, host CPU / memory / disk \>85% for 3 minutes.

- Complete recovery procedures documented in DEVOPS_GUIDE.md (private GitHub repo) with diagnostic commands, rollback procedures, and validation checklists.

- Infrastructure details and operational actions are reached through AWS tools and DEVOPS_GUIDE.md (private GitHub repo), never through the application: infrastructure operations belong to the System Administrator role, so the Application Administrator UI carries no AWS console links and no infrastructure actions.

## 9.8 Monitoring and Alerting

Decision:

The platform implements three-layer monitoring covering infrastructure health, application behavior, and business operations. CloudWatch provides the monitoring substrate. Signals come from three places: the metrics AWS publishes for the services in use, metric filters over the application's structured logs, and a small set of custom metrics three host scripts publish directly: the backup script, the container monitor every deploy installs, and the burst monitor, which republishes the host's CPU burst capacity because Lightsail reports it only through its own API. Application code publishes no metrics of its own, so every application-level signal is one a log line can carry. Alerts route through CloudWatch Alarms to SNS topics with email notification. AWS Health events reach the same mailbox through a rule in the primary region, which also receives the global events, and a second in us-west-2, the Region AWS Health delivers its backup copy of every other Region's events to, publishing to a sibling topic there, so notice of a primary-region impairment does not depend on the primary region. The same sibling topic carries the alarms on metrics AWS publishes only in us-west-2, the S3 replication backlog and latency of the backup buckets. Two alert severities (warning, critical) have different response time expectations and escalation paths. CloudWatch is the primary monitoring system; optional external error tracking/APM tooling may be adopted if it is budget-appropriate and reduces operational risk.

Rationale:

Proactive monitoring detects issues before user impact and enables data-driven capacity planning. Three-layer structure provides visibility at appropriate abstraction levels for different audiences (operations team vs administrators). CloudWatch native integration minimizes operational overhead compared to external monitoring services.

Layer 1 - Infrastructure Metrics: Lightsail instance CPU, memory and root-volume disk use, collected by the CloudWatch agent, which gathers only what the alarms and the operations dashboard read. Alongside it, the metrics AWS publishes unasked for the services in use: distribution errors and latency, and object-store replication health. A container monitor on the host reads each container once a minute and sends its working-set memory, out-of-memory kills, crashes and health to the agent, because a container the host survives losing, and restarts, leaves no other trace. A warning alarm fires when the host's CPU burst capacity runs low, since a host with its burst spent runs at baseline CPU and a heavy step there crawls. These detect resource exhaustion and infrastructure failures.

Layer 2 - Application Signals (CloudWatch log metric filters): Application error rate, login successes, outbox depth, webhook delivery failures, rate-limit refusals, and the scheduled-job heartbeat, each counted from the structured log stream. Origin request latency comes from the CloudFront distribution rather than from the application, so it measures origin processing and not the edge and network time in front of it. These detect application bugs and performance degradation at the granularity a log line supports, which is per-signal rather than per-route.

Layer 3 - Business Figures (read from the database through administrator surfaces): Member registrations, photo uploads, payment transactions, email delivery and event registrations are read on demand by an administrator from the records themselves, not published as metrics and not alarmed on. Email delivery is the exception that reaches CloudWatch, through the provider's own bounce and complaint metrics.

Alert Severities: Warning-level: Email to the primary maintainer, handled in the ordinary course of a day, indicates

degraded but functional state. Examples: CPU \>80% for 10 minutes, P95 origin latency \>2 seconds over two consecutive 5-minute periods that each carry at least ten origin requests.

Critical-level: Email to the primary maintainer, handled as soon as the maintainer is reachable, indicates service disruption or imminent failure. Examples: host CPU, memory or disk \>85% for 3 minutes, 5xx rate \>5% for 2 minutes. Database: backup age \>15 minutes, 3 consecutive backup failures, generation promotion failing on every run for an hour, hourly snapshot replication silent for three hours. Security: the root user signing in, break-glass host access, the audit trail or the alarm path tampered with or disabled, a change to the backup buckets' protection or access, a KMS key disabled or scheduled for deletion, and a replication failure. Database file growth is watched through host disk rather than as a signal of its own, and the engine's internal health (lock contention, write-ahead log size, checkpoint latency) is not instrumented: on a single instance those surface as host pressure or as application errors, both of which are alarmed.

Dashboards:

Operations Dashboard: a CloudWatch dashboard carrying distribution error rates, database backup age, and host CPU and memory. Technical audience only. Business figures have no dashboard of their own: an administrator reads member activity, payments, email delivery and the moderation queue from the administrative surface that owns each one.

Alert Configuration Principle:

Alerts are tuned to minimize false positives while catching real issues. Warning alerts use 5-10 minute windows to avoid flapping on transient spikes. Critical alerts use shorter windows (1-5 minutes) for rapid response. Thresholds are adjusted when an alert proves too noisy or too quiet, as usage patterns evolve. During a heavy step of the production-readiness sitting (a host rebuild, a restore, a fresh instance's bootstrap), the alarms the step is expected to trip are muted for its duration by a bounded one-time CloudWatch mute rule, which the alerting-disabled audit alarm counts, so the alarm that matters is not buried in expected mail, and the mute is lifted only once those alarms read OK again, since lifting it while one still fires sends that alarm's mail; the sitting reads the alarms' state before and after each such step, with the host's CPU burst capacity before it, and stops on a critical alarm.

**END OF Design Decisions DOCUMENT**
