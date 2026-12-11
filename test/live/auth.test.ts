import * as assert from 'node:assert/strict';
import { createNeonClient, isNeonError } from '@neon/sdk';
import {
  admin,
  children,
  find,
  liveSuite,
  liveTest,
  prefix,
  run,
  setup,
  signIn,
  signOut,
  statusTexts,
  ui,
  useBranch,
  waitFor,
} from './harness';

const visit = async (redirect: URL, params: Record<string, string>, path = '/callback') => {
  const url = new URL(path, redirect);
  for (const [name, value] of Object.entries(params)) url.searchParams.append(name, value);
  return (await fetch(url)).status;
};

function answerBrowser(respond: (redirect: URL, state: string) => Promise<void>) {
  let done!: Promise<void>;
  const opened = new Promise<void>((resolve) => {
    ui.browser = (href) => {
      const auth = new URL(href);
      done = respond(
        new URL(auth.searchParams.get('redirect_uri')!),
        auth.searchParams.get('state')!,
      );
      resolve();
      return true;
    };
  });
  return opened.then(() => done);
}

async function browserSignIn(respond: (redirect: URL, state: string) => Promise<void>) {
  const answered = answerBrowser(respond);
  await run('neon.signIn');
  await answered;
}

liveSuite('Signing in to Neon', () => {
  suiteSetup(signOut);
  suiteTeardown(async () => {
    await signIn();
    await useBranch();
    ui.reset();
  });

  liveTest('shows an empty tree and no branch while signed out', async () => {
    assert.deepEqual(await children(), []);
    assert.ok(!statusTexts().some((text) => text.includes('$(git-branch)')));
  });

  liveTest('rejects an API key Neon doesn’t accept', async () => {
    ui.input('napi_not_a_real_key', { '  ': 'Paste an API key.' });
    await run('neon.signInWithApiKey');
    ui.error(/didn’t accept that API key/);
    assert.deepEqual(await children(), []);
  });

  liveTest('does nothing when the API key prompt is dismissed', async () => {
    ui.input(undefined);
    await run('neon.signInWithApiKey');
  });

  liveTest('ignores stray callbacks and treats a denied browser sign-in as cancelled', async () => {
    await browserSignIn(async (redirect, state) => {
      assert.equal(await visit(redirect, { state }, '/elsewhere'), 404);
      assert.equal(await visit(redirect, { state: 'forged', code: 'x' }), 400);
      assert.equal(await visit(redirect, { state, state2: state }), 400);
      assert.equal(await visit(redirect, { state }), 400);
      assert.equal(await visit(redirect, { state, error: 'access_denied' }), 400);
    });
    assert.deepEqual(await children(), []);
  });

  liveTest('reports a sign-in that Neon rejects', async () => {
    await browserSignIn(async (redirect, state) => {
      await visit(redirect, { state, error: 'server_error' });
    });
    ui.error(/Neon rejected the sign-in request \(server_error\)/);
  });

  liveTest('reports a sign-in whose code Neon won’t exchange', async () => {
    await browserSignIn(async (redirect, state) => {
      assert.equal(await visit(redirect, { state, code: 'not-a-real-code' }), 200);
    });
    ui.error(/./);
    assert.deepEqual(await children(), []);
  });

  liveTest('stops when the browser can’t be opened', async () => {
    ui.browser = () => false;
    await run('neon.signIn');
    ui.error(/Could not open your browser/);
  });

  liveTest('cancels a browser sign-in from its notification', async () => {
    ui.browser = () => {
      setTimeout(() => ui.cancel(), 200);
      return true;
    };
    await run('neon.signIn');
    assert.deepEqual(await children(), []);
  });

  liveTest('signs in with an API key and shows the workspace branch', async () => {
    const { project, database } = await setup();
    await signIn();
    await useBranch();
    assert.ok(statusTexts().includes(`$(git-branch) ${project.name} / ${prefix}`));
    await find(database);
  });

  liveTest('signs out and offers to sign in again when Neon revokes the session', async () => {
    const temporary = await admin.apiKeys.create({ keyName: `${prefix}-session` });
    try {
      ui.input(temporary.key);
      await run('neon.signInWithApiKey');
      await useBranch();
      await admin.apiKeys.revoke({ keyId: temporary.id });
      const client = createNeonClient({ apiKey: temporary.key, throwOnError: true });
      await waitFor(
        () =>
          client.user.me().then(
            () => false,
            (error) => isNeonError(error) && error.kind === 'auth',
          ),
        'Neon to reject the revoked key',
      );
      ui.answer('Sign In');
      const denied = answerBrowser(async (redirect, state) => {
        await visit(redirect, { state, error: 'access_denied' });
      });
      await run('neon.switchBranch');
      await denied;
      ui.said(/Your Neon session has expired/);
      await waitFor(async () => (await children()).length === 0, 'the tree to empty');
    } finally {
      await admin.apiKeys.revoke({ keyId: temporary.id }).catch(() => undefined);
    }
  });
});
