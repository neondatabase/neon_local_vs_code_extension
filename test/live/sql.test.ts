import * as assert from 'node:assert/strict';
import * as vscode from 'vscode';
import type { ResultSet } from '../../src/webview/protocol';
import {
  admin,
  adminBranch,
  children,
  closeEditors,
  find,
  liveSuite,
  liveTest,
  prefix,
  resultsView,
  run,
  setup,
  sleep,
  sql,
  statusTexts,
  ui,
  useBranch,
  waitFor,
  workspaceFile,
  writeWorkspaceFile,
  type FakeWebview,
} from './harness';

const editor = () => vscode.window.activeTextEditor!;
const read = async (uri: vscode.Uri) =>
  new TextDecoder().decode(await vscode.workspace.fs.readFile(uri));

async function write(text: string, selected?: string) {
  const document = editor().document;
  await editor().edit((edit) => edit.replace(new vscode.Range(0, 0, document.lineCount, 0), text));
  const start = selected ? text.indexOf(selected) : 0;
  editor().selection = new vscode.Selection(
    document.positionAt(start),
    document.positionAt(selected ? start + selected.length : 0),
  );
}

async function query(text: string, selected?: string) {
  await write(text, selected);
  await run('neon.runQuery');
}

async function newQuery() {
  await run('neon.newQuery', await find((await setup()).database));
}

const column = (set: ResultSet, name: string) => {
  const index = set.columns.indexOf(name);
  return set.rows.map((row) => row[index]);
};

async function completions(text: string, at = text.length) {
  await write(text);
  const list = await vscode.commands.executeCommand<vscode.CompletionList>(
    'vscode.executeCompletionItemProvider',
    editor().document.uri,
    editor().document.positionAt(at),
  );
  return list.items.filter(
    (i) => i.detail !== undefined || i.kind === vscode.CompletionItemKind.Keyword,
  );
}
const insert = (
  items: vscode.CompletionItem[],
  label: string,
  kind = vscode.CompletionItemKind.Class,
) => items.find((i) => i.label === label && (i.kind === kind || !kind))?.insertText;

const SORTABLE = `SET TIME ZONE 'Asia/Kolkata';
SELECT * FROM (VALUES
  (1, '-2.50'::numeric, '1.5'::float8, '2020-01-02 03:04:05.123457+00'::timestamptz, 'item 10', 't'::bool, '{"a":1}'::jsonb),
  (2, '-10', '-3', '2020-01-02 03:04:05.123456+00', 'item 9', 'f', '[1]'),
  (3, '0.5', 'NaN', 'infinity', 'Apple, "red"', NULL, NULL),
  (4, '0.25', 'Infinity', '-infinity', E'line\\nbreak', 't', '2'),
  (5, '9.99', '-Infinity', '1800-06-01 12:00:00+00', '', 'f', 'null'),
  (6, '10', '2', '0044-03-15 12:00:00+00 BC', 'apple', 't', '"x"'),
  (7, 'NaN', '0', NULL, NULL, 'f', 'true'),
  (8, 'Infinity', NULL, '2021-06-01 00:00:00+00', 'banana', 't', '{}'),
  (9, '-Infinity', '1e10', '2019-01-01 00:00:00+00', 'cherry', 'f', '[]'),
  (10, NULL, '-0.5', '2020-01-01 00:00:00+00', 'date', 't', '3.5')
) AS v(id, dec, f, ts, txt, ok, js);
RESET TIME ZONE;`;

