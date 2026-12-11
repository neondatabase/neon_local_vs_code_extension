import * as assert from 'node:assert/strict';
import * as vscode from 'vscode';
import {
  admin,
  adminBranch,
  children,
  config,
  find,
  item,
  label,
  liveSuite,
  liveTest,
  prefix,
  run,
  setup,
  sql,
  statusTexts,
  ui,
  useBranch,
  waitFor,
  workspaceFile,
  writeWorkspaceFile,
  type Node,
} from './harness';

const branchStatus = (name: string) => `$(git-branch) ${name}`;
const showsBranch = async (name: string) =>
  waitFor(() => statusTexts().includes(branchStatus(name)), `the status bar to show ${name}`);
const branchNode = async () => (await find('Roles')).parent as Node;

liveSuite('Workspace branch and tree', () => {
  suiteTeardown(async () => {
    await vscode.workspace.fs.delete(workspaceFile('.env')).then(undefined, () => undefined);
    await config('neon', 'detectFromEnv', undefined);
    await useBranch();
  });

  liveTest('shows databases, roles, schemas and every kind of object', async () => {
    const { database, role } = await setup();
    await sql(`
      DROP SCHEMA IF EXISTS tree_s CASCADE; DROP SCHEMA IF EXISTS tree_empty;
      CREATE SCHEMA tree_s; CREATE SCHEMA tree_empty;
      CREATE TABLE tree_s.items (id bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
        name text UNIQUE CHECK (name <> ''), parent_id bigint REFERENCES tree_s.items (id));
      CREATE INDEX items_name_lower ON tree_s.items (lower(name));
      CREATE FUNCTION tree_s.touch() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN RETURN NEW; END';
      CREATE TRIGGER items_touch BEFORE UPDATE ON tree_s.items FOR EACH ROW EXECUTE FUNCTION tree_s.touch();
      CREATE TRIGGER items_off BEFORE INSERT ON tree_s.items FOR EACH ROW EXECUTE FUNCTION tree_s.touch();
      ALTER TABLE tree_s.items DISABLE TRIGGER items_off;
      CREATE POLICY items_read ON tree_s.items FOR SELECT USING (true);
      CREATE VIEW tree_s.names AS SELECT name FROM tree_s.items;
      CREATE MATERIALIZED VIEW tree_s.counts AS SELECT count(*) AS n FROM tree_s.items;
      CREATE FUNCTION tree_s.answer() RETURNS integer LANGUAGE sql AS 'SELECT 42';
      CREATE PROCEDURE tree_s.noop() LANGUAGE sql AS 'SELECT 1';
      CREATE SEQUENCE tree_s.tickets;`);

    const [db, roles] = await children();
    assert.equal(await label(db!), database);
    assert.equal((await item(db!)).description, role);
    assert.equal((await item(roles!)).contextValue, 'group.roles');
    const owner = await find('Roles', role);
    assert.match((await item(owner)).contextValue ?? '', /^role/);

    const schemas = await Promise.all((await children(db)).map(label));
    assert.deepEqual(schemas.slice(0, 1), ['public']);
    assert.ok(schemas.includes('tree_s') && schemas.includes('tree_empty'));

    const groups = await children(await find(database, 'tree_s'));
    assert.deepEqual(await Promise.all(groups.map(label)), [
      'Tables',
      'Views',
      'Functions',
      'Sequences',
    ]);
    const [none] = await children(await find(database, 'tree_empty', 'Tables'));
    assert.equal(await label(none!), 'None');
    assert.equal((await item(none!)).command, undefined);

    const procedure = await item(await find(database, 'tree_s', 'Functions', 'noop()'));
    assert.match(String(procedure.tooltip), /Procedure/);
    const fn = await item(await find(database, 'tree_s', 'Functions', 'answer()'));
    assert.match(String(fn.tooltip), /Returns integer/);
    const mv = await find(database, 'tree_s', 'Views', 'counts');
    assert.equal((await item(mv)).contextValue, 'view.materialized');
    const viewColumn = await find(database, 'tree_s', 'Views', 'names', 'name');
    assert.equal((await item(viewColumn)).contextValue, 'column.view');
    await find(database, 'tree_s', 'Sequences', 'tickets');

    const table = await find(database, 'tree_s', 'Tables', 'items');
    const parts = await Promise.all((await children(table)).map(label));
    assert.deepEqual(parts, [
      'id',
      'name',
      'parent_id',
      'Indexes',
      'Constraints',
      'Triggers',
      'Policies',
    ]);
    assert.equal(
      (await item(await find(database, 'tree_s', 'Tables', 'items', 'id'))).contextValue,
      'column',
    );
    const constraints = await children(
      await find(database, 'tree_s', 'Tables', 'items', 'Constraints'),
    );
    const contexts = await Promise.all(constraints.map(async (c) => (await item(c)).contextValue));
    assert.ok(contexts.includes('constraint.foreignKey'));
    const triggers = await children(await find(database, 'tree_s', 'Tables', 'items', 'Triggers'));
    const triggerContexts = await Promise.all(
      triggers.map(async (c) => (await item(c)).contextValue),
    );
    assert.deepEqual(triggerContexts.toSorted(), ['trigger', 'trigger.disabled']);
    await find(database, 'tree_s', 'Tables', 'items', 'Policies', 'items_read');
    await find(database, 'tree_s', 'Tables', 'items', 'Indexes', 'items_name_lower');
  });

  liveTest('shows a retryable error for a database that can’t be reached', async () => {
    const [db] = await children();
    const missing = { ...db!, database: { ...db!.database, name: 'e2e_missing' } };
    const [error] = await children(missing);
    const shown = await item(error!);
    assert.equal(shown.command?.command, 'neon.refresh');
    assert.equal(shown.tooltip, 'Click to retry');
    await run('neon.refresh', missing);
  });

  liveTest('switches branches, and does nothing when a picker is dismissed', async () => {
    const { project } = await setup();
    ui.pick(undefined);
    await run('neon.switchBranch');
    ui.pick(project.name, undefined);
    await run('neon.switchBranch');
    await showsBranch(`${project.name} / ${prefix}`);
  });

  liveTest('follows the branch in the workspace’s .env files', async () => {
    const { project, host } = await setup();
    const name = `${project.name} / ${prefix}`;
    const [endpoint, ...rest] = host.split('.');
    const pooled = [`${endpoint}-pooler`, ...rest].join('.');
    await writeWorkspaceFile(
      '.env',
      [
        `DATABASE_URL=postgresql://app@${host}/neondb?sslmode=require`,
        `POOLED_URL="postgres://app@${pooled}/neondb"`,
        'LOCAL_URL=postgres://localhost/dev',
        'BROKEN_URL=postgres://[broken',
      ].join('\n'),
    );
    await run('neon.refresh');
    ui.pick(`$(sync) Use the branch from .env: ${name}`);
    await run('neon.switchBranch');
    await showsBranch(name);

    await vscode.workspace.fs.delete(workspaceFile('.env'));
    await showsBranch('Select Neon Branch');
    await writeWorkspaceFile('.env', `DATABASE_URL=postgresql://app@${pooled}/neondb`);
    await showsBranch(name);

    await config('neon', 'detectFromEnv', false);
    await showsBranch('Select Neon Branch');
    await config('neon', 'detectFromEnv', undefined);
    await showsBranch(name);

    ui.pick(project.name, prefix);
    await run('neon.switchBranch');
    await vscode.workspace.fs.delete(workspaceFile('.env'));
    await run('neon.refresh');
    await showsBranch(name);
  });

  liveTest('shares one .env scan between requests that arrive together', async () => {
    const { host } = await setup();
    await writeWorkspaceFile('.env', `DATABASE_URL=postgresql://app@${host}/neondb`);
    await run('neon.refresh');
    const fetching = globalThis.fetch;
    let scans = 0;
    globalThis.fetch = async (input, init) => {
      if (new URL(new Request(input, init).url).pathname.endsWith('/organizations')) scans++;
      return fetching(input, init);
    };
    try {
      await Promise.all(Array.from({ length: 6 }, () => run('neon.refresh')));
    } finally {
      globalThis.fetch = fetching;
    }
    assert.ok(scans >= 1 && scans <= 3, `${scans} scans for 6 requests`);
    await vscode.workspace.fs.delete(workspaceFile('.env'));
    await run('neon.refresh');
  });

  liveTest('creates a branch, then deletes it and falls back to the default branch', async () => {
    const { project } = await setup();
    ui.input(undefined);
    await run('neon.createBranch');

    ui.input(`${prefix}-child`);
    await run('neon.createBranch', await branchNode());
    await showsBranch(`${project.name} / ${prefix}-child`);
    assert.ok(ui.status.includes(`$(check) Created and switched to ${prefix}-child`));

    ui.answer(undefined);
    await run('neon.deleteBranch');
    ui.answer('Delete Branch');
    await run('neon.deleteBranch', await branchNode());
    const fallback = (await admin.branches.list({ projectId: project.id }).all()).find(
      (b) => b.default,
    )!;
    await showsBranch(`${project.name} / ${fallback.name}`);

    await run('neon.deleteBranch');
    ui.error(/The default branch can’t be deleted/);
    await useBranch();
  });

  liveTest('forgets a workspace branch that was deleted elsewhere', async () => {
    const { project, branch } = await setup();
    const gone = await adminBranch(`${prefix}-gone`, branch.id);
    await useBranch(gone.name);
    await admin.branches.delete(
      { projectId: project.id, branchId: gone.id },
      { waitForReadiness: true },
    );
    await run('neon.refresh');
    assert.deepEqual(await children(), []);
    await showsBranch('Select Neon Branch');
    await useBranch();
  });

  liveTest('resets a branch from its parent, keeping a backup when it has children', async () => {
    const { branch } = await setup();
    const parent = await adminBranch(`${prefix}-reset`, branch.id);
    const child = await adminBranch(`${prefix}-reset-child`, parent.id);
    await useBranch(parent.name);

    ui.answer(undefined);
    await run('neon.resetFromParent');
    ui.answer('Reset and Keep a Backup…');
    ui.input(undefined);
    await run('neon.resetFromParent');

    ui.answer('Reset and Keep a Backup…');
    ui.input(`${prefix}-backup`, {
      ' ': 'Enter a name.',
      [child.name]: `“${child.name}” is reserved by Neon. Choose another name.`,
      ['x'.repeat(64)]: 'Names can be at most 63 bytes.',
    });
    await run('neon.resetFromParent', await branchNode());
    assert.ok(ui.status.includes(`$(check) Reset ${parent.name} from its parent`));

    await useBranch(child.name);
    ui.answer('Reset');
    await run('neon.resetFromParent');
    await useBranch();
  });

  liveTest('copies connection strings, opens the console and starts psql', async () => {
    const { project, branch, database } = await setup();
    await run('neon.copyConnectionString');
    assert.match(ui.clipboard.at(-1)!, /^postgres(ql)?:\/\/[^@]+@ep-[^.]+-pooler\./);

    await config('neon', 'connectionString.pooled', false);
    try {
      await run('neon.copyConnectionString', await find(database));
      assert.doesNotMatch(ui.clipboard.at(-1)!, /-pooler\./);
    } finally {
      await config('neon', 'connectionString.pooled', undefined);
    }

    await run('neon.openInConsole');
    assert.deepEqual(ui.external, [
      `https://console.neon.tech/app/projects/${project.id}/branches/${branch.id}`,
    ]);

    await run('neon.launchPsql', await find(database));
    const [terminal] = ui.terminals;
    assert.equal(terminal?.name, `psql: ${prefix} / ${database}`);
    assert.equal(terminal?.shellPath, 'psql');
    assert.match(String(terminal?.env?.PGHOST), /^ep-/);
    assert.equal(terminal?.env?.PGDATABASE, database);
    assert.ok(terminal?.env?.PGPASSWORD);
  });
});
