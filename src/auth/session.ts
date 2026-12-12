import * as vscode from 'vscode';
import { isNeonError } from '@neon/sdk';
import { getProfile, type Profile } from '../api';
import { NeonError, SessionExpiredError, SignInCancelledError } from '../errors';
import { authorize, refresh, revoke, type Tokens } from './oauth';

export const SESSION_KEY = 'neon.session.v2';
const REFRESH_MARGIN_MS = 60_000;
const ROTATED_ELSEWHERE_WAIT_MS = 2_000;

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

const fresh = (session: StoredSession) => session.tokens.expiresAt - Date.now() > REFRESH_MARGIN_MS;

const sameProfile = (a?: StoredSession, b?: StoredSession) =>
  JSON.stringify(a?.profile) === JSON.stringify(b?.profile);

export class SessionManager implements vscode.Disposable {
  private session?: StoredSession;
  private stored?: string;
  private storage = Promise.resolve();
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
    this.stored = raw;
    try {
      this.session = parse(raw);
    } catch {
      this.stored = undefined;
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
    if (!forceRefresh && fresh(session)) return session.tokens.accessToken;
    this.refreshing ??= this.refresh(session).finally(() => (this.refreshing = undefined));
    return this.refreshing;
  }

  private async refresh(stale: StoredSession): Promise<string> {
    let session = await this.reload();
    if (!session) throw new SessionExpiredError();
    const generation = this.generation;
    try {
      if (session.tokens.accessToken !== stale.tokens.accessToken && fresh(session)) {
        return session.tokens.accessToken;
      }
      try {
        return await this.rotate(session, generation);
      } catch (error) {
        if (!(error instanceof SessionExpiredError)) throw error;
        const latest = await this.rotatedElsewhere(session);
        if (!latest || generation !== this.generation) throw error;
        session = latest;
        return fresh(latest) ? latest.tokens.accessToken : await this.rotate(latest, generation);
      }
    } catch (error) {
      if (!(error instanceof SessionExpiredError) || generation !== this.generation) throw error;
      const replacement = await this.expire(session);
      if (!replacement || !fresh(replacement)) throw error;
      return replacement.tokens.accessToken;
    }
  }

  private async rotate(session: StoredSession, generation: number): Promise<string> {
    if (!session.tokens.refreshToken) throw new SessionExpiredError();
    const tokens = await refresh(session.tokens.refreshToken);
    tokens.refreshToken ??= session.tokens.refreshToken;
    if (generation === this.generation) await this.save({ ...session, tokens });
    return tokens.accessToken;
  }

  private async rotatedElsewhere(used: StoredSession): Promise<StoredSession | undefined> {
    const token = used.tokens.refreshToken;
    if (!token) return undefined;
    let latest = await this.reload();
    if (latest?.tokens.refreshToken === token) {
      await this.storageChange(ROTATED_ELSEWHERE_WAIT_MS);
      latest = await this.reload();
    }
    return latest?.tokens.refreshToken && latest.tokens.refreshToken !== token ? latest : undefined;
  }

  private storageChange(timeoutMs: number): Promise<void> {
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        listener.dispose();
        resolve();
      };
      const timer = setTimeout(done, timeoutMs);
      const listener = this.secrets.onDidChange(({ key }) => {
        if (key === SESSION_KEY) done();
      });
    });
  }

  private reload(): Promise<StoredSession | undefined> {
    return this.exclusive(async () => {
      const raw = await this.secrets.get(SESSION_KEY);
      return raw ? this.adopt(raw) : this.session;
    });
  }

  sync(): Promise<void> {
    return this.exclusive(async () => {
      const raw = await this.secrets.get(SESSION_KEY);
      if (raw) {
        this.adopt(raw);
        return;
      }
      if (!this.session) return;
      this.generation++;
      this.session = undefined;
      this.stored = undefined;
      this.changed.fire({ expired: false });
    });
  }

  private expire(failed: StoredSession): Promise<StoredSession | undefined> {
    return this.exclusive(async () => {
      const raw = await this.secrets.get(SESSION_KEY);
      if (raw && raw !== JSON.stringify(failed)) return this.adopt(raw);
      this.generation++;
      this.session = undefined;
      this.stored = undefined;
      await this.secrets.delete(SESSION_KEY);
      this.changed.fire({ expired: true });
      return undefined;
    });
  }

  private adopt(raw: string): StoredSession | undefined {
    if (raw === this.stored) return this.session;
    let session: StoredSession;
    try {
      session = parse(raw);
    } catch {
      return this.session;
    }
    const previous = this.session;
    this.stored = raw;
    this.session = session;
    if (previous?.profile.id !== session.profile.id) this.generation++;
    if (!sameProfile(previous, session)) this.changed.fire({ expired: false });
    return session;
  }

  private exclusive<T>(run: () => Promise<T>): Promise<T> {
    const result = this.storage.then(run);
    this.storage = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  async signOut(): Promise<void> {
    const refreshToken = this.session?.tokens.refreshToken;
    this.signingIn?.abort.abort();
    await this.clear();
    if (refreshToken) {
      await revoke(refreshToken).catch(() => {
        throw new NeonError(
          'Signed out, but Neon could not revoke the session. Remove it in Neon Console if needed.',
        );
      });
    }
  }

  private save(session: StoredSession): Promise<void> {
    return this.exclusive(async () => {
      const raw = JSON.stringify(session);
      const previous = this.session;
      this.stored = raw;
      await this.secrets.store(SESSION_KEY, raw);
      this.session = session;
      if (!sameProfile(previous, session)) this.changed.fire({ expired: false });
    });
  }

  private clear(): Promise<void> {
    this.generation++;
    this.session = undefined;
    return this.exclusive(async () => {
      this.stored = undefined;
      await this.secrets.delete(SESSION_KEY);
      this.changed.fire({ expired: false });
    });
  }

  dispose(): void {
    this.signingIn?.abort.abort();
    this.changed.dispose();
  }
}
