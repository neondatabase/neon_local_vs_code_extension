import * as assert from 'node:assert/strict';
import * as vscode from 'vscode';
import type { FromWebview, TableState, ToWebview } from '../../src/webview/protocol';
import {
  closeEditors,
  find,
  liveSuite,
  liveTest,
  run,
  setup,
  sql,
  ui,
  type FakeWebview,
} from './harness';

type Table = Extract<ToWebview, { type: 'table' }>;
type Ready = Table & Extract<TableState, { status: 'ready' }>;

const table = async (name: string, group = 'Tables') =>
  find((await setup()).database, 'tbl_s', group, name);

async function open(name: string, group?: string) {
  await run('neon.viewTableData', await table(name, group));
  const panel = ui.panels.findLast(
    (p) => p.viewType === 'neon.tableData' && p.title === name && !p.disposed,
  );
  assert.ok(panel, `No table panel for ${name}`);
  return panel.webview;
}

const state = (webview: FakeWebview) => webview.last('table');
function ready(webview: FakeWebview): Ready {
  const shown = state(webview);
  assert.equal(shown.status, 'ready', JSON.stringify(shown));
  return shown as Ready;
}
const names = (webview: FakeWebview) => {
  const { data } = ready(webview);
  const index = data.columns.findIndex((c) => c.name === 'name');
  return data.rows.map((row) => row[index]);
};
const send = (webview: FakeWebview, message: FromWebview) => webview.send(message);

