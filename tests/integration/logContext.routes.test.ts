/**
 * What a line in the application log carries, and how many lines one failure
 * writes. An operator searching after a failure starts from one line and needs
 * every other line of the same request, who was signed in, and what failed.
 *
 * Read from the written output, not from a spy on the logger, because the
 * request context joins the line as it is written.
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll, afterEach, vi } from 'vitest';
import BetterSqlite3 from 'better-sqlite3';
import request from '../fixtures/supertestWithOrigin';
import { setTestEnv, createTestDb, cleanupTestDb, importApp } from '../fixtures/testDb';
import { insertMember, completeOnboarding, insertMemberTierGrant, createTestSessionJwt } from '../fixtures/factories';
import { expectLoggedError } from '../setup-env';

const { dbPath } = setTestEnv('3331');
// The level production runs at, so a line this suite reads is one an operator sees.
process.env.LOG_LEVEL = 'warn';

const MEMBER_ID = 'member-log-context-1';
const MEMBER_SLUG = 'log_context';
const REQUEST_ID = /^[0-9a-f]{32}$/;

let createApp: Awaited<ReturnType<typeof importApp>>;
let clubService: typeof import('../../src/services/clubService').clubService;
let ops: typeof import('../../src/services/operationsPlatformService').operationsPlatformService;
let lines: Array<Record<string, unknown>>;

beforeAll(async () => {
  const db = createTestDb(dbPath);
  insertMember(db, { id: MEMBER_ID, slug: MEMBER_SLUG });
  insertMemberTierGrant(db, { member_id: MEMBER_ID, new_tier_status: 'tier1' });
  completeOnboarding(db, MEMBER_ID);
  db.close();
  createApp = await importApp();
  ({ clubService } = await import('../../src/services/clubService'));
  ({ operationsPlatformService: ops } = await import('../../src/services/operationsPlatformService'));
});

beforeEach(() => {
  lines = [];
  const keep = (line: unknown): void => { lines.push(JSON.parse(String(line)) as Record<string, unknown>); };
  vi.spyOn(console, 'log').mockImplementation(keep);
  vi.spyOn(console, 'error').mockImplementation(keep);
});

afterEach(() => {
  vi.mocked(console.log).mockRestore();
  vi.mocked(console.error).mockRestore();
});

afterAll(() => cleanupTestDb(dbPath));

const cookie = (): string => `__Host-footbag_session=${createTestSessionJwt({ memberId: MEMBER_ID, role: 'member' })}`;
const at = (level: string): Array<Record<string, unknown>> => lines.filter((l) => l.level === level);

function failClubsPage(err: unknown): () => void {
  const spy = vi.spyOn(clubService, 'getPublicClubsIndexPage').mockImplementation(() => { throw err; });
  return () => spy.mockRestore();
}

describe('the request id', () => {
  it('is the one the proxy sent, and differs between requests that carry none', async () => {
    // Defect caught: a failure's line that cannot be matched to its access-log
    // line, or two visitors' failures sharing one id.
    expectLoggedError('unhandled error');
    const restore = failClubsPage(new Error('boom'));
    const app = createApp();
    const sent = 'a1'.repeat(16);
    await request(app).get('/clubs').set('X-Request-Id', sent);
    await request(app).get('/clubs');
    await request(app).get('/clubs');
    restore();
    const ids = at('error').map((l) => l.requestId);
    expect(ids[0]).toBe(sent);
    expect(ids[1]).toMatch(REQUEST_ID);
    expect(ids[2]).toMatch(REQUEST_ID);
    expect(new Set(ids).size).toBe(3);
  });

  it('is generated when the header holds anything but a request id', async () => {
    // Defect caught: a caller writing text of their own choosing into the log.
    expectLoggedError('unhandled error');
    const restore = failClubsPage(new Error('boom'));
    await request(createApp()).get('/clubs').set('X-Request-Id', 'level=error forged by a caller');
    restore();
    expect(at('error')[0].requestId).toMatch(REQUEST_ID);
  });
});

describe('the signed-in member', () => {
  it('is on the lines of their own request and on no other', async () => {
    // Defect caught: a failure nobody can tie to the member who reports it, or
    // one member's id carried over onto a visitor's line.
    expectLoggedError('unhandled error');
    const restore = failClubsPage(new Error('boom'));
    const app = createApp();
    await Promise.all([
      request(app).get('/clubs?as=member').set('Cookie', cookie()),
      request(app).get('/clubs?as=visitor'),
    ]);
    restore();
    const byUrl = (url: string): Record<string, unknown> => at('error').find((l) => l.url === url)!;
    expect(byUrl('/clubs?as=member').actorMemberId).toBe(MEMBER_ID);
    expect(byUrl('/clubs?as=visitor')).not.toHaveProperty('actorMemberId');
  });
});

describe('an upload', () => {
  const boundary = 'log-context-boundary';
  const post = (body: string, type = `multipart/form-data; boundary=${boundary}`, page = 'edit') =>
    request(createApp())
      .post(`/members/${MEMBER_SLUG}/${page}`)
      .set('Cookie', cookie())
      .set('X-Request-Id', 'b2'.repeat(16))
      .set('Content-Type', type)
      .send(body);
  // The fields a save of the profile needs before it looks at the picture.
  const PROFILE_PARTS = Object.entries({
    city: 'Portland', region: 'OR', country: 'USA', birthDay: '14', birthMonth: '3', birthYear: '1978',
  }).map(([name, value]) => `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`).join('');
  const filePart = (bytes: string, fields = PROFILE_PARTS): string =>
    `${fields}--${boundary}\r\nContent-Disposition: form-data; name="avatar"; filename="a.jpg"\r\nContent-Type: image/jpeg\r\n\r\n${bytes}\r\n--${boundary}--\r\n`;

  it('keeps the request id and the member on a line written after the body is read', async () => {
    // Defect caught: an upload's failure logged with no request and no member,
    // because the parser's own events run outside the request.
    expectLoggedError('unhandled error');
    const { logger } = await import('../../src/config/logger');
    const avatars = await import('../../src/services/avatarService');
    const upload = vi.spyOn(avatars, 'getDefaultAvatarService').mockImplementation(() => ({
      uploadAvatar: async () => {
        logger.warn('probe from inside the upload');
        throw new Error('boom');
      },
    }));
    const res = await post(filePart('x'.repeat(200_000)));
    upload.mockRestore();
    expect(res.status).toBe(500);
    for (const line of [at('warn')[0], at('error')[0]]) {
      expect(line.requestId).toBe('b2'.repeat(16));
      expect(line.actorMemberId).toBe(MEMBER_ID);
    }
  });

  it.each([
    ['before the picture was looked at', ''],
    ['after the picture was refused', PROFILE_PARTS],
  ])('is answered when its form cannot be shown again %s', async (_when, fields) => {
    // Defect caught: a database too busy to show the form again leaves the
    // member's browser waiting, and the error stops the web server.
    expectLoggedError('unhandled error');
    const { memberService } = await import('../../src/services/memberService');
    const spy = vi.spyOn(memberService, 'getProfileEditPage').mockImplementation(() => { throw new Error('boom'); });
    const res = await post(filePart('not a picture', fields));
    spy.mockRestore();
    expect(res.status).toBe(500);
    expect(at('error')).toHaveLength(1);
  });

  it.each([
    ['a body cut off part way', `--${boundary}\r\nContent-Disposition: form-data; name="avatar"; filename="a.jpg"\r\n\r\nxx`, undefined, 'edit'],
    ['a content type with no boundary', 'xx', 'multipart/form-data', 'edit'],
    // Edit Profile also takes a plain form, so this one goes to a form that only uploads.
    ['a content type the parser does not read', 'xx', 'application/octet-stream', 'media/upload'],
  ])('answers %s as the client mistake it is, raising no alarm', async (_what, body, type, page) => {
    // Defect caught: anybody on the internet paging the operator with a
    // broken upload, and being told the site is down.
    const res = await post(body, type, page);
    expect(res.status).toBe(400);
    expect(at('error')).toEqual([]);
  });
});

describe('an unexpected failure', () => {
  it('writes one line naming its class, code, stack and where it was caught', async () => {
    // Defect caught: a message with nothing to find its source by, or one
    // failure counted twice by the alarm.
    expectLoggedError('unhandled error');
    const restore = failClubsPage(Object.assign(new TypeError('no such column for player.one@example.com'), { code: 'SQLITE_ERROR' }));
    const res = await request(createApp()).get('/clubs');
    restore();
    expect(res.status).toBe(500);
    expect(at('error')).toHaveLength(1);
    const [line] = at('error');
    expect(line).toMatchObject({ errorClass: 'TypeError', errorCode: 'SQLITE_ERROR', where: 'clubs controller' });
    expect(line.stack).toMatch(/\n\s+at .*logContext/);
    expect(JSON.stringify(line)).not.toContain('player.one');
  });

  it('from a busy database is one warning naming the read and its code, and no alarm', async () => {
    // Defect caught: visitors told the site is unavailable while the log says
    // nothing at all, or a moment's contention paging the operator.
    const { runSqliteRead } = await import('../../src/services/sqliteRetry');
    const spy = vi.spyOn(clubService, 'getPublicClubsIndexPage').mockImplementation(() =>
      runSqliteRead('listClubs', () => { throw Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY' }); }));
    const res = await request(createApp()).get('/clubs');
    spy.mockRestore();
    expect(res.status).toBe(503);
    expect(at('error')).toEqual([]);
    expect(at('warn')).toHaveLength(1);
    expect(at('warn')[0]).toMatchObject({ operation: 'listClubs', errorCode: 'SQLITE_BUSY' });
    expect(at('warn')[0].requestId).toMatch(REQUEST_ID);
  });
});

describe('a scheduled job', () => {
  it('puts its run id on every line it writes, and on none written after it', async () => {
    // Defect caught: a failed run whose own lines cannot be told from another
    // job's, or a run id left on the lines of whatever follows.
    expectLoggedError('probe_job: failed');
    const { logger } = await import('../../src/config/logger');
    await expect(ops.recordJobRun('probe_job', async () => {
      await Promise.resolve();
      logger.warn('probe inside the job');
      throw new RangeError('boom');
    })).rejects.toThrow('boom');
    logger.warn('probe after the job');
    const db = new BetterSqlite3(dbPath, { readonly: true });
    const run = db.prepare("SELECT id FROM system_job_runs WHERE job_name = 'probe_job'").get() as { id: string };
    db.close();
    expect(at('warn')[0].jobRunId).toBe(run.id);
    expect(at('error')[0]).toMatchObject({ jobRunId: run.id, errorClass: 'RangeError' });
    expect(at('warn')[1]).not.toHaveProperty('jobRunId');
  });
});
