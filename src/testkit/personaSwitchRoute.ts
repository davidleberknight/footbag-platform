/**
 * GET /dev/switch?as=<slug> — issue a real session cookie for any active,
 * email-verified, non-deceased member with that slug, seeded or not.
 *
 * Development and staging only: the /dev mount is registered behind a
 * config.footbagEnv check (development or staging) and stripped from the
 * production image, so the route does not exist in production. The harness only
 * chooses which member to act as; the cookie itself is minted by the same
 * production primitive (createSessionJwt) and verified by the same auth
 * middleware production uses, never a parallel auth-bypass.
 *
 * Looks the member up by slug via the same session-member query the auth
 * middleware uses (members_active, email-verified). Unknown slug → 404. On a
 * copy of production a member who is not a synthetic persona → 403.
 * Every issuance writes an audit entry with action_type 'testkit.persona_switch'.
 */
import { Request, Response, NextFunction } from 'express';
import { auth as authDb } from '../db/db';
import { createSessionJwt } from '../services/jwtService';
import { issueSessionCookie } from '../lib/sessionCookie';
import { memberOnboardingService } from '../services/memberOnboardingService';
import { appendAuditEntry } from '../services/auditService';
import { PERSONA_SWITCH_AUDIT_ACTION_TYPE } from './personaFactory';
import { PERSONAS_ONLY_ON_COPY_MESSAGE, testRouteMayActAs } from './productionCopyGuard';

interface SessionMemberRow {
  id: string;
  slug: string | null;
  display_name: string | null;
  password_version: number;
  is_admin: number;
}

export async function getDevSwitch(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const asParam = req.query.as;
    const slug = typeof asParam === 'string' ? asParam : undefined;
    if (!slug) {
      res.status(400).send('dev/switch requires ?as=<persona-slug>');
      return;
    }

    const row = authDb.findMemberForSessionBySlug.get(slug) as
      | SessionMemberRow
      | undefined;
    if (!row) {
      res.status(404).send('no persona with that slug');
      return;
    }
    if (!testRouteMayActAs(row.id)) {
      res.status(403).send(PERSONAS_ONLY_ON_COPY_MESSAGE);
      return;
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
      reasonText: 'dev /dev/switch persona cookie issuance',
      metadata: { slug },
    });

    res.redirect(302, '/');
  } catch (err) {
    next(err);
  }
}
