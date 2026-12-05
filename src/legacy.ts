import type * as vscode from 'vscode';

// Version 2 left tokens in secret storage and, unencrypted, in globalState; remove them once.
export const LEGACY_SECRET_KEYS = [
  'neon.accessToken',
  'neon.refreshToken',
  'neon.persistentApiToken',
] as const;

const LEGACY_GLOBAL_KEYS = ['neon.tokenSet'];
const LEGACY_GLOBAL_PREFIX = 'neonLocal.';
export const LEGACY_CLEANUP_KEY = 'neon.legacyCleanup';

export async function removeLegacyData(
  context: Pick<vscode.ExtensionContext, 'secrets' | 'globalState'>,
): Promise<void> {
  if (context.globalState.get(LEGACY_CLEANUP_KEY)) return;
  const stale = context.globalState
    .keys()
    .filter((key) => LEGACY_GLOBAL_KEYS.includes(key) || key.startsWith(LEGACY_GLOBAL_PREFIX));
  await Promise.all([
    ...LEGACY_SECRET_KEYS.map((key) => context.secrets.delete(key)),
    ...stale.map((key) => context.globalState.update(key, undefined)),
  ]);
  await context.globalState.update(LEGACY_CLEANUP_KEY, 1);
}
