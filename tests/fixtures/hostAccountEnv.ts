/**
 * The environment for a smoke suite's child that reaches a deployed host over
 * ssh. The smoke runner puts the suites on the runtime AWS profile, but which
 * host account the ssh alias connects as follows the caller's own profile: a
 * dev-and-tester's alias reaches their named account only under the job role's
 * profile. So the child runs with the caller's profile, which the runner hands
 * on as SMOKE_HOST_AWS_PROFILE, or with no profile at all when the caller's
 * identity came from keys rather than a profile.
 */
export function hostAccountEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { ...env };
  const callerProfile = env.SMOKE_HOST_AWS_PROFILE ?? '';
  if (callerProfile) {
    out.AWS_PROFILE = callerProfile;
  } else {
    delete out.AWS_PROFILE;
  }
  return out;
}
