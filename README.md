# footbag-platform

![CI](https://github.com/davidleberknight/footbag-platform/actions/workflows/ci.yml/badge.svg)
![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-blue.svg)

> Modernizing **footbag.org** under the auspices of the **International Footbag Players Association (IFPA)**.

This repository contains the open-source modernization project for the global footbag community.

- **Maintainer:** [David Leberknight](https://github.com/davidleberknight); see [GOVERNANCE.md](GOVERNANCE.md)
- **Institutional context:** Developed under IFPA auspices
- **Goal:** A simple, low-cost, volunteer-maintainable platform for long-term community use

Legacy site (HTTP only): [http://www.footbag.org/](http://www.footbag.org/)

## Start Here

- **Humans:** read [docs/PROJECT_SUMMARY.md](docs/PROJECT_SUMMARY.md)
- **AI tools:** read [PROJECT_SUMMARY_CONCISE.md](PROJECT_SUMMARY_CONCISE.md)

**Active project planning, operations, and anything private or otherwise not suitable for this public GitHub repo** live in a private repository. This includes `DEVOPS_GUIDE.md`, `AWS_OPERATIONS.md`, the GitHub Issues task-tracking board, and more. The separate repo also holds archived and private data, and IFPA-internal docs and archives.

## Current Project State

Most functionality required for Go-Live is done and deployed on AWS. This is the baseline for ongoing work. Stay tuned for a go-live date! We are working through the final details.

## Quickstart

On Ubuntu (or WSL Ubuntu), `scripts/setup-dev-workstation.sh` installs every required tool at its pinned version, including Node and Python, and the npm dependencies. The full procedure is in [docs/DEV_ONBOARDING.md](docs/DEV_ONBOARDING.md).

```bash
git clone https://github.com/davidleberknight/footbag-platform.git
cd footbag-platform
bash scripts/setup-dev-workstation.sh   # pinned tools; runs npm ci too
./run_dev.sh   # first run seeds the database, then serves the site locally
npm test       # unit and integration tiers
```



## Architecture

```mermaid
flowchart TB
    U[Visitors and Members] -->|HTTPS| CF[CloudFront]
    CF -->|dynamic HTML, static assets| N
    CF -->|/media-store/*| S3M[(S3 media)]
    CF -->|archive subdomain, signed cookies| S3A[(S3 legacy archive)]
    CF -.origin down.-> MP[(S3 maintenance page, us-west-2)]
    subgraph LS [AWS Lightsail - four Docker containers]
        N[nginx] --> W[web: Express controllers and services]
        WK[worker: email outbox, daily jobs]
        IMG[image: Sharp, ffmpeg]
        W --> DB[(SQLite)]
        WK --> DB
    end
    W -.IAM roles, no hardcoded secrets.-> AWS[SES - KMS - Parameter Store - CloudWatch]
    DB -->|snapshots every 5 min| S3B[(S3 snapshots)]
    IMG -->|photo variants| S3M
    S3B -->|every snapshot, hourly and daily under Object Lock| DR[(us-west-2 DR copies)]
    S3M -->|replicated| DR
```



The full diagram set (infrastructure topology, four-layer software architecture, auth and request flows, environment parity) is in [docs/DIAGRAMS.md](docs/DIAGRAMS.md).

## Claude Code

This repository doubles as a worked example of a production Claude Code harness:

- [CLAUDE.md](CLAUDE.md): the always-loaded operating rules (authority order, non-negotiable rules, workflow). The AI loads this file first, every session.
- [docs/CLAUDE_CODE_GUIDE.md](docs/CLAUDE_CODE_GUIDE.md): how and why the harness is built this way, section by section, mapped to Anthropic's published best practices.
- Skills (repeatable procedures), path-scoped rules (per-layer coding conventions), and fixture-tested hooks, including an obfuscation-resistant read-only Bash auto-approver and a Stop hook that blocks low-quality questions to the human.
- Defense in depth: a version-proof permission floor in `.claude/settings.json` with guard hooks layered on top, and a CI self-check (`scripts/ci/assert_claude_harness.sh`) that fails the build when the harness drifts.



## Contributing

- Talk to Dave.
- You can run this code locally (see Quickstart above), but to contribute you need an invitation as a collaborator on this repository and on the private dev-tester repository, used for bug reports, and to the team Discord server, used for dev-tester conversation. Access to the maintainers' private operations repository is granted separately, and is a hard prerequisite for all operations work: every environment's Terraform values live there and are reached by symlink, so without it no AWS environment can be planned or applied. Local development and the test suite need none of it.
- [CONTRIBUTING.md](CONTRIBUTING.md).
- [SECURITY.md](SECURITY.md) for vulnerability reporting by anyone outside the team (developers and testers report every bug, security problems included, in the private dev-tester repository).
- **Do not report security vulnerabilities in public.**



## Project Documentation

- [docs/BACKGROUND_JOBS.md](docs/BACKGROUND_JOBS.md): the background jobs: what each must do, its cadence, and how it is watched.
- [docs/CLAUDE_CODE_GUIDE.md](docs/CLAUDE_CODE_GUIDE.md): AI coding instructions as rules, procedures as skills, question-asking scheme, guardrails, and token-use efficiency / context-window management harness.
- [docs/DATA_GOVERNANCE.md](docs/DATA_GOVERNANCE.md): GDPR compliance, privacy boundaries, sensitivity tiers, and data-handling rules (members, historical persons, search, exports, erasure).
- [docs/DATA_MODEL.md](docs/DATA_MODEL.md): data model and schema semantics.
- [docs/DESIGN_DECISIONS.md](docs/DESIGN_DECISIONS.md): architectural decisions and rationale.
- [docs/DEV_ONBOARDING.md](docs/DEV_ONBOARDING.md): developer setup and onboarding; for contributing, see [CONTRIBUTING.md](CONTRIBUTING.md).
- [docs/DIAGRAMS.md](docs/DIAGRAMS.md): solution architecture diagrams.
- [docs/FREESTYLE.md](docs/FREESTYLE.md): the freestyle subsystem, what it covers, who owns each fact, and how to change it safely.
- [docs/GLOSSARY.md](docs/GLOSSARY.md): terminology and jargon.
- Legacy-data migration: the design lives in the Legacy Data Migration decision in [docs/DESIGN_DECISIONS.md](docs/DESIGN_DECISIONS.md) and the claim and onboarding user stories, and the pipeline validation gates are in [docs/TESTING.md](docs/TESTING.md). The go-live gate index, operational readiness, rollback posture, cutover sequencing, and stakeholder coordination live in GO_LIVE_PLAN.md (private GitHub repo), which is the source of truth for go-live planning.
- [docs/PROJECT_SUMMARY.md](docs/PROJECT_SUMMARY.md): project overview.
- [docs/TESTING.md](docs/TESTING.md): testing strategy and methodology.
- [docs/USER_STORIES.md](docs/USER_STORIES.md): intended functional behaviors and success criteria.

NOTE: `DEVOPS_GUIDE.md` and `AWS_OPERATIONS.md` are private, along with Project Management tools.

## Technology Stack

TypeScript · Node.js · Express · Handlebars · SQLite · AWS (Lightsail, S3, SES, CloudFront, Route53) · Docker · Terraform · Stripe 

## License and Trademarks

- Code in this repository is licensed under the **Apache License 2.0**; see [LICENSE](LICENSE).
- IFPA names, logos, and marks are **not** granted under Apache-2.0; see [TRADEMARKS.md](TRADEMARKS.md).

---

*Built for the global footbag community.*