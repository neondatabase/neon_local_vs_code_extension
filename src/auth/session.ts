import * as vscode from 'vscode';
import { isNeonError } from '@neon/sdk';
import { getProfile, type Profile } from '../api';
import { NeonError, SessionExpiredError, SignInCancelledError } from '../errors';
import { authorize, refresh, revoke, type Tokens } from './oauth';

export const SESSION_KEY = 'neon.session.v2';
const REFRESH_MARGIN_MS = 60_000;

interface StoredSession {
  tokens: Tokens;
  profile: Profile;
}

function parse(raw: string): StoredSession {
  const session = JSON.parse(raw) as Partial<StoredSession>;
  if (
    typeof session.tokens?.accessToken !== 'string' ||
    !Number.isFinite(session.tokens.expiresAt) ||
    typeof session.profile?.id !== 'string'
  ) {
    throw new Error('Invalid stored session');
  }
  return session as StoredSession;
}

export class SessionManager implements vscode.Disposable {
  private session?: StoredSession;
  private generation = 0;
  private refreshing?: Promise<string>;
  private signingIn?: { promise: Promise<void>; abort: AbortController };
  private readonly changed = new vscode.EventEmitter<{ expired: boolean }>();
  readonly onDidChange = this.changed.event;

  constructor(private readonly secrets: vscode.SecretStorage) {}

  get profile(): Profile | undefined {
    return this.session?.profile;
  }

  async restore(): Promise<void> {
    const raw = await this.secrets.get(SESSION_KEY);
    if (!raw) return;
    try {
      this.session = parse(raw);
    } catch {
      await this.secrets.delete(SESSION_KEY);
      throw new NeonError('Your saved Neon session could not be read. Please sign in again.');
    }
    this.changed.fire({ expired: false });
  }

  signIn(cancellation?: vscode.CancellationToken): Promise<void> {
    if (!this.signingIn) {
      const abort = new AbortController();
      const generation = ++this.generation;
      const promise = (async () => {
        const tokens = await authorize(
          (url) => vscode.env.openExternal(vscode.Uri.parse(url, true)),
          abort.signal,
        );
        const profile = await getProfile(tokens.accessToken);
        if (abort.signal.aborted || generation !== this.generation) {
          throw new SignInCancelledError();
        }
        await this.save({ tokens, profile });
      })().finally(() => (this.signingIn = undefined));
      this.signingIn = { promise, abort };
    }
    const { promise, abort } = this.signingIn;
    cancellation?.onCancellationRequested(() => abort.abort());
    return promise;
  }

  async signInWithApiKey(apiKey: string): Promise<void> {
    this.signingIn?.abort.abort();
    const generation = ++this.generation;
    const profile = await getProfile(apiKey).catch((error: unknown) => {
      throw isNeonError(error) && error.kind === 'auth'
        ? new NeonError(
            'Neon didn’t accept that API key. Check that it was copied whole and hasn’t been revoked.',
          )
        : error;
    });
    if (generation !== this.generation) throw new SignInCancelledError();
    await this.save({
      tokens: { accessToken: apiKey, expiresAt: Number.MAX_SAFE_INTEGER },
      profile,
    });
  }

  async accessToken(forceRefresh = false): Promise<string> {
    const session = this.session;
    if (!session) throw new SessionExpiredError();
    if (!forceRefresh && session.tokens.expiresAt - Date.now() > REFRESH_MARGIN_MS) {
      return session.tokens.accessToken;
    }
    // Neon rotates refresh tokens, so concurrent callers must share one refresh.
    this.refreshing ??= this.refresh(session).finally(() => (this.refreshing = undefined));
    return this.refreshing;
  }

  private async refresh(session: StoredSession): Promise<string> {
    const generation = this.generation;
    try {
      if (!session.tokens.refreshToken) throw new SessionExpiredError();
      const tokens = await refresh(session.tokens.refreshToken);
      tokens.refreshToken ??= session.tokens.refreshToken;
      if (generation === this.generation) await this.save({ ...session, tokens });
      return tokens.accessToken;
    } catch (error) {
      if (error instanceof SessionExpiredError && generation === this.generation) {
        await this.clear(true);
      }
      throw error;
    }
  }

  async signOut(): Promise<void> {
    const refreshToken = this.session?.tokens.refreshToken;
    this.signingIn?.abort.abort();
    await this.clear(false);
    if (refreshToken) {
      await revoke(refreshToken).catch(() => {
        throw new NeonError(
          'Signed out, but Neon could not revoke the session. Remove it in Neon Console if needed.',
        );
      });
    }
  }

  private async save(session: StoredSession): Promise<void> {
    await this.secrets.store(SESSION_KEY, JSON.stringify(session));
    this.session = session;
    this.changed.fire({ expired: false });
  }

  private async clear(expired: boolean): Promise<void> {
    this.generation++;
    this.session = undefined;
    await this.secrets.delete(SESSION_KEY);
    this.changed.fire({ expired });
  }

  dispose(): void {
    this.signingIn?.abort.abort();
    this.changed.dispose();
  }
}
