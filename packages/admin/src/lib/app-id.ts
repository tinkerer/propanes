import { realAppId } from './setup-app.js';

export const COS_WORKSPACE_ID = '__cos__';

export function browsableAppId(appId: string | null): string | null {
  return appId !== COS_WORKSPACE_ID ? realAppId(appId) ?? null : null;
}