liveSuite('SQL editor and results', () => {
  let results: { webview: FakeWebview; dispose: () => void };
  const lastResults = () => results.webview.last('results');
  const sets = () => lastResults().sets;
  const set = () => sets()[1]!;

  suiteTeardown(async () => {
    results?.dispose();
    await sql('DROP SCHEMA IF EXISTS comp_s CASCADE; DROP TABLE IF EXISTS comp_t, sql_made');
    await closeEditors();
  });

  liveTest('runs a query before the results view opens, then shows it there', async () => {
    await newQuery();
    assert.equal(editor().document.languageId, 'sql');
    assert.ok(statusTexts().includes(`$(database) ${prefix} / ${(await setup()).database}`));
    await query('SELECT 1 AS one');
    results = resultsView();
    await results.webview.send({ type: 'ready' });
    assert.deepEqual(sets()[0]?.rows, [['1']]);
    assert.deepEqual(sets()[0]?.numeric, [true]);
  });

  liveTest('runs every statement, or only the selection', async () => {
    await query(`SELECT 1 AS a;\nSELECT 'x' AS b, NULL AS c;`);
    assert.deepEqual(
      sets().map((s) => s.columns),
      [['a'], ['b', 'c']],
    );
    await query(`SELECT 1 AS a;\nSELECT 'x' AS b, NULL AS c;`, `SELECT 'x' AS b, NULL AS c;`);
    assert.deepEqual(
      sets().map((s) => s.rows),
      [[['x', null]]],
    );
    const before = results.webview.messages.length;
    await query('SELECT 1;\n   \n', '   ');
    assert.equal(results.webview.messages.length, before);
  });

  liveTest('keeps only the first rows of a large result, across statements', async () => {
    await query('SELECT generate_series(1, 25000) AS n;\nSELECT 1 AS after;');
    const [big, after] = sets();
    assert.equal(big?.kept, 'first');
    assert.equal(big?.rowCount, 25000);
    assert.equal(big?.total, 10000);
    assert.equal(big?.rows.length, 1000);
    assert.equal(after?.kept, 'all');
    assert.deepEqual(after?.rows, [['1']]);
    await query('SELECT generate_series(1, 3) AS n');
    assert.equal(sets()[0]?.kept, 'all');
    assert.equal(sets()[0]?.total, 3);
  });

  liveTest('shows notices, rolls back open transactions and sees new tables', async () => {
    await query(`DO $$ BEGIN RAISE NOTICE 'hello'; END $$;`);
    assert.deepEqual(lastResults().notices, ['NOTICE: hello']);
    await query('BEGIN; SELECT 1;');
    ui.said(/left a transaction open, so it was rolled back/);

    await completions('SELECT ');
    await query('CREATE TABLE sql_made (made_col int)');
    assert.ok(insert(await completions('SELECT '), 'made_col', vscode.CompletionItemKind.Field));
  });

  liveTest('marks the failing word, and clears the mark on the next edit', async () => {
    await query('SELECT nope FROM pg_class');
    const error = results.webview.last('error');
    assert.match(error.error.message, /column "nope" does not exist/);
    const [diagnostic] = vscode.languages.getDiagnostics(editor().document.uri);
    assert.equal(editor().document.getText(diagnostic!.range), 'nope');

    await write('SELECT 1');
    assert.deepEqual(vscode.languages.getDiagnostics(editor().document.uri), []);
    await query('SELECT 1 / 0');
    assert.match(results.webview.last('error').error.message, /division by zero/);
    assert.deepEqual(vscode.languages.getDiagnostics(editor().document.uri), []);
  });

  liveTest('cancels a running query and keeps working afterwards', async () => {
    await write('SELECT pg_sleep(30)');
    const running = run('neon.runQuery');
    await waitFor(() => results.webview.messages.at(-1)?.type === 'running', 'the query to start');
    await sleep(1000);
    ui.cancel();
    await running;
    assert.equal(results.webview.messages.at(-1)?.type, 'cancelled');
    await query('SELECT 2 AS two');
    assert.deepEqual(sets()[0]?.rows, [['2']]);
  });

  liveTest('survives the server dropping idle connections', async () => {
    await query('SELECT 1');
    await sql(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity
               WHERE application_name = 'Neon for VS Code' AND state = 'idle'`);
    await sleep(500);
    await query('SELECT 3 AS three');
    assert.deepEqual(sets()[0]?.rows, [['3']]);
  });

  liveTest('asks which database a file runs on, and remembers it for saved files', async () => {
    const { project, database } = await setup();
    await closeEditors();
    const untitled = await vscode.workspace.openTextDocument({
      language: 'sql',
      content: 'SELECT 4',
    });
    await vscode.window.showTextDocument(untitled);
    assert.ok(statusTexts().includes('$(database) Select Neon Database'));
    ui.pick(undefined);
    await run('neon.selectDatabase');
    ui.pick(project.name, prefix);
    await run('neon.selectDatabase');
    assert.ok(statusTexts().includes(`$(database) ${prefix} / ${database}`));

    await writeWorkspaceFile('query.sql', 'SELECT 5 AS five');
    const saved = await vscode.workspace.openTextDocument(workspaceFile('query.sql'));
    await vscode.window.showTextDocument(saved);
    ui.pick(project.name, prefix);
    await run('neon.runQuery');
    assert.deepEqual(sets()[0]?.rows, [['5']]);
    await closeEditors();
    await vscode.window.showTextDocument(
      await vscode.workspace.openTextDocument(workspaceFile('query.sql')),
    );
    await run('neon.runQuery');
    assert.deepEqual(sets()[0]?.rows, [['5']]);
    await closeEditors();
  });

  liveTest('opens new queries from a schema, or by picking when no branch is chosen', async () => {
    const { project, branch, database } = await setup();
    await run('neon.newQuery', await find(database, 'public'));
    assert.equal(editor().document.languageId, 'sql');
    await closeEditors();

    const gone = await adminBranch(`${prefix}-sql-gone`, branch.id);
    await useBranch(gone.name);
    await admin.branches.delete(
      { projectId: project.id, branchId: gone.id },
      { waitForReadiness: true },
    );
    await run('neon.refresh');
    assert.deepEqual(await children(), []);
    ui.pick(project.name, prefix);
    await run('neon.newQuery');
    assert.match(editor().document.getText(), /Run with/);
    await useBranch();
    await closeEditors();
  });

  liveTest('completes keywords, schemas, tables, columns and aliases', async () => {
    await sql(`DROP SCHEMA IF EXISTS comp_s CASCADE; DROP TABLE IF EXISTS comp_t;
      CREATE SCHEMA comp_s; CREATE TABLE comp_s."Mixed Case" (id int, "Weird Col" text);
      CREATE TABLE comp_t (id int, name text);`);
    const untargeted = await vscode.workspace.openTextDocument({ language: 'sql', content: '' });
    await vscode.window.showTextDocument(untargeted);
    assert.equal(insert(await completions('SELECT '), 'comp_t'), undefined);
    await closeEditors();

    await newQuery();
    const all = await completions('SELECT ');
    assert.equal(insert(all, 'SELECT', vscode.CompletionItemKind.Keyword), 'SELECT');
    assert.equal(insert(all, 'comp_s', vscode.CompletionItemKind.Module), 'comp_s');
    assert.equal(insert(all, 'comp_t'), 'comp_t');
    assert.equal(insert(all, 'Mixed Case'), 'comp_s."Mixed Case"');
    assert.equal(insert(all, 'Weird Col', vscode.CompletionItemKind.Field), '"Weird Col"');

    const inSchema = await completions('SELECT * FROM comp_s.');
    assert.equal(insert(inSchema, 'Mixed Case'), '"Mixed Case"');
    const quoted = await completions('SELECT * FROM "comp_s".');
    assert.ok(insert(quoted, 'Mixed Case'));
    const text = 'SELECT x. FROM comp_t AS x WHERE true';
    const aliased = await completions(text, text.indexOf('x.') + 2);
    assert.deepEqual(aliased.map((i) => i.label).toSorted(), ['id', 'name']);
    const mixed = 'SELECT m. FROM comp_s."Mixed Case" m JOIN comp_t ON true';
    assert.ok(
      insert(
        await completions(mixed, mixed.indexOf('m.') + 2),
        'Weird Col',
        vscode.CompletionItemKind.Field,
      ),
    );
  });

  liveTest('sorts, filters and hides result columns', async () => {
    await query(SORTABLE);
    const { run: current } = lastResults();
    assert.deepEqual(set().numeric, [true, true, true, false, false, false, false]);
    const sorted = async (name: string, desc = false) => {
      const index = set().columns.indexOf(name);
      await results.webview.send({
        type: 'sort',
        run: current,
        set: 1,
        sort: { column: index, desc },
      });
      return column(results.webview.last('resultSet').set, name);
    };
    assert.deepEqual(await sorted('dec'), [
      '-Infinity',
      '-10',
      '-2.50',
      '0.25',
      '0.5',
      '9.99',
      '10',
      'Infinity',
      'NaN',
      null,
    ]);
    assert.deepEqual(await sorted('dec', true), [
      null,
      'NaN',
      'Infinity',
      '10',
      '9.99',
      '0.5',
      '0.25',
      '-2.50',
      '-10',
      '-Infinity',
    ]);
    assert.deepEqual(await sorted('f'), [
      '-Infinity',
      '-3',
      '-0.5',
      '0',
      '1.5',
      '2',
      '10000000000',
      'Infinity',
      'NaN',
      null,
    ]);
    assert.deepEqual(
      (await sorted('ts')).map((v) => v?.slice(0, 10)),
      [
        '-infinity',
        '0044-03-15',
        '1800-06-01',
        '2019-01-01',
        '2020-01-01',
        '2020-01-02',
        '2020-01-02',
        '2021-06-01',
        'infinity',
        undefined,
      ],
    );
    assert.deepEqual(
      (await sorted('ts')).slice(5, 7).map((v) => v!.slice(20, 26)),
      ['123456', '123457'],
    );
    assert.deepEqual(await sorted('txt'), [
      '',
      'apple',
      'Apple, "red"',
      'banana',
      'cherry',
      'date',
      'item 9',
      'item 10',
      'line\nbreak',
      null,
    ]);

    await query(SORTABLE);
    assert.deepEqual(column(set(), 'txt').at(-1), null);
    const count = results.webview.messages.length;
    await results.webview.send({ type: 'filter', run: current, set: 1, filter: 'APPLE' });
    assert.equal(results.webview.messages.length, count);
    await results.webview.send({ type: 'filter', run: lastResults().run, set: 1, filter: 'APPLE' });
    assert.equal(results.webview.last('resultSet').set.matched, 2);

    const latest = lastResults().run;
    ui.pickMany(undefined);
    await results.webview.send({ type: 'columns', run: latest, set: 1 });
    ui.pickMany([]);
    await results.webview.send({ type: 'columns', run: latest, set: 1 });
    ui.said(/Choose at least one column/);
    ui.pickMany(['id', 'dec', 'f', 'ts', 'txt', 'ok', 'js']);
    await results.webview.send({ type: 'columns', run: latest, set: 1 });
    ui.pickMany(['id', 'dec']);
    const shown = results.webview.messages.length;
    await results.webview.send({ type: 'columns', run: latest, set: 1 });
    await waitFor(() => results.webview.messages.length > shown, 'the columns to change');
    const hidden = results.webview.last('resultSet').set;
    assert.deepEqual(hidden.view.hidden, [2, 3, 4, 5, 6]);
    assert.equal(hidden.matched, 0);

    await query(
      "SET datestyle = 'SQL, DMY';\nSELECT d FROM (VALUES ('2020-01-02'::date), ('infinity'), ('2019-05-06')) v(d);\nRESET datestyle;",
    );
    assert.deepEqual(
      await (async () => {
        await results.webview.send({
          type: 'sort',
          run: lastResults().run,
          set: 1,
          sort: { column: 0, desc: false },
        });
        return column(results.webview.last('resultSet').set, 'd');
      })(),
      ['infinity', '02/01/2020', '06/05/2019'],
    );
    await query('SELECT 1 AS a, 2 AS a');
    ui.pickMany(['a']);
    await results.webview.send({ type: 'columns', run: lastResults().run, set: 0 });
  });

  liveTest('exports results as CSV and typed JSON', async () => {
    await query(SORTABLE);
    const csv = workspaceFile('results.csv');
    const json = workspaceFile('results.json');
    ui.saveFile(undefined);
    await results.webview.send({ type: 'export', set: 1, format: 'csv' });
    await results.webview.send({ type: 'export', set: 9, format: 'csv' });
    ui.saveFile(csv);
    await results.webview.send({ type: 'export', set: 1, format: 'csv' });
    const text = await waitFor(() => read(csv).catch(() => ''), 'the CSV export');
    const lines = text.split('\r\n');
    assert.equal(lines[0], 'id,dec,f,ts,txt,ok,js');
    assert.ok(text.includes('"Apple, ""red"""'));
    assert.ok(text.includes('"line\nbreak"'));
    assert.ok(lines.some((l) => l.startsWith('5,9.99,-Infinity,') && l.includes(',"",f,null')));

    ui.saveFile(json);
    await results.webview.send({ type: 'export', set: 1, format: 'json' });
    const rows = JSON.parse(await waitFor(() => read(json).catch(() => ''), 'the JSON export'));
    assert.deepEqual(rows[0], {
      id: 1,
      dec: '-2.50',
      f: 1.5,
      ts: rows[0].ts,
      txt: 'item 10',
      ok: true,
      js: { a: 1 },
    });
    assert.equal(rows[2].f, 'NaN');
    assert.equal(rows[2].ok, null);
    assert.equal(rows[6].ok, false);
    for (const uri of [csv, json]) await vscode.workspace.fs.delete(uri);
  });
});
