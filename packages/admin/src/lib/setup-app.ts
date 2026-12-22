// "Propanes Setup" is a built-in sidebar application holding the onboarding and
// setup-assistant sessions. Like Unlinked it has no applications row (so it
// can't be deleted, claim widget feedback, or count as the user's first app):
// the server flags those sessions `isSetup` and the admin files them here.
export const UNLINKED_APP_ID = '__unlinked__';
export const SETUP_APP_ID = '__setup__';
export const SETUP_APP_NAME = 'Propanes Setup';

/** The app id to send to the API: the built-in buckets are not real apps. */
export function realAppId(appId: string | null | undefined): string | undefined {
  return appId && appId !== UNLINKED_APP_ID && appId !== SETUP_APP_ID ? appId : undefined;
}

/** Label for an app id with no applications row. */
export function builtinAppName(appId: string): string | undefined {
  if (appId === SETUP_APP_ID) return SETUP_APP_NAME;
  if (appId === UNLINKED_APP_ID) return 'Unlinked';
  return undefined;
}

/** Files setup sessions under Propanes Setup, whatever app their agent belongs to. */
export function fileSetupSessions<T extends { isSetup?: boolean; appId?: string | null }>(sessions: T[]): T[] {
  return sessions.map((s) => (s.isSetup ? { ...s, appId: SETUP_APP_ID } : s));
}
