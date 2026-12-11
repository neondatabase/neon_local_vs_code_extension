import { createNeonClient, type NeonClient } from '@neon/sdk';
import { NeonError } from './errors';

export type Neon = NeonClient<true>;

export interface Profile {
  id: string;
  email: string;
}

const options = { throwOnError: true, waitForReadiness: true, requestTimeoutMs: 30_000 } as const;

export async function getProfile(accessToken: string): Promise<Profile> {
  const user = await createNeonClient({ ...options, apiKey: accessToken }).user.me();
  if (!user?.id) throw new NeonError('Neon returned an invalid profile.');
  return { id: user.id, email: user.email || user.id };
}

export function createApi(accessToken: (forceRefresh?: boolean) => Promise<string>): Neon {
  const authorizedFetch: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    const retry = request.clone();
    const response = await fetch(request);
    if (response.status !== 401) return response;
    retry.headers.set('Authorization', `Bearer ${await accessToken(true)}`);
    return fetch(retry);
  };
  return createNeonClient({ ...options, apiKey: () => accessToken(), fetch: authorizedFetch });
}
