# Footbag Website Modernization Project -- Glossary

**Glossary of Technical Terms:** Definitions of technical jargon, acronyms, and specialized terminology used throughout the project documentation. Each entry provides a concise, plain-language explanation to help volunteers understand system concepts without requiring deep technical expertise.

**GLOSSARY:**

**ACID Transactions:** Database guarantee that operations are Atomic (all-or-nothing), Consistent (database rules always satisfied), Isolated (concurrent transactions don't interfere), and Durable (committed data survives failures). Footbag.org uses SQLite's ACID guarantees to replace the optimistic locking previously required by JSON-on-S3 file updates, simplifying write safety for operations like registration creation and tier changes.

**Adapter Pattern**: Design pattern abstracting external dependencies behind interfaces. Footbag.org uses adapters to isolate infrastructure concerns per DD §1.9: `MediaStorageAdapter` (S3 in staging/production; `LocalMediaStorageAdapter` in dev), `SesAdapter` (`LiveSesAdapter` sends via AWS SES on armed production; `StubSesAdapter` captures messages in memory for dev, test, staging, and dark production), `PaymentAdapter` (Stripe), `JwtSigningAdapter` (`createKmsJwtAdapter` uses AWS KMS Sign/GetPublicKey in production with RS256; `createLocalJwtAdapter` uses a file-based RSA keypair in dev/test with the same RS256 algorithm), `SecretsAdapter` (`LiveSecretsAdapter` reads SSM SecureString parameters in staging and production; `StubSecretsAdapter` is an in-memory map used by tests and by dev), `SafeBrowsingAdapter`, `CaptchaAdapter` (Cloudflare Turnstile in production; stub on dev and staging), `HttpReachabilityAdapter`, `ImageProcessingAdapter`, `VideoTranscodingAdapter`, and `BallotEncryptionAdapter` (KMS envelope encryption in production; local-keyed in dev/test). Enables testing without external services and dev/prod parity by configuration swap.

**ADD (freestyle)**: Additional Degree of Difficulty: a freestyle trick's count of scoring components, which measures its structure rather than how hard it feels to execute. A trick's ADD is stored on its dictionary row; a modifier's ADD is stored in the modifier registry and edited in the modifier editor. Public definition: `/freestyle/glossary#term-add`.

**Adjudication (Emerging Vocabulary)**: The ruling recorded on one Emerging Vocabulary name, with its reason. It records one of six outcomes: another name for a trick already in the Dictionary; a set or term rather than a trick; a community name kept on record; set aside after review; still under investigation, which includes names held on an open doctrine question or waiting for their notation; or published, when a curator turns the name into a new Dictionary trick and the adjudication then points to it.

**AES-256-GCM**: Authenticated encryption algorithm providing both confidentiality and integrity through authentication tags. Used for voting ballot encryption with server-side envelope encryption: member submits vote over HTTPS, server requests a fresh data key from AWS KMS (GenerateDataKey), encrypts the ballot payload using AES-256-GCM, and stores only the ciphertext alongside the encrypted data key. The plaintext data key is never persisted. Admin tallying decrypts ballots using a separate privileged role after polls close.

**age**: A small open-source file-encryption tool that encrypts a file to an SSH public key, so only the holder of the matching private key can open it. Footbag.org uses it for one job, sealing a dev-and-tester's onboarding to the public key they sent. The holder who onboards them, the dev-and-tester, and the CI runner need it (`sudo apt install age` on Ubuntu).

**API (Application Programming Interface)**: A standardized way for different software systems to communicate with each other. Footbag.org uses APIs for internal module boundaries and selected integrations; the project does not have a public REST API.

**Argon2id**: Password hashing algorithm (preferred over bcrypt) that is memory-hard, requiring 64 MB memory with 3 iterations and parallelism factor of 4. Makes brute-force attacks computationally expensive while maintaining acceptable login performance (100-250ms).

**Audit Log**: An immutable, chronological record of governance- and security-significant changes: who changed what, when and why. Footbag.org logs account security changes, profile changes, admin actions, payment transactions, content moderation decisions, and all ballot decryption operations. Only administrators read it; rows are kept 7 years and then deleted by a daily job. Audit entries record actor identity via authenticated member ID; IP addresses are intentionally excluded.

**AWS (Amazon Web Services)**: Cloud computing platform providing infrastructure services including S3 storage, CloudFront CDN, Lightsail hosting, SES email, Parameter Store, KMS, and CloudTrail.

**better-sqlite3**: Synchronous Node.js library for SQLite providing a simple, high-performance API. Footbag.org uses better-sqlite3 as its only database dependency; it auto-resets prepared statements after execution, supports typed results, and enforces synchronous-only transactions, which aligns with the platform's constraint that transactions cannot span async operations.

**BOP**: Butterfly, Osis and Paradox Mirage, the three most basic tricks of 3 or more ADD; a string that is Guiltless without them is Genuine. Public definition: `/freestyle/glossary#term-bop`.

**Bug report**: A report of a defect, an error or confusing wording, filed by a developer or tester in the private dev-tester repository and triaged once by the maintainer.

**CAA (Certification Authority Authorization)**: A DNS record naming which certificate authorities may issue certificates for a domain. Footbag.org publishes one at the apex permitting only the authority its own certificates come from, plus an explicit refusal of wildcards. It constrains *which* authority may issue, not *who* may prove control to that authority, so it works as one half of a pair with IFPA holding the five system addresses an authority accepts as proof. An authority reads the record set at the closest node in the name tree, so a delegated child publishing its own overrides the parent's for that branch.

**Category**: IFPA's term for one competition within a discipline: Singles Net and Doubles Net in net; Routines, Shred 30 and others in freestyle; 2-Square, 4-Square and 5-Square in X-Square. Singles and doubles are separate categories. Visible prose says "competition category" unless the sentence already makes the competition sense plain; a table column may say "Category". Internally, one division of a category as played is an `event_disciplines` row (see Discipline).

**CDN (Content Delivery Network)**: A geographically distributed network of servers that cache and deliver content from locations close to users. CloudFront serves Footbag.org content worldwide, reducing latency and offloading traffic from the origin server.

**CLI (Command Line Interface)**: Text-based interface for interacting with software through typed commands. Developers and administrators use CLI tools to manage Footbag.org infrastructure, run deployments, and execute maintenance tasks.

**CloudFront**: Amazon's content delivery network that serves Footbag.org from 400+ edge locations worldwide. CloudFront edge-caches static assets (CSS, JS, images, fonts) and user-uploaded media; HTML responses are routed to the Lightsail origin for rendering and not cached at the edge.

**CloudTrail**: AWS logging service that records all API calls to AWS services for security analysis and compliance. Footbag.org enables CloudTrail for Parameter Store access (tracking who retrieved third-party API secrets such as Stripe keys and when) and for audit-log bucket operations.

**CloudWatch Logs**: AWS log aggregation service collecting structured application logs from Docker containers. Provides search, filtering, and alerting capabilities. Footbag.org retains application logs 30 days.

**CMK (Customer Master Key)**: AWS KMS term for a named encryption key managed in the KMS service, backed by hardware security modules. Footbag.org uses, per environment, a secrets CMK that encrypts SSM SecureString parameters and the notification topics, and a separate CMK for JWT asymmetric signing (kms:Sign, kms:GetPublicKey); ballot envelope encryption takes its own dedicated CMK (kms:GenerateDataKey for encryption, kms:Decrypt in tally role only), provisioned with the voting subsystem.

**Contact surface**: In freestyle, where the foot or body meets the bag. Public definition: `/freestyle/glossary#term-contact-surface`.

**Content-Hash Filename**: Static asset filename that includes a hash of the file's content (e.g., app.a3f8b2c.js), making each version unique and immutable. Footbag.org's build pipeline generates content-hash filenames for CSS, JavaScript, and image assets, enabling CloudFront to cache them for one year without staleness concerns; the hash changes automatically whenever content changes.

**Controller**: Application layer component handling HTTP requests and responses. Footbag.org controllers receive requests from Express routes, validate inputs, invoke service layer methods, and format responses as JSON or HTML. Controllers contain no business logic; only request/response orchestration.

**Core atom (freestyle)**: One of the twelve foundational tricks the dictionary treats as irreducible; every other trick is read as built from them.

**Correlation ID**: Unique identifier attached to every incoming request and included in all log entries produced while handling that request. Footbag.org uses correlation IDs to trace a single user action across controllers, services, adapters, and background workers in CloudWatch Logs, making debugging significantly faster.

**Cross-Site Scripting (XSS)**: Security vulnerability where malicious scripts are injected into web pages and executed in users' browsers, potentially stealing credentials or performing unauthorized actions. Footbag.org prevents XSS through input sanitization, output encoding, and Handlebars automatic HTML escaping.

**CRUD (Create, Read, Update, Delete)**: Four basic operations for persistent storage. In Footbag.org, these operations are implemented primarily in service-layer business logic over the SQLite data model, with HTTP route shape determined by the documented UI and workflow contracts rather than by a blanket REST mapping rule.

**CSRF (Cross-Site Request Forgery)**: Security attack where unauthorized commands are transmitted from a user the web application trusts. Footbag.org prevents CSRF through SameSite=Lax cookie attribute combined with proper HTTP verb semantics: GET requests are strictly read-only, all state-changing operations use POST, and JSON-only endpoints validate Content-Type: application/json. No synchronizer tokens are required. State-changing requests also enforce an Origin/Referer allowlist against the canonical origin.

**CSS (Cascading Style Sheets)**: Language for describing visual presentation of HTML documents including colors, layout, fonts, and responsive design. Footbag.org uses CSS to style all web pages with mobile-first responsive design.

**CSV Injection**: Security vulnerability where formulas in CSV files (cells beginning with =, +, -, @) execute when opened in spreadsheet applications, potentially running malicious commands or exfiltrating data. Footbag.org prevents this by scanning event results CSVs for formula indicators and rejecting suspicious uploads.

**Closed namespace**: The rule that from go-live every name under footbag.org is operated by IFPA, with no subzone delegated to a third party. It exists because browsers and mail systems attach credentials and trust by name without regard to who serves the content, so a name IFPA does not control can collect member credentials, receive the archive's access cookies, obtain a certificate under the domain, and send mail that authenticates as the domain. None of that is preventable by agreement with whoever operates the name, which is why the control is the namespace rather than the arrangement.

**Cursor-Based Pagination**: Pagination technique using opaque tokens that encode the last item's sort key (e.g., base64 of {lastCreatedAt, lastId}). More consistent than offset-based pagination when underlying data changes between requests.

**Cutover marker**: A setting stored inside a database that holds live data. Every destructive seeder and loader checks it before writing and refuses when it is set, so a rebuild can never wipe live data. Because it lives in the database, it travels with every snapshot and restore; a copy of production resets it.

**Dead Letter**: Final status for an outbox email entry that has exhausted all retry attempts without successful delivery. Footbag.org moves failed outbox entries to dead-letter status after maximum retries, triggering an alert for admin review so no email is silently lost.

**Decision group (Emerging Vocabulary)**: A set of names grouped because one shared question, ruling, or curator decision affects how they are treated. Several names in one group count as one investigation.

**Dev-and-tester**: The only kind of named identity, not a level of seniority: a contributor who develops locally and, when their work needs the deployed staging environment, reaches it through a staging host account and an AWS identity of their own. They hold no `footbag-operator` key, no shared `footbag` host password, no credential vault access and no production access, and they act on staging only through the switch `scripts/as-dev-tester.sh --account <name>`; a command run without it has no identity and is refused. An administrator may also be onboarded as one, through the same path as anybody else.

**Dex**: Short for dexterity: in freestyle, a foot or leg circles the bag while it is in the air. Public definition: `/freestyle/glossary#term-dex`.

**Discipline**: IFPA's term for a branch of the sport: net, freestyle, golf, consecutives or X-Square. X-Square holds 2-Square, 4-Square and 5-Square, all sideline games that a tournament director may offer for fun or as a competition; consecutives holds the timed consecutives competitions and the consecutive-kicks world records. Sideline is open play, not a discipline. The internal names keep an older sense and are not shown to visitors: an `event_disciplines` row is one contested unit at an event, a category's division as played (a game, an entry size, a gender eligibility and a class, shown by a generated name such as "Women's Singles Net"), to which entries, draws, results and records belong. The docs call it a division, or a competition category and division where a reader sees or picks it, and name the table `event_disciplines`; its `discipline_category` holds the IFPA discipline. Historical results keep the grouping the legacy data recorded, so a historical X-Square or consecutives row carries `sideline`. The rulebook files record their discipline in a `category` field. In running prose the word may keep its everyday sense of a practice or a self-imposed rule.

**Division**: IFPA's term for a player bracket by class or gender, such as the Women's division, the Intermediate division, or Women's Intermediate. A division is part of a category: offering a Women's division in a category means offering at least one `event_disciplines` row of that category whose gender is women's. Pro or Amateur is a player's status, not a division.

**DKIM (DomainKeys Identified Mail)**: Email authentication method verifying sender identity using cryptographic signatures. Footbag.org has two signers and configures a key for each: AWS SES for the platform's own outbound, and Google Workspace for mail sent from a hosted role mailbox. Both improve deliverability and prevent spoofing, and a message signed by neither rests on the sender policy alone.

**DMARC (Domain-based Message Authentication, Reporting and Conformance)**: Email authentication policy framework building on SPF and DKIM. Footbag.org publishes a DMARC policy for the domain and an aggregate-report mailbox to receive what receiving servers report about mail claiming to be from it. The policy is published monitor-only and tightens to quarantine and then rejection once the aggregate reports confirm the full sender list, because tightening ahead of that evidence rejects legitimate senders not yet covered by the SPF record.

**DNS (Domain Name System)**: Internet system translating human-readable domain names (footbag.org) into IP addresses computers use to locate servers. Footbag.org uses AWS Route 53 for DNS management (alias records to the CloudFront distribution); there is no Route 53 health check or automatic failover, and when the origin is unavailable CloudFront serves a static maintenance page from S3.

**Docker**: Containerization platform that packages applications with their dependencies into isolated units that run consistently across different environments. Footbag.org uses Docker for local development, CI/CD builds, and production deployment.

**Docker Compose**: Tool for defining and running multi-container Docker applications using YAML configuration files. Footbag.org developers use docker compose up to start local development environment with web app, workers, and stub services.

**Doctrine (freestyle)**: The rulings in force on freestyle questions of identity, scoring and naming, the rules they establish, and their evidence.

**Doctrine-blocked**: Held back because an open doctrine question decides it. A doctrine-blocked trick cannot reach first-class status, and a doctrine-blocked Emerging Vocabulary name cannot be published until the question is ruled.

**Downtime (freestyle)**: The phase of a trick after the bag's peak, while it falls toward the catch. Public definition: `/freestyle/glossary#term-downtime`.

**Edge Server**: A server in a Content Delivery Network located geographically close to users. CloudFront edge servers cache Footbag.org content in 400+ locations worldwide, reducing latency from 500ms (cross-continental) to under 100ms (local edge).

**Eligibility Snapshot**: Frozen list of voter member IDs captured when election opens, preventing manipulation by retroactively adjusting membership dates or tiers. Only members eligible at snapshot time can vote, even if their status changes during voting period.

**Emerging Vocabulary**: The freestyle curation staging ground for new or unsettled trick names, movements, aliases and terminology that are not yet ready for the canonical Trick Dictionary. Entries stay separate from canonical dictionary browse and search while evidence, structure, identity and doctrine are worked out, and become canonical only through the publication workflow. Public page: `/freestyle/emerging-vocabulary`.

**Encryption**: Converting data into secret code that only authorized parties can read. Footbag.org uses encryption for HTTPS connections (TLS), ballot storage (AES-256-GCM), and sensitive configuration values (AWS Parameter Store SecureString).

**Enumeration Protection**: Security pattern preventing account discovery attacks where attackers systematically test email addresses to find valid accounts. Footbag.org returns identical responses whether email exists or not during password reset, thwarting enumeration attempts.

**Envelope Encryption**: Cryptographic pattern where data is encrypted with a short-lived data key, and the data key itself is encrypted by a master key (KMS CMK) and stored alongside the ciphertext. Footbag.org uses envelope encryption for ballots: a fresh AES-256-GCM data key is generated per ballot via KMS GenerateDataKey, used immediately, and stored only in encrypted form (CiphertextBlob), so the plaintext data key never persists.

**Event**: IFPA's term for a gathering, such as a tournament, festival, demo or workshop; never one competition, which is a category.

**EXIF (Exchangeable Image File Format)**: Metadata embedded in photos including camera settings, GPS coordinates, timestamps, and camera model. Footbag.org strips all EXIF data during image processing to protect member privacy and reduce file sizes.

**Express**: Minimal Node.js web framework providing straightforward HTTP routing, middleware support, and request/response handling. Footbag.org uses Express for thin controllers and server-rendered page routes, along with selected machine-readable operational endpoints where explicitly documented.

**Family (freestyle)**: A lineage of freestyle tricks that share a conserved terminal, the structure they land into. The family roster is the `freestyle_families` table, edited in the family editor. Public definition: `/freestyle/glossary#term-family`.

**First-class (freestyle)**: The fuller trick-page treatment, with both notation and ADD, given to a trick that is foundational or of publication quality, whose structure is settled, and whose notation, breakdown and ADD agree. Which tricks qualify is a curator's choice, made outside the admin workbench. It never means elite or high ADD.

**footbag-operator**: The directly authenticated AWS IAM user, held only by the project's AWS administrators, and the default identity for every operator run. It is also the name of the workstation profile that holds its key: a profile is a local configuration entry naming which key to sign with, not an identity. Administrators have no named identity as administrators; one who has also been onboarded as a dev-and-tester switches any one command to that identity with `scripts/as-dev-tester.sh --account <name>`. Distinct from `footbag`, the shared Linux account on each host.

**FootbagDevTester**: The one staging-only AWS IAM role every dev-and-tester assumes, and also the name of the workstation profile that assumes it. The role's trust policy makes each session carry the assuming person's own name, so the AWS trail records who acted. It is reached only through `scripts/as-dev-tester.sh --account <name>`, never automatically, and cannot touch production.

**FootbagMoves**: An outside freestyle reference site with its own trick list and notation. Its readings sometimes differ from those used by this site's Dictionary.

**Freeform Hashtag**: User-chosen hashtag without enforced format or validation beyond security checks. Members create organic vocabulary for content discovery, complementing standardized event/club hashtags. Clicking any hashtag shows all content with that tag.

**GDPR (General Data Protection Regulation)**: European Union privacy law granting individuals control over personal data including rights to access, correct, export, and delete data. Footbag.org implements 90-day soft delete grace period before permanent data removal to comply with GDPR deletion requests.

**Git**: Distributed version control system tracking code changes over time. Developers use Git to collaborate, maintain history, and coordinate work. Footbag.org code lives in GitHub repository with branching strategy supporting parallel development.

**GitHub Actions**: CI/CD automation platform integrated with GitHub repositories. Footbag.org uses GitHub Actions to run the CI checks (tests, type-check, lint, security scanning, Terraform validate) on every push and pull request. Docker images are not built in CI and there is no image registry: Docker images are built on the operator workstation, saved with `docker save`, rsynced to the Lightsail host so only changed layers travel, and loaded there with `docker load` (the host is too small to build them itself).

**Gallery / Media Item / Media Collection / Archive**: A *gallery* (table `member_galleries`, route `/media/:galleryId`) is a browseable, named view of media; a *media item* (table `media_items`) is one photo or video shown within galleries and tag/browse pages. "Media collection" is an informal UI synonym for a member's own galleries. None of these is the *legacy archive*, which is the member-only read-only mirror of the old footbag.org site, a separate surface entirely.

**Grace Period**: Time after a member deletes their account during which their personal details are kept so an administrator can reconcile audits and payments, after which they are purged; the account itself cannot be restored. Footbag.org uses a configurable grace period (default 90 days, `member_cleanup_grace_days`) for deleted member accounts. Photo and video deletions are immediate and permanent (no grace), except a HoF or BAP honoree's profile photo, which stays.

**Handlebars**: A simple templating system that generates HTML pages from templates plus data. Footbag.org controllers pass view models to Handlebars templates for server-side HTML rendering, keeping presentation logic separate from business logic.

**Hashtag**: An organizational tag beginning with # symbol used to categorize and discover content. Footbag.org uses standardized hashtags for events/clubs (enforced uniqueness) and freeform hashtags for member-driven content organization.

**Health Endpoint**: Lightweight HTTP endpoints reporting system status. Footbag.org exposes two endpoints: /health/live (liveness, confirms the process is running, no external calls) and /health/ready (readiness, validates SQLite connectivity with the schema present and container memory pressure; returns 503 above the memory threshold to trigger CloudFront maintenance). Backup, SES, KMS, Stripe, and S3 health are surfaced via alarms, not via this endpoint.

**HMAC (Hash-based Message Authentication Code)**: Cryptographic technique ensuring message integrity and authenticity using secret key plus hash function. Footbag.org validates Stripe webhook signatures using HMAC-SHA256 to verify requests actually originated from Stripe.

**Homograph Protection**: Security measures preventing visually similar characters from different Unicode scripts (Cyrillic А vs Latin A) creating confusingly similar hashtags. Footbag.org normalizes Unicode to NFC form before storage, eliminating homograph attacks.

**HSTS (HTTP Strict Transport Security)**: Security header instructing browsers to only connect via HTTPS, never HTTP. Footbag.org enables HSTS with long max-age preventing protocol downgrade attacks even if users type http:// in address bar.

**HTML (HyperText Markup Language)**: Standard language for creating web pages, defining structure and content using tags like headers, paragraphs, links, and forms. Footbag.org generates HTML server-side using Handlebars templates.

**HTTP (HyperText Transfer Protocol)**: Protocol defining how web browsers and servers communicate and exchange data. Footbag.org uses HTTP for server-rendered page requests, form submissions, and selected machine-readable endpoints, with route semantics defined by the project’s documented contracts.

**HttpOnly Cookie**: Browser cookie attribute preventing JavaScript from accessing the cookie value, protecting it from XSS attacks. Footbag.org JWT session cookies are always set HttpOnly so client-side scripts cannot read or exfiltrate the token; the browser sends the cookie automatically on requests but the application's JavaScript never touches it.

**HTTPS**: Secure version of HTTP using TLS encryption to protect data in transit. All Footbag.org communication uses HTTPS enforced via CloudFront and nginx, preventing eavesdropping and tampering.

**IAM (Identity and Access Management)**: AWS service controlling who can access which AWS resources. Footbag.org uses IAM roles granting Lightsail instance permission to read S3 and Parameter Store without exposing static credentials in code.

**Idempotency Marker**: Unique client-generated token ensuring duplicate requests don't create duplicate side effects. Footbag.org uses idempotency keys for payment operations; if browser retries after network failure, second charge won't occur.

**Infrastructure as Code (IaC)**: Practice of defining cloud infrastructure in version-controlled configuration files rather than through manual console actions. Footbag.org uses Terraform under /terraform to manage Lightsail, S3, CloudFront, IAM, Route 53, Parameter Store, CloudWatch, and SNS resources; manual AWS console changes are prohibited except during emergency incident response and must be codified immediately afterward.

**ISO 8601**: International standard for date/time representation (YYYY-MM-DDTHH:MM:SSZ). Footbag.org stores all timestamps in ISO 8601 UTC format for timezone-independent sorting and filtering. Example: 2025-01-15T14:30:00Z represents January 15, 2025 at 2:30 PM UTC.

**JavaScript**: Programming language running in web browsers enabling interactive features. On footbag.org it enhances server-rendered pages with client-side form validation, autocomplete and media previews; pages render and forms submit without it, since server-side validation is authoritative. TypeScript (which compiles to JavaScript) is used for all client-side code.

**JOB notation**: The 1995 freestyle notation that describes a trick by the movement it is rather than the name it carries. Public definition: `/freestyle/glossary#term-jobs-notation`.

**JSON (JavaScript Object Notation)**: Lightweight text format for structured data using keys and values. Footbag.org uses JSON as the data interchange format for API responses, webhook payloads, and local development configuration files.

**JWT (JSON Web Token)**: Compact, URL-safe means of representing claims between parties using JSON and cryptographic signatures. Footbag.org uses JWTs in secure cookies for stateless authentication, including member ID, roles, and passwordVersion for immediate cross-device logout on password change.

**kid (Key ID)**: JWT header field identifying which signing key was used to create a token. Footbag.org includes kid in every JWT header, carrying the configured alias of the active AWS KMS asymmetric key; the verifier trusts one key at a time, so a key rotation signs every member out.

**KMS (Key Management Service)**: AWS service managing cryptographic keys using hardware security modules (HSMs) with full audit trails. Footbag.org uses KMS for three purposes: JWT signing uses an asymmetric RSA-2048 key pair (kms:Sign at login, kms:GetPublicKey cached at startup for fast in-process verification); ballot encryption uses envelope encryption where kms:GenerateDataKey produces a fresh per-ballot AES-256-GCM data key that is used immediately and never stored in plaintext, with the encrypted data key (CiphertextBlob) stored alongside the ballot ciphertext; and a customer-managed secrets key per environment encrypts SSM SecureString parameters and the alarm and mail feedback notification topics. The web runtime role holds kms:Decrypt on the secrets key only, never on the ballot key, so even a compromised container cannot decrypt stored ballots. In code, JWT signing is accessed through the `JwtSigningAdapter` interface (DD §1.9); production uses `createKmsJwtAdapter`, dev/test uses `createLocalJwtAdapter`. Both produce RS256-signed tokens.

**Legacy username**: The product-facing term for the old footbag.org account identifier stored in the `legacy_user_id` column. Use it consistently in UI copy, error messages, and documentation regardless of the column name, so a member claiming an old account sees the words they knew the account by rather than a database field name.

**Lightsail**: AWS managed virtual private server service providing compute, storage, and networking in simple monthly pricing. Footbag.org runs on a single Lightsail 4GB instance (approximately $24/month) hosting proxy, web app, and worker containers. Simpler and cheaper than EC2 for single-server deployments.

**Magic Byte Verification**: Security check that reads the first bytes of an uploaded file and confirms they match the known binary signature (magic bytes) for the declared file type (e.g., JPEG starts with FF D8 FF). Footbag.org rejects uploads whose magic bytes don't match their declared MIME type, preventing disguised executables from being processed by the Sharp image library.

**MX (Mail Exchanger) record**: The DNS record naming which servers accept mail for a domain. It is independent of the address records the web uses in mechanism, so changing where the website points does not touch where mail goes and either is changed without the other. They are not independent in requirement: the site needs both the zone and the apex mail records under IFPA control to be fully functional, because the zone gates the certificates and authenticated sending while the mail records gate every address the site publishes to receive on. Mail stops reaching an address the moment its domain's mail record moves, not when the previous server is later switched off, so an address that does not exist at the new destination loses mail from the change itself.

**Middleware**: Express function executing during request/response cycle before reaching route handlers. Footbag.org uses middleware for authentication (JWT validation), logging (request/response tracking), error handling (consistent error responses), and request parsing (JSON body parsing).

**Modifier (freestyle)**: A transformation applied to an existing freestyle trick and not normally performed on its own. Each modifier and its ADD is a row in the modifier registry, edited in the modifier editor. Public definition: `/freestyle/glossary#term-modifier`.

**Nginx**: High-performance web server and reverse proxy. Footbag.org uses nginx container for TLS termination, static asset serving, and routing requests to Express application containers.

**Node.js:** JavaScript runtime built on Chrome's V8 engine enabling server-side JavaScript execution. Footbag.org uses the exact Node.js LTS (Long Term Support) version pinned in `.nvmrc` as the application runtime for both web server and background workers. Single language (TypeScript/JavaScript) across frontend and backend.

**Observational (freestyle)**: Describes a name or grouping seen in outside sources but not canonical in the dictionary. Observational tricks appear only on the Emerging Vocabulary page, and an observational grouping never changes a trick's family.

**OOM (Out of Memory)**: Condition where a process attempts to allocate more memory than its limit allows. Docker kills a container that exceeds its mem_limit with an OOM error; Footbag.org configures restart policies so killed containers restart automatically and CloudWatch alerts fire when container memory usage approaches 80-90% to provide advance warning.

**Operational notation**: The token-by-token spelling of a freestyle trick, and the source of truth for what it scores. Public definition: `/freestyle/glossary#term-operational-notation`.

**Operator (freestyle)**: A named set, body movement or structural relationship that combines with a base trick to build a new named trick. Operator structure is the `freestyle_operators` table, edited in the operator editor. Public definition: `/freestyle/glossary#term-operator`.

**Outbox Pattern**: Reliability pattern ensuring email delivery despite transient failures. Footbag.org inserts outbox records into the SQLite database within the same transaction as the business operation that triggers the email, guaranteeing that if the transaction commits the email is queued and if it rolls back neither the event nor the email record exists. A background worker scans for pending entries on a configurable interval (default 30 seconds via `outbox_poll_interval_seconds`), sends via SES with retries and exponential backoff, and moves entries to dead-letter status after maximum retries for admin review.

**Parameter Store**: AWS Systems Manager service storing configuration values and secrets with encryption and access control. Footbag.org stores Stripe API keys, Stripe webhook secrets, and other operational credentials in Parameter Store SecureString parameters. JWT signing and ballot encryption keys are managed exclusively in AWS KMS (non-exportable) and are never stored in Parameter Store.

**PassBack (freestyle source)**: An outside freestyle resource with tutorial videos and a passback world-records list, curated here as media galleries. In play, a passback is giving the previous player another turn. Public definition: `/freestyle/glossary#term-passback`.

**Payment Intent**: Stripe object tracking a single payment's lifecycle from creation through confirmation to settlement. Footbag.org creates payment intents for event registrations and membership upgrades, storing intent IDs in the database for reconciliation. All payment state transitions are keyed by Stripe's payment_intent_id to ensure idempotent handling regardless of webhook retry count.

**PCI DSS (Payment Card Industry Data Security Standard)**: Security standards governing credit card data handling. Footbag.org achieves PCI compliance by never touching card data; Stripe Checkout handles collection and processing entirely, card numbers never reach Footbag.org servers.

**Persona guard**: The pre-go-live check that refuses curated-content and freestyle admin writes from a seeded test persona on a developer checkout, so a persona's test edits never reach the committed content files. It recognises a test persona by its member id.

**Pin**: An exact version fixed for a tool, a dependency, a container image or the host's operating-system release, so every machine runs the same thing and nothing changes until a person changes it. Footbag.org keeps its pins in `ops/tool-versions.env`, with `.nvmrc`, `.python-version` and the lockfiles, each carrying a checksum or image digest wherever the artifact is downloaded, so a tampered or repointed download is refused; a version range or floating tag is refused by the conventions gate. Moving a pin, a bump, is a reviewed change made through the pin's owning script, and the System Administrator's patching decision is what moves one.

**PRAGMA**: SQLite configuration directive executed as a SQL statement to control database behavior. Footbag.org applies five startup PRAGMAs: journal_mode=WAL (concurrent reads during writes), foreign_keys=ON (referential integrity), busy_timeout=5000 (5-second lock wait), synchronous=NORMAL (safe faster writes), and cache_size=-64000 (64MB read cache). Operational PRAGMAs like wal_checkpoint are executed at runtime separately.

**Prepared Statement**: SQL query compiled into executable bytecode once at application startup and reused for every subsequent execution, with parameters bound at call time. Footbag.org prepares all statements in db.ts at startup (50-100 total, grouped by domain), calling them with positional parameters (?) via better-sqlite3 methods; this eliminates repeated SQL compilation overhead and provides complete SQL injection protection.

**Progressive Enhancement**: Web development approach where core functionality works with plain HTML and full page reloads, with JavaScript used only to enhance the experience. This is footbag.org's model: server-rendered pages with native-POST forms, so core navigation and form submission function without JavaScript, while JavaScript adds interactive enhancements such as autocomplete and media previews. Stripe's hosted checkout is the one functional exception, as a third-party dependency. See also: JavaScript.

**Receipt Token**: UUID returned to voter after casting ballot, enabling verification that vote was recorded without revealing vote contents or linking voter identity to specific ballot. Voter can check that their receipt token appears in public election results.

**Reconciliation Job**: A scheduled nightly job that matches Stripe payment records against platform transaction records, detecting discrepancies from webhook failures or timing issues (missing webhooks, amount or status mismatches, unexpected duplicates) and recording them as reconciliation issues for admin review.

**Recovery Point Objective (RPO)**: The maximum acceptable amount of data that can be lost in a failure, measured in time. Footbag.org achieves an RPO of 5-10 minutes through a host-side systemd timer that uploads a consistent SQLite database snapshot to S3 every 5 minutes. Every snapshot replicates continuously to a second region, so the recovery point for a regional loss is at most the five-minute backup window plus replication lag, bounded at 15 minutes.

**Recovery Time Objective (RTO)**: The maximum acceptable time to restore normal service after a failure. Footbag.org targets an RTO of approximately 5 minutes: download the latest S3 backup, run PRAGMA integrity_check to validate the snapshot, replace the local database file, re-apply the erasures the restored snapshot records as due, restart application containers, and verify health endpoints return OK.

**REST (Representational State Transfer)**: Architectural style for web APIs using HTTP methods and stateless communication. Footbag.org does not have a REST API but could add on in the future to support a phone app for example.

**Route 53**: AWS DNS service providing domain name management. Footbag.org uses Route 53 for footbag.org DNS records (alias to the CloudFront distribution). There is no Route 53 health check or automatic failover; when the origin is unavailable, CloudFront serves a static maintenance page from S3.

**Ruling (freestyle)**: A decision in force on a freestyle question of identity, scoring or naming.

**Run (freestyle)**: A continuous, unplanned flow of tricks linked one after another, counted in contacts. Public definition: `/freestyle/glossary#term-run`.

**S3 (Simple Storage Service)**: AWS object storage service providing scalable, durable file storage. Footbag.org uses S3 to store uploaded photos (two processed variants per photo), SQLite database backup snapshots uploaded every 5 minutes, and the legacy archive. Application state (members, events, registrations, etc.) is stored in a SQLite database, not in S3.

**S3 Lifecycle Rules**: Automated policies transitioning objects between storage classes or deleting after expiration. Footbag.org uses lifecycle rules to expire noncurrent object versions (30 days on the media buckets, 90 days on the snapshots bucket), to age the snapshot prefixes out at two days for the routine stream, thirty days for hourly and four hundred days for daily, and to abort incomplete multipart uploads, preventing unbounded storage growth.

**S3 Object Lock (WORM)**: S3 feature preventing objects from being modified or deleted for a specified retention period, enforcing Write Once Read Many semantics. Footbag.org applies Object Lock (GOVERNANCE mode, 90-day retention) to the cross-region disaster-recovery database-snapshot bucket, so routine backups cannot be deleted before their retention window elapses, while a privileged operator can still honor a lawful erasure request.

**S3 One Zone-IA**: S3 storage class storing data in a single availability zone at lower cost than standard S3, suitable for data that can be recreated if lost. Footbag.org uses One Zone-IA for the photo backup bucket (cross-region replication target) to reduce backup storage costs.

**SameSite=Lax**: Cookie attribute instructing browsers to send the cookie on same-site requests and top-level navigations, but not on cross-site subrequests (e.g., image or form loads from other domains). Footbag.org pairs SameSite=Lax with strict HTTP verb discipline and Origin-header pinning on state-changing requests (see the CSRF entry) instead of synchronizer tokens; all session cookies are set with this attribute.

**Scoring bracket**: In execution notation, a bracketed flag marking one scoring component, such as `[DEX]`, `[BOD]`, `[XBD]`, `[DEL]`, `[UNS]`, `[PDX]` or `[XDEX]`. When a trick's execution notation carries them, their count must equal its ADD. `[KICK]` marks a kick ending and never scores.

**Sealed delivery**: The file a dev-and-tester receives when onboarded: their host account's one-time password, their IAM access key, the account's role ARNs and the staging host's pinned keys, sealed with `age` to their own SSH public key. `scripts/onboard-dev-tester.sh` makes it on a `footbag-operator` holder's machine, and `scripts/accept-dev-tester-onboarding.sh` opens it on the newcomer's, which is the same machine when a holder onboards themselves.

**Service Layer**: Business logic layer implementing domain rules and coordinating data operations. Footbag.org services contain all business logic (membership tier validation, event state transitions, payment processing workflows) isolated from controllers (HTTP concerns) and adapters (storage concerns). Services are pure TypeScript functions for easy testing.

**SES (Simple Email Service)**: AWS managed email service handling sending and reputation management. Footbag.org uses SES for transactional emails (password reset, event notifications, payment receipts) with DKIM/SPF/DMARC authentication. Development and staging use the stub SES adapter (no AWS calls); production uses live SES.

**Session Manager**: AWS service providing IAM-authenticated shell access to managed instances. The project does not use it. Adopting it for Lightsail would require Systems Manager Hybrid Activations, installing the SSM Agent on each instance, and turning on the advanced-instances tier (approximately $5/month per Lightsail instance for non-EC2 Session Manager access). The added cost and operational surface conflict with the volunteer-maintainability and cost-ceiling principles in DD §1.6 and §9.2. Host shell access uses hardened SSH instead, on separate paths for administrators and dev-and-testers; see DEVOPS_GUIDE.md (private GitHub repo), "Host shell access".

**Set (freestyle)**: The launch action that begins a freestyle trick and positions the bag; also the named launch systems. Public definition: `/freestyle/glossary#term-set`.

**Sidecar (curated media)**: The small data file kept beside each curated clip or gallery in the curated media folder, holding its metadata. Before go-live, the curated-media seeder builds the curated media rows from the sidecars.

**SSH (Secure Shell)**: Standard secure remote shell protocol for host administration. Footbag.org uses hardened SSH on Lightsail for exceptional operational tasks, administrators to the shared `footbag` account with their own keys and dev-and-testers to their own named staging accounts such as troubleshooting, deployment verification, restore work, patching, and manual recovery. Private keys are never shared between people; shell access is controlled through individual accounts, key lifecycle management, and source-IP-restricted port-22 rules.

**Sharp**: High-performance Node.js image processing library using libvips. Footbag.org uses Sharp to resize uploaded photos to two variants (thumbnail bounded at 600 pixels on the longest edge, display 800px width), re-encode at 85% JPEG quality, and strip all EXIF metadata. Re-encoding through Sharp also destroys any malware embedded in uploaded files by converting to raw pixels and back. Processing is synchronous; users wait 2-5 seconds and receive immediate success or failure feedback.

**Shim**: A small stand-in program that carries the name of a real command and sits earlier on the PATH, so every caller reaches it instead and it passes each call through to the real thing elsewhere. Footbag.org needs one for ffmpeg alone: it is the only tool the code runs as an operating-system program rather than a package a lockfile pins, a workstation's or CI runner's own ffmpeg is a different release from production's, and before go-live some of the video production serves is encoded off the servers, by the curator seeder on the operator's workstation. After go-live every curated video is uploaded through the admin page on staging or production and transcoded by the deployed image container, so the shim then serves only local development and the tests. Footbag.org installs `ffmpeg` and `ffprobe` shims on workstations and CI runners: each runs production's own ffmpeg inside a container built from the image container's pinned base and package, as the calling user, with the working directory, `/tmp` and the home directory mounted at the same paths, and with the image worker's encoder timeout applied as a hard kill. The development image worker, the tests and the data tools therefore encode with the exact version production runs, with no change to the code that calls them.

**SIGTERM**: Unix signal sent to a process requesting graceful shutdown. When Docker stops a container, it sends SIGTERM to allow the application to finish in-flight work before exiting. Footbag.org handles SIGTERM by stopping new request acceptance, waiting up to 30 seconds for active transactions to complete, running a final WAL checkpoint, closing the SQLite connection, and then exiting cleanly; the host takes the final S3 backup after the container exits.

**SNS (Simple Notification Service)**: AWS managed messaging service that delivers notifications to subscribers via email, SMS, or HTTP endpoints. Footbag.org uses SNS topics as the delivery mechanism for CloudWatch alarms, routing both warning-level and critical alerts to the operations team email.

**Soft Delete**: Deletion pattern marking records as deleted without immediate physical removal. Footbag.org sets a deleted_at timestamp on deleted records; database views automatically filter WHERE deleted_at IS NULL so queries never accidentally expose deleted data. Member personal data is purged after the configurable grace period (default 90 days, `member_cleanup_grace_days`) while an anonymized stub row is retained for referential integrity. Foreign keys use ON DELETE NO ACTION to prevent accidental hard deletes while relationships exist.

**SPF (Sender Policy Framework)**: Email authentication method listing IP addresses authorized to send mail for a domain. Footbag.org publishes SPF record authorizing AWS SES and Google Workspace, preventing spammers from forging footbag.org sender addresses.

**Sport**: Footbag. Its branches are disciplines, each discipline's competitions are categories, and each category's player brackets are divisions.

**SQLite**: Lightweight, file-based relational database engine embedded directly in the application process, requiring no separate database server. Footbag.org stores all application state (except photos) in a single SQLite file (footbag.db) accessed through the better-sqlite3 library; it supports full SQL, ACID transactions, and foreign key constraints while eliminating connection management, replication lag, and database server costs.

**SSE-S3 (Server-Side Encryption with S3-Managed Keys)**: S3's default encryption mode that transparently encrypts all stored objects using AES-256 with keys managed entirely by Amazon. Footbag.org enables SSE-S3 on all S3 buckets; encryption and decryption are automatic and transparent to the application, meeting security requirements for non-regulated data at zero additional cost or configuration.

**Staging**: Three different things share this word. The *environment*, `FOOTBAG_ENV=staging`, is a configuration of the application. The *staging host* is the AWS Lightsail instance `footbag-staging-web`, or the name a restore from snapshot gave it, that runs it. `footbag-staging` is also an *SSH alias*: an entry in each person's own `~/.ssh/config` naming that host's address and port, written by script, which operator scripts connect through. None of these is local development, which is `FOOTBAG_ENV=development` on a contributor's own machine.

**Stall (freestyle)**: Holding the bag still on a contact surface, such as a toe stall or a clipper stall. Older sources, and the `[DEL]` scoring bracket, call it a delay. Public definition: `/freestyle/glossary#term-stall`.

**Standardized Hashtag**: Enforced-format hashtag with uniqueness validation for events (for example `#event_2025_beaver_open`) and clubs (for example `#club_new_zealand_wellington_hack_crew`). Members uploading media can tag with these hashtags for automatic gallery linking; the system validates uniqueness at event or club creation.

**Stateless JWT**: Authentication approach using self-contained tokens that carry claims (member ID, roles, passwordVersion) without requiring server-side session storage. Note that Footbag.org's implementation is not purely stateless: every authenticated request verifies the JWT signature cryptographically and then reads the member record from the database to confirm passwordVersion matches, enabling immediate cross-device invalidation on password change. JWT claims serve as routing hints; the database read is authoritative for access control.

**String notation**: Writing linked freestyle tricks out with an arrow between them, for example Mirage>Clipper>ss Legover. Public definition: `/freestyle/glossary#term-string-notation`.

**Stripe**: Payment processor handling credit card transactions, subscriptions, and payouts. Footbag.org uses Stripe Checkout for one-time payments (membership dues, event registrations, one-time donations), Stripe Subscriptions for recurring annual donations, and Stripe webhooks (HMAC SHA-256 validated) for payment status notifications. PCI compliance handled by Stripe's hosted forms.

**Stripe Checkout**: Hosted payment page managed by Stripe collecting card details securely. Footbag.org redirects members to Stripe Checkout for payment; Stripe handles PCI compliance and returns to Footbag.org with payment result.

**Stripe Subscriptions**: Recurring billing feature automatically charging members monthly or annually. Footbag.org uses subscriptions for recurring annual donations only (membership tiers are lifetime and do not renew). Member-initiated cancellation stops future charges; the webhook on `customer.subscription.deleted` transitions the local subscription record to canceled.

**Stripe Webhook**: HTTP callback from Stripe notifying Footbag.org of payment events (payment succeeded, subscription canceled, payment failed). Footbag.org validates webhook signatures using HMAC-SHA256 and processes each event synchronously and idempotently, deduplicated via the `stripe_events` table.

**Surface (freestyle)**: Short for contact surface: the part of the foot or body that meets the bag, such as the toe or the clipper. Public definition: `/freestyle/glossary#term-contact-surface`.

**Terraform**: Open-source infrastructure-as-code tool using declarative configuration files (.tf) to provision and manage cloud resources. Footbag.org defines all AWS infrastructure in Terraform under the /terraform directory; running terraform plan shows a diff of planned changes and terraform apply creates or updates resources, enabling reproducible environment creation and infrastructure change review via pull requests.

**Tier**: On this site, a member's membership tier, Tier 0 to Tier 3, set out in the user stories' Membership Tiers and Flags section. Freestyle uses three other senses, always with their qualifier: an ADD level, the group of tricks sharing one ADD value on the dictionary's by-ADD view; a string-quality level, a named minimum ADD for every trick in a string, such as Tiltless (at least 2 ADD); and a family tier, the display rank a curator gives a trick family: Family Parent, a lineage taught with its own page; Minor Lineage, a real but secondary lineage; or Foundational Terminal Surface, a catch surface such as toe or clipper that nearly every trick lands on.

**TLS (Transport Layer Security)**: Cryptographic protocol encrypting internet communications between browsers and servers. Footbag.org uses TLS 1.2+ for all HTTPS connections via CloudFront and nginx, protecting credentials and personal data in transit.

**Trick (freestyle)**: A recognized freestyle movement pattern that resolves to a defined outcome, usually a stall or a kick. Each trick is a row in the dictionary table `freestyle_tricks`, edited in the trick editor. Public definition: `/freestyle/glossary#term-trick`.

**Tricks of the Trade**: A freestyle tutorial video series, curated as a media gallery and cited as a tutorial source.

**TypeScript**: Typed superset of JavaScript adding static type checking at compile time. Footbag.org uses TypeScript for all application code (server, worker, optional client enhancement) catching type errors during development instead of production. Compiles to JavaScript for Node.js execution.

**Unicode Normalization (NFC)**: Process converting Unicode text to canonical composed form, eliminating visually identical but byte-different representations. Footbag.org normalizes all user input (hashtags, captions, names) to NFC preventing homograph attacks and ensuring consistent string comparisons.

**Uptime (freestyle)**: The phase of a trick before the bag's peak, while it rises; an uptime set or dexterity happens then. Public definition: `/freestyle/glossary#term-uptime`.

**UUID (Universally Unique Identifier)**: 128-bit identifier formatted as 32 hexadecimal digits in five groups (8-4-4-4-12). Footbag.org uses UUID v4 (random) for entity IDs (member IDs, event IDs, media IDs) eliminating collision risk and preventing ID enumeration attacks. Example: 550e8400-e29b-41d4-a716-446655440000.

**View Model**: A structured object that a controller passes to a template to render a page. The view model contains exactly the data and flags the template needs (member tier, role flags, labels) without exposing raw storage details such as S3 paths.

**WAF (Web Application Firewall)**: AWS managed firewall service that can filter web traffic at the CloudFront edge before requests reach the origin server. Footbag.org does not use one: volumetric DDoS is handled by AWS Shield Standard, and application abuse by Turnstile plus in-process rate limiting on the Lightsail instance.

**Webhook**: HTTP callback allowing external services to notify applications of events. Footbag.org receives Stripe webhooks for payment events (payment succeeded, subscription canceled) validated using HMAC SHA-256 signatures. Webhook handlers process each event synchronously and idempotently (deduplicated via the `stripe_events` table), so Stripe retries are safe.

**WAL (Write-Ahead Logging):** SQLite journal mode where changes are written to a separate WAL file before being committed to the main database file, allowing unlimited concurrent readers while a writer is active. Footbag.org enables WAL mode via journal_mode=WAL PRAGMA; SQLite checkpoints automatically to merge WAL changes back into the main database file, and the application checkpoints at graceful shutdown; the backup's copy reads the WAL directly, so it never depends on a checkpoint.

**X-Dex**: An extra dexterity worth +1 ADD, scored wherever a trick's execution notation carries the `[XDEX]` marker on a dex. Its +1 is kept in the modifier registry like any modifier's, and the operator definitions say where it fires. Public definition: `/freestyle/glossary#term-x-dex`.

**Zod**: TypeScript schema validation library providing runtime type checking. Footbag.org uses Zod at controller boundaries to validate all incoming request data (required fields, types, formats, lengths) before reaching business logic.

**Zone (DNS)**: The set of records answering for a domain and everything beneath it, held by whichever nameservers the registrar delegates to. Whoever holds the zone holds every record in it, including mail routing, which is why authority over the zone and the routing values inside it are separate questions: the values can be copied across unchanged while authority moves. A zone can be copied to a new set of nameservers record for record, so authority changes hands without any answer changing.

**END OF GLOSSARY DOCUMENT**
