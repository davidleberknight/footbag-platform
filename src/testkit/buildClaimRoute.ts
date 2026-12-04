/**
 * GET /dev/build-claim?as=<legacyMemberId> — non-prod only.
 *
 * The generic real-flow claim affordance: builds a claimed account for any real
 * migrated legacy record and signs the caller in as it, so the opt-in real-claim
 * crawl and this route's own suite can verify that migrated real-world data
 * renders and behaves once claimed. No page offers it: the claim, its club joins
 * and any co-leadership it earns persist on shared staging and the persona
 * refresh never undoes them, so a tester who wanted to see real data would
 * change it for everyone. It is reached by address only.
 *
 * If the record is not claimed yet, this runs the real
 * register → verify → claim → onboarding journey to build the claimant account,
 * then mints the session cookie with the same production primitive /dev/switch
 * uses and redirects to the claimed member's profile. If the record is already
 * claimed it reuses that member and just mints the cookie, so a repeat hit is safe
 * and rebuilds nothing.
 *
 * Non-prod (dev + staging): the /dev mount already excludes production and this
 * handler refuses production as defense in depth. Part of src/testkit/ and
 * excluded from the production image by the env-gated mount plus the build-time
 * strip.
 */
import { Request, Response, NextFunction } from 'express';
import { config } from '../config/env';
import { auth as authDb } from '../db/db';
import { createSessionJwt } from '../services/jwtService';
import { issueSessionCookie } from '../lib/sessionCookie';
import { memberOnboardingService } from '../services/memberOnboardingService';
import { appendAuditEntry } from '../services/auditService';
import { PERSONA_SWITCH_AUDIT_ACTION_TYPE } from './personaFactory';
import { ensureRealClaimMember, RealClaimRefusedError } from './realClaimJourney';
import { PERSONAS_ONLY_ON_COPY_MESSAGE, databaseIsProductionCopy } from './productionCopyGuard';

interface SessionMemberRow {
  id: string;
  slug: string | null;
  display_name: string | null;
  password_version: number;
  is_admin: number;
}

// A legacy_member_id is an opaque short token (numeric or dash/underscore-joined).
// Validating the shape rejects a missing or malformed param before it reaches the
// builder and keeps the value safe to interpolate into the derived slug.
const LEGACY_ID_SHAPE = /^[A-Za-z0-9_-]{1,64}$/;

export async function getDevBuildClaim(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    if (config.footbagEnv === 'production') {
      res.status(404).send('build-claim is not available in production');
      return;
    }
    const asParam = req.query.as;
    const legacyMemberId = typeof asParam === 'string' ? asParam.trim() : '';
    if (!LEGACY_ID_SHAPE.test(legacyMemberId)) {
      res.status(400).send('build-claim requires ?as=<legacy_member_id>');
      return;
    }

    // A copy of production holds real members' claims, and building a new
    // claim account would act on a real member's record, so a copy refuses
    // the route before it reads or builds anything.
    if (databaseIsProductionCopy()) {
      res.status(403).send(PERSONAS_ONLY_ON_COPY_MESSAGE);
      return;
    }
    const { memberId } = await ensureRealClaimMember(legacyMemberId);
    const row = authDb.findMemberForSession.get(memberId) as SessionMemberRow | undefined;
    if (!row) {
      throw new Error('build-claim: the claimant member is not a switchable session member');
    }

    const role = row.is_admin ? 'admin' : 'member';
    const isMember = memberOnboardingService.isOnboardingComplete(row.id);
    const cookieValue = await createSessionJwt(row.id, role, row.password_version, isMember);
    issueSessionCookie(res, cookieValue, req, { archiveAccess: isMember });

    appendAuditEntry({
      actionType: PERSONA_SWITCH_AUDIT_ACTION_TYPE,
      actorType: 'system',
      actorMemberId: null,
      entityType: 'member',
      entityId: row.id,
      reasonText: 'dev /dev/build-claim real-record build + cookie issuance',
      metadata: { slug: row.slug, legacyMemberId },
    });

    res.redirect(302, `/members/${row.slug}`);
  } catch (err) {
    // A refused target is the caller's to correct, so answer it directly with the
    // builder's own explanation instead of letting it read as a server fault: a
    // record the dataset does not hold is a not-found, and one it holds but cannot
    // register under is a conflict between the request and the loaded data.
    if (err instanceof RealClaimRefusedError) {
      res.status(err.kind === 'no_record' ? 404 : 409).send(err.message);
      return;
    }
    next(err);
  }
}
