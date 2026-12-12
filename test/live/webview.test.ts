import {
  closeEditors,
  find,
  liveSuite,
  liveTest,
  loadedResultsView,
  run,
  setup,
  sql,
  ui,
  waitFor,
  type FakeWebview,
} from './harness';

const clientLoads = async (webview: FakeWebview, what: string) => {
  await waitFor(() => webview.received.some((m) => m.type === 'ready'), `${what} to load`);
  await waitFor(() => webview.messages.length > 0, `${what} to get its first state`);
};

liveSuite('Real webviews', () => {
  suiteSetup(async () => {
    await sql(`DROP SCHEMA IF EXISTS web_s CASCADE; CREATE SCHEMA web_s;
      CREATE TABLE web_s.things (id int PRIMARY KEY); INSERT INTO web_s.things VALUES (1);`);
  });
  suiteTeardown(async () => {
    await closeEditors();
    await sql('DROP SCHEMA IF EXISTS web_s CASCADE');
  });

  liveTest('loads the form client in a real panel', async () => {
    ui.webviewClient = 'loaded';
    await run('neon.createSchema', await find((await setup()).database));
    await clientLoads(ui.panel('neon.form').webview, 'the form client');
    await closeEditors();
  });

  liveTest('loads the table client in a real panel', async () => {
    ui.webviewClient = 'loaded';
    const table = await find((await setup()).database, 'web_s', 'Tables', 'things');
    await run('neon.viewTableData', table);
    await clientLoads(ui.panel('neon.tableData').webview, 'the table client');
    await closeEditors();
  });

  liveTest('loads the results client in the real Query Results view', async () => {
    const results = await loadedResultsView();
    try {
      await clientLoads(results.webview, 'the results client');
    } finally {
      results.dispose();
    }
  });
});
