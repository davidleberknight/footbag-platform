/**
 * The environment a smoke suite gives a child that reaches a deployed host over
 * ssh: the caller's own AWS profile, which decides the host account the ssh
 * alias connects as, in place of the runtime profile the suites share.
 */
import { describe, it, expect } from 'vitest';
import { hostAccountEnv } from '../fixtures/hostAccountEnv';

describe('hostAccountEnv', () => {
  // Defect caught: the persona check runs on the runtime profile, so a
  // dev-tester's ssh alias connects as the shared account and the check asks
  // for the shared account's sudo password, which a dev-tester never holds.
  it('replaces the runtime profile with the caller\'s own', () => {
    const env = hostAccountEnv({
      AWS_PROFILE: 'footbag-staging-runtime',
      SMOKE_HOST_AWS_PROFILE: 'FootbagDevTester',
      PATH: '/usr/bin',
    });
    expect(env.AWS_PROFILE).toBe('FootbagDevTester');
    // Everything else the suite was given reaches the child unchanged.
    expect(env.PATH).toBe('/usr/bin');
  });

  // Defect caught: a caller whose identity came from keys rather than a
  // profile has the host check run on the runtime profile, which selects the
  // shared account whatever the caller's own identity is.
  it('runs with no profile at all when the caller had none', () => {
    for (const handedOn of [undefined, '']) {
      const env = hostAccountEnv({ AWS_PROFILE: 'footbag-staging-runtime', SMOKE_HOST_AWS_PROFILE: handedOn });
      expect('AWS_PROFILE' in env, `hand-off value ${String(handedOn)}`).toBe(false);
    }
  });

  // Defect caught: the helper changes the suite's own environment, moving every
  // later AWS call in the suite off the runtime profile.
  it('leaves the environment it was given unchanged', () => {
    const given = { AWS_PROFILE: 'footbag-staging-runtime', SMOKE_HOST_AWS_PROFILE: 'FootbagDevTester' };
    hostAccountEnv(given);
    expect(given.AWS_PROFILE).toBe('footbag-staging-runtime');
  });
});
