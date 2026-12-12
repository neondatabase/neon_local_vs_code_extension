import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { NeonError, SignInCancelledError } from '../errors';

export interface Loopback {
  redirectUri: string;
  response: Promise<URL>;
  close(): void;
}

export async function startLoopback(
  state: string,
  signal: AbortSignal,
  timeoutMs = 5 * 60_000,
): Promise<Loopback> {
  signal.throwIfAborted();
  const { promise: response, resolve, reject } = Promise.withResolvers<URL>();
  response.catch(() => undefined);
  let settled = false;
  const finish = (result: URL | Error) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    signal.removeEventListener('abort', cancel);
    server.close();
    if (result instanceof URL) resolve(result);
    else reject(result);
  };
  const cancel = () => finish(new SignInCancelledError());

  const server = createServer((request, reply) => {
    reply.setHeader('Cache-Control', 'no-store');
    reply.setHeader('Content-Type', 'text/plain; charset=utf-8');
    reply.setHeader('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'");
    reply.setHeader('X-Content-Type-Options', 'nosniff');
    const target = request.url ?? '/';
    if (!URL.canParse(target, redirectUri)) {
      reply.writeHead(400).end('Bad request.');
      return;
    }
    const url = new URL(target, redirectUri);
    if (request.method !== 'GET' || url.pathname !== '/callback') {
      reply.writeHead(404).end('Not found.');
      return;
    }
    const states = url.searchParams.getAll('state');
    if (settled || states.length !== 1 || states[0] !== state) {
      reply.writeHead(400).end('Invalid sign-in request. Return to VS Code and try again.');
      return;
    }
    const error = url.searchParams.get('error');
    if (error) {
      reply.writeHead(400).end('Sign-in was not completed. You can return to VS Code.');
      finish(
        error === 'access_denied'
          ? new SignInCancelledError()
          : new NeonError(`Neon rejected the sign-in request (${error}).`),
      );
      return;
    }
    if (!url.searchParams.get('code')) {
      reply.writeHead(400).end('Missing authorization code.');
      return;
    }
    reply.end('Signed in. You can close this tab and return to VS Code.');
    finish(url);
  });
  server.requestTimeout = server.headersTimeout = 10_000;
  await new Promise<void>((listening, failed) => {
    server.once('error', failed);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', failed);
      listening();
    });
  });
  const redirectUri = `http://127.0.0.1:${(server.address() as AddressInfo).port}/callback`;
  server.on('error', () => finish(new NeonError('Could not receive the Neon sign-in callback.')));
  const timer = setTimeout(
    () => finish(new NeonError('Neon sign-in timed out. Please try again.')),
    timeoutMs,
  );
  signal.addEventListener('abort', cancel, { once: true });

  return {
    redirectUri,
    response,
    close: () => {
      cancel();
      server.closeAllConnections();
    },
  };
}
