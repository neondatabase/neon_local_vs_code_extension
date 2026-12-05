import * as oidc from 'openid-client';
import { NeonError, SessionExpiredError } from '../errors';
import { startLoopback } from './loopback';

// neonctl is Neon's public OAuth client; it allows loopback redirects on any port.
const CLIENT_ID = 'neonctl';
const SCOPES = [
  'openid',
  'offline',
  'offline_access',
  'urn:neoncloud:orgs:read',
  'urn:neoncloud:projects:create',
  'urn:neoncloud:projects:read',
  'urn:neoncloud:projects:update',
  'urn:neoncloud:projects:delete',
];

export interface Tokens {
  accessToken: string;
  refreshToken?: string;
  expiresAt: number;
}

function toTokens(response: oidc.TokenEndpointResponse): Tokens {
  if (!response.access_token || !response.expires_in || response.expires_in <= 0) {
    throw new NeonError('Neon returned an invalid session. Please sign in again.');
  }
  return {
    accessToken: response.access_token,
    refreshToken: response.refresh_token,
    expiresAt: Date.now() + response.expires_in * 1000,
  };
}

async function configuration(signal?: AbortSignal): Promise<oidc.Configuration> {
  const config = await oidc.discovery(
    new URL('https://oauth2.neon.tech'),
    CLIENT_ID,
    { token_endpoint_auth_method: 'none' },
    oidc.None(),
    {
      timeout: 15,
      [oidc.customFetch]: (input, init) =>
        fetch(input, {
          ...init,
          signal: signal && init?.signal ? AbortSignal.any([signal, init.signal]) : signal,
        }),
    },
  );
  config.timeout = 15;
  return config;
}

export async function authorize(
  openBrowser: (url: string) => PromiseLike<boolean>,
  signal: AbortSignal,
): Promise<Tokens> {
  const config = await configuration(signal);
  const verifier = oidc.randomPKCECodeVerifier();
  const state = oidc.randomState();
  const callback = await startLoopback(state, signal);
  try {
    const url = oidc.buildAuthorizationUrl(config, {
      redirect_uri: callback.redirectUri,
      scope: SCOPES.join(' '),
      state,
      code_challenge: await oidc.calculatePKCECodeChallenge(verifier),
      code_challenge_method: 'S256',
    });
    signal.throwIfAborted();
    if (!(await openBrowser(url.href))) {
      throw new NeonError('Could not open your browser. Check your default browser and try again.');
    }
    const response = await oidc.authorizationCodeGrant(config, await callback.response, {
      pkceCodeVerifier: verifier,
      expectedState: state,
    });
    signal.throwIfAborted();
    return toTokens(response);
  } finally {
    callback.close();
  }
}

export async function refresh(refreshToken: string): Promise<Tokens> {
  try {
    return toTokens(await oidc.refreshTokenGrant(await configuration(), refreshToken));
  } catch (error) {
    if (error instanceof oidc.ResponseBodyError && error.error === 'invalid_grant') {
      throw new SessionExpiredError();
    }
    throw error;
  }
}

export async function revoke(refreshToken: string): Promise<void> {
  await oidc.tokenRevocation(await configuration(), refreshToken, {
    token_type_hint: 'refresh_token',
  });
}
