import * as assert from 'node:assert/strict';
import pg from 'pg';
import * as vscode from 'vscode';
import {
  admin,
  adminBranch,
  closeEditors,
  find,
  liveSuite,
  liveTest,
  prefix,
  run,
  setup,
  sql,
  ui,
  useBranch,
  waitFor,
  type Node,
} from './harness';

const branchNode = async () => (await find('Roles')).parent as Node;
const exists = async (query: string, name: string) => (await sql(query, [name])).length > 0;
const hasDatabase = (name: string) => exists('SELECT FROM pg_database WHERE datname = $1', name);
const hasRole = (name: string) => exists('SELECT FROM pg_roles WHERE rolname = $1', name);
const appears = (check: () => Promise<boolean>, what: string) =>
  waitFor(check, `${what} to appear`);

const ADMIN_PASSWORD = 'correct-horse-battery-1';

liveSuite('Databases and roles', () => {
  suiteTeardown(async () => {
    const { project, branch } = await setup();
    const ids = { projectId: project.id, branchId: branch.id };
    for (const name of ['e2e_owned', 'e2e_extra']) {
      await admin.postgres.databases.delete({ ...ids, databaseName: name }).catch(() => undefined);
    }
    for (const name of ['e2e_reader', 'e2e_admin', 'e2e_boss']) {
      await admin.postgres.roles.delete({ ...ids, roleName: name }).catch(() => undefined);
    }
    await sql('DROP ROLE IF EXISTS e2e_sql').catch(() => undefined);
    await closeEditors();
  });

  liveTest('creates a database after checking its name', async () => {
    const { database } = await setup();
    ui.input(undefined);
    await run('neon.createDatabase');

    ui.input('e2e_extra', {
      '': 'Enter a name.',
      postgres: '“postgres” is reserved by Neon. Choose another name.',
      [database]: `“${database}” is reserved by Neon. Choose another name.`,
    });
    ui.pick(undefined);
    await run('neon.createDatabase');
    assert.ok(!(await hasDatabase('e2e_extra')));

    ui.input('e2e_extra');
    ui.pick((await setup()).role);
    await run('neon.createDatabase', await branchNode());
    await appears(() => hasDatabase('e2e_extra'), 'e2e_extra');
    assert.ok(ui.status.includes('$(check) Created database e2e_extra'));
  });

  liveTest('creates an admin role and offers its password', async () => {
    const { role } = await setup();
    ui.input(undefined);
    await run('neon.createRole');
    ui.input('e2e_admin');
    ui.pick(undefined);
    await run('neon.createRole');

    ui.input('e2e_admin', {
      pg_monitor2: '“pg_monitor2” is reserved by Neon. Choose another name.',
      public: '“public” is reserved by Neon. Choose another name.',
      [role]: `“${role}” is reserved by Neon. Choose another name.`,
    });
    ui.pick('Admin');
    ui.answer('Copy Password');
    await run('neon.createRole', await find('Roles'));
    await appears(() => hasRole('e2e_admin'), 'e2e_admin');
    assert.ok(ui.clipboard.at(-1));
    assert.ok(ui.status.includes('$(check) Copied the password for e2e_admin'));
  });

  liveTest('creates a read-only role scoped to one database and schema', async () => {
    const { database } = await setup();
    ui.input('e2e_reader');
    ui.pick('Read only', undefined);
    await run('neon.createRole');
    ui.input('e2e_reader');
    ui.pick('Read only', database);
    ui.pickMany([]);
    await run('neon.createRole');
    assert.ok(!(await hasRole('e2e_reader')));

    ui.input('e2e_reader');
    ui.pick('Read only', database);
    ui.pickMany(['public']);
    ui.answer(undefined);
    await run('neon.createRole', await branchNode());
    const [grant] = await sql(
      `SELECT has_schema_privilege('e2e_reader', 'public', 'USAGE') AS usage`,
    );
    assert.equal(grant?.usage, true);
  });

  liveTest('lets you pick among several databases', async () => {
    const { database } = await setup();
    ui.input('e2e_owned');
    ui.pick('e2e_admin');
    await run('neon.createDatabase');

    ui.pick(undefined);
    await run('neon.copyConnectionString');
    assert.deepEqual(ui.clipboard, []);
    ui.pick(database);
    await run('neon.copyConnectionString');
    assert.match(ui.clipboard.at(-1)!, new RegExp(`/${database}\\?`));

    ui.pick(database);
    await run('neon.newQuery');
    assert.equal(vscode.window.activeTextEditor?.document.languageId, 'sql');
    await closeEditors();
  });

  liveTest('copies, resets and changes role passwords', async () => {
    const { host, database } = await setup();
    const adminRole = await find('Roles', 'e2e_admin');
    await run('neon.copyRolePassword', adminRole);
    assert.ok(ui.clipboard.at(-1));

    ui.answer(undefined);
    await run('neon.resetRolePassword', adminRole);
    ui.answer('Reset Password', undefined);
    await run('neon.resetRolePassword', adminRole);
    assert.ok(ui.said(/Reset the password for e2e_admin/));

    ui.input(undefined);
    await run('neon.changeRolePassword', adminRole);
    const password = ADMIN_PASSWORD;
    ui.input(password, { short: 'Use at least 12 characters.' });
    ui.input(undefined);
    await run('neon.changeRolePassword', adminRole);
    ui.input(password);
    ui.input(password, { 'something-else-1': 'The passwords don’t match.' });
    await run('neon.changeRolePassword', adminRole);
    assert.ok(ui.status.includes('$(check) Changed the password for e2e_admin'));

    const client = new pg.Client({
      connectionString: `postgresql://e2e_admin:${password}@${host}/${database}?sslmode=require`,
    });
    await client.connect();
    await client.end();
  });

  liveTest('edits a role in a form', async () => {
    await run('neon.editRole', await find('Roles', 'e2e_admin'));
    const { webview } = ui.panel('neon.form');
    await webview.send({ type: 'ready' });
    const form = webview.last('form');
    assert.equal(form.title, 'Edit Role e2e_admin');
    assert.equal(form.values.login, true);
    const values = { ...form.values };

    await webview.send({ type: 'change', values });
    assert.equal(webview.last('preview').error, 'No changes yet.');
    await webview.send({ type: 'change', values: { ...values, connectionLimit: 'lots' } });
    assert.equal(webview.last('preview').error, 'Connection limit must be a whole number.');
    await webview.send({ type: 'change', values: { ...values, name: ' ' } });
    assert.equal(webview.last('preview').error, 'Enter a role name.');

    const changed = {
      ...values,
      name: 'e2e_boss',
      createdb: !values.createdb,
      createrole: !values.createrole,
      login: false,
      connectionLimit: '5',
      memberOf: ['e2e_reader'],
    };
    await webview.send({ type: 'change', values: changed });
    const preview = webview.last('preview').sql ?? '';
    assert.match(preview, /NOLOGIN/);
    assert.match(preview, /CONNECTION LIMIT 5/);
    assert.match(preview, /GRANT "e2e_reader" TO "e2e_admin"/);
    assert.match(preview, /REVOKE "neon_superuser" FROM "e2e_admin"/);
    assert.match(preview, /RENAME TO "e2e_boss"/);

    await webview.send({ type: 'submit', values: { ...changed, name: '' } });
    assert.deepEqual(webview.last('formState'), {
      type: 'formState',
      status: 'failed',
      error: { message: 'Name is required.' },
    });
    await webview.send({ type: 'submit', values: { ...values, connectionLimit: '5' } });
    const failed = webview.last('formState');
    assert.equal(failed.status, 'failed');
    assert.match(failed.status === 'failed' ? (failed.error.detail ?? '') : '', /ADMIN option/);
    await closeEditors();

    const { project, branch, host, database } = await setup();
    const [first] = await admin.postgres.databases.list({
      projectId: project.id,
      branchId: branch.id,
    });
    const asAdmin = first?.owner_name !== 'e2e_admin';
    const creator = new pg.Client({
      connectionString: `postgresql://e2e_admin:${ADMIN_PASSWORD}@${host}/${database}?sslmode=require`,
    });
    const asCreator = (text: string) => (asAdmin ? creator.query(text) : sql(text));
    creator.on('error', () => undefined);
    if (asAdmin) await creator.connect();
    try {
      await asCreator('CREATE ROLE e2e_sql LOGIN');
      const owned = await find('Roles', 'e2e_admin');
      await run('neon.editRole', { ...owned, role: { ...owned.role, name: 'e2e_sql' } });
      const editor = ui.panel('neon.form').webview;
      await editor.send({ type: 'ready' });
      await editor.send({
        type: 'submit',
        values: { ...editor.last('form').values, connectionLimit: '5' },
      });
      assert.deepEqual(editor.messages.at(-1), { type: 'formState', status: 'submitting' });
      assert.ok(ui.panels.at(-1)!.disposed);
      assert.ok(ui.status.includes('$(check) Updated role e2e_sql'));
      const [role] = await sql(`SELECT rolconnlimit FROM pg_roles WHERE rolname = 'e2e_sql'`);
      assert.equal(role?.rolconnlimit, 5);
      await asCreator('DROP ROLE e2e_sql');
    } finally {
      if (asAdmin) await creator.end();
    }
  });

  liveTest('reports roles and branches that no longer exist', async () => {
    const { branch, project } = await setup();
    const owner = await find('Roles', (await setup()).role);
    await run('neon.editRole', { ...owner, role: { ...owner.role, name: 'e2e_nobody' } });
    ui.error(/Role e2e_nobody no longer exists/);

    const empty = await adminBranch(`${prefix}-empty`, branch.id);
    const ids = { projectId: project.id, branchId: empty.id };
    for (const db of await admin.postgres.databases.list(ids)) {
      await admin.postgres.databases.delete(
        { ...ids, databaseName: db.name },
        { waitForReadiness: true },
      );
    }
    await useBranch(empty.name);
    await run('neon.copyConnectionString');
    ui.error(/has no databases/);
    await run('neon.newQuery');
    ui.error(/has no databases/);
    await run('neon.editRole', await find('Roles', (await setup()).role));
    ui.error(/has no databases\. Create one first/);
    await useBranch();
  });

  liveTest('deletes roles and databases after confirming', async () => {
    ui.answer(undefined);
    await run('neon.deleteDatabase', await find('e2e_owned'));
    ui.answer('Delete Database');
    await run('neon.deleteDatabase', await find('e2e_owned'));
    assert.ok(!(await hasDatabase('e2e_owned')));

    const reader = await find('Roles', 'e2e_reader');
    ui.answer(undefined);
    await run('neon.deleteRole', reader);
    ui.answer('Delete Role');
    await run('neon.deleteRole', reader);
    assert.ok(!(await hasRole('e2e_reader')));
  });
});