liveSuite('Table data', () => {
  suiteSetup(async () => {
    await sql(`DROP SCHEMA IF EXISTS tbl_s CASCADE; CREATE SCHEMA tbl_s;
      CREATE TABLE tbl_s.people (id int PRIMARY KEY, name text, info json,
        doubled int GENERATED ALWAYS AS (id * 2) STORED);
      INSERT INTO tbl_s.people (id, name, info) VALUES
        (1, 'ann', '{"a":1}'), (2, 'bob', '[2]'), (3, '50% off_sale', 'null');
      CREATE TABLE tbl_s.parent (id int PRIMARY KEY);
      CREATE TABLE tbl_s.child (id int PRIMARY KEY, parent_id int REFERENCES tbl_s.parent);
      INSERT INTO tbl_s.parent VALUES (1); INSERT INTO tbl_s.child VALUES (1, 1);
      CREATE TABLE tbl_s.loose (name text); INSERT INTO tbl_s.loose VALUES ('b'), ('a');
      CREATE VIEW tbl_s.names AS SELECT name FROM tbl_s.people;
      CREATE MATERIALIZED VIEW tbl_s.ids AS SELECT id AS name FROM tbl_s.people;
      CREATE EXTENSION IF NOT EXISTS postgres_fdw;
      DROP SERVER IF EXISTS e2e_nowhere CASCADE;
      CREATE SERVER e2e_nowhere FOREIGN DATA WRAPPER postgres_fdw OPTIONS (host 'localhost');
      CREATE FOREIGN TABLE tbl_s.remote (id int) SERVER e2e_nowhere;`);
  });
  suiteTeardown(async () => {
    await closeEditors();
    await sql('DROP SCHEMA IF EXISTS tbl_s CASCADE; DROP SERVER IF EXISTS e2e_nowhere CASCADE');
  });

  liveTest('loads, pages and refreshes rows, and reuses an open panel', async () => {
    const webview = await open('people');
    await send(webview, { type: 'columns' });
    await send(webview, { type: 'ready' });
    assert.equal(
      state(webview).title,
      `${(await setup()).branch.name} / ${(await setup()).database} / tbl_s.people`,
    );
    assert.deepEqual(names(webview), ['ann', 'bob', '50% off_sale']);
    assert.equal(ready(webview).data.readOnly, undefined);
    const count = webview.messages.length;
    await send(webview, { type: 'ready' });
    assert.equal(webview.messages.length, count + 1);

    const panels = ui.panels.length;
    await run('neon.viewTableData', await table('people'));
    assert.equal(ui.panels.length, panels);

    await send(webview, { type: 'page', page: 0, pageSize: 2 });
    assert.deepEqual(names(webview), ['ann', 'bob']);
    assert.equal(ready(webview).data.hasMore, true);
    await send(webview, { type: 'page', page: -1, pageSize: 2 });
    assert.equal(ready(webview).data.page, 0);
    await Promise.all([
      send(webview, { type: 'page', page: 0, pageSize: 2 }),
      send(webview, { type: 'page', page: 1, pageSize: 2 }),
    ]);
    assert.deepEqual(names(webview), ['50% off_sale']);
    assert.equal(ready(webview).data.hasMore, false);
    await send(webview, { type: 'refresh' });
    assert.deepEqual(names(webview), ['50% off_sale']);
    await send(webview, { type: 'page', page: 0, pageSize: 100 });
  });

  liveTest('filters and sorts on the server', async () => {
    await closeEditors();
    const webview = await open('people');
    await send(webview, { type: 'ready' });
    await send(webview, { type: 'filter', filter: '% off_' });
    assert.deepEqual(names(webview), ['50% off_sale']);
    await send(webview, { type: 'filter', filter: 'BOB' });
    assert.deepEqual(names(webview), ['bob']);
    await send(webview, { type: 'filter', filter: '' });

    await send(webview, { type: 'sort', sort: { column: 1, desc: true } });
    assert.deepEqual(names(webview), ['bob', 'ann', '50% off_sale']);
    const count = webview.messages.length;
    await send(webview, { type: 'sort', sort: { column: 1, desc: true } });
    assert.equal(webview.messages.length, count + 1);
    await send(webview, { type: 'sort', sort: { column: 2, desc: false } });
    assert.equal(names(webview).length, 3);
    assert.deepEqual(state(webview).view.sort, { column: 2, desc: false });

    ui.pickMany(['id', 'info', 'doubled']);
    await send(webview, { type: 'columns' });
    assert.deepEqual(state(webview).view.hidden, [1]);
    await send(webview, { type: 'filter', filter: 'bob' });
    assert.deepEqual(names(webview), []);
    ui.pickMany(undefined);
    await send(webview, { type: 'columns' });
    ui.pickMany(['id', 'name', 'info', 'doubled']);
    await send(webview, { type: 'columns' });
    assert.deepEqual(names(webview), ['bob']);
    await send(webview, { type: 'filter', filter: '' });
    await send(webview, { type: 'sort' });
  });

  liveTest('sorts tables and views without a primary key', async () => {
    await closeEditors();
    for (const [name, group] of [
      ['loose', 'Tables'],
      ['names', 'Views'],
      ['ids', 'Views'],
    ]) {
      const webview = await open(name!, group);
      await send(webview, { type: 'ready' });
      await send(webview, { type: 'sort', sort: { column: 0, desc: false } });
      assert.ok(names(webview).length > 0, name);
    }
    const loose = await open('loose');
    assert.deepEqual(names(loose), ['a', 'b']);
  });

  liveTest('inserts, updates and deletes rows by primary key', async () => {
    await closeEditors();
    const webview = await open('people');
    await send(webview, { type: 'ready' });
    await send(webview, { type: 'insert', values: { id: '4', name: 'dan', doubled: '99' } });
    assert.equal(
      webview.messages.findLast((m) => m.type === 'saved' || m.type === 'saveFailed')?.type,
      'saved',
    );
    assert.deepEqual(names(webview), ['ann', 'bob', '50% off_sale', 'dan']);

    await send(webview, { type: 'insert', values: {} });
    assert.match(webview.last('saveFailed').error.message, /null value in column "id"/);
    await send(webview, { type: 'update', key: { id: '4' }, values: { name: 'dana' } });
    assert.ok(names(webview).includes('dana'));
    await send(webview, { type: 'update', key: { id: '99' }, values: { name: 'ghost' } });
    assert.match(
      webview.last('saveFailed').error.message,
      /changed or deleted since it was loaded/,
    );
    await send(webview, { type: 'update', key: { id: '4' }, values: { doubled: '1' } });
    assert.equal(webview.last('saveFailed').error.message, 'Nothing to save.');
    await send(webview, { type: 'update', key: { name: 'dana' }, values: { name: 'x' } });
    assert.equal(webview.last('saveFailed').error.message, 'Missing primary key.');

    ui.answer(undefined);
    await send(webview, { type: 'delete', key: { id: '4' } });
    ui.answer('Delete Row');
    await send(webview, { type: 'delete', key: { id: '4' } });
    assert.ok(!names(webview).includes('dana'));

    const parent = await open('parent');
    await send(parent, { type: 'ready' });
    ui.answer('Delete Row');
    await send(parent, { type: 'delete', key: { id: '1' } });
    assert.match(ready(parent).notice?.message ?? '', /foreign key/);
  });

  liveTest('keeps views, foreign tables and keyless tables read-only', async () => {
    await closeEditors();
    const expected = {
      names: 'Views are read-only.',
      loose: 'This table has no primary key, so its rows can’t be edited here.',
      remote: 'Foreign tables are read-only here.',
    };
    for (const [name, message] of Object.entries(expected)) {
      const webview = await open(name, name === 'names' ? 'Views' : 'Tables');
      await send(webview, { type: 'insert', values: { name: 'x' } });
      assert.equal(webview.last('saveFailed').error.message, message);
    }
    const view = await open('names', 'Views');
    await send(view, { type: 'ready' });
    assert.equal(ready(view).data.readOnly, expected.names);
    const remote = await open('remote');
    await send(remote, { type: 'ready' });
    assert.equal(state(remote).status, 'failed');
  });

  liveTest('forgets hidden and sorted columns that were dropped', async () => {
    await closeEditors();
    const webview = await open('people');
    await send(webview, { type: 'ready' });
    await send(webview, { type: 'sort', sort: { column: 2, desc: true } });
    ui.pickMany(['id', 'name', 'doubled']);
    await send(webview, { type: 'columns' });
    await sql('ALTER TABLE tbl_s.people DROP COLUMN info');
    await send(webview, { type: 'refresh' });
    assert.deepEqual(state(webview).view, { filter: '', hidden: [] });
    await send(webview, { type: 'unknown' } as unknown as FromWebview);
  });

  liveTest('queries a table in a new SQL editor', async () => {
    await run('neon.queryTable', await table('people'));
    const text = vscode.window.activeTextEditor?.document.getText() ?? '';
    assert.match(text, /^SELECT \* FROM "tbl_s"\."people" LIMIT 100;/);
    await closeEditors();
  });
});
