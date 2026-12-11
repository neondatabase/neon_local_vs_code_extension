import * as assert from 'node:assert/strict';
import * as vscode from 'vscode';
import {
  admin,
  closeEditors,
  find,
  liveSuite,
  liveTest,
  run,
  setup,
  sql,
  ui,
  waitFor,
  type Node,
} from './harness';

type Values = Record<string, any>;

const at = async (...path: string[]) => find((await setup()).database, ...path);
const detail = (parent: Node, name: string) => ({ ...parent, detail: { ...parent.detail, name } });

async function openForm(command: string, node: unknown) {
  await run(command, node);
  const panel = ui.panel('neon.form');
  await panel.webview.send({ type: 'ready' });
  return { panel, webview: panel.webview, form: panel.webview.last('form') };
}

async function previews(command: string, node: unknown, cases: [Values, string][]) {
  const { webview, form } = await openForm(command, node);
  for (const [values, error] of cases) {
    await webview.send({ type: 'change', values: { ...form.values, ...values } });
    assert.equal(webview.last('preview').error, error, JSON.stringify(values));
  }
  await closeEditors();
  return form;
}

async function submit(command: string, node: unknown, values: Values, expected?: RegExp) {
  const { panel, webview, form } = await openForm(command, node);
  const all = { ...form.values, ...values };
  await webview.send({ type: 'change', values: all });
  const preview = webview.last('preview');
  if (expected) assert.match(preview.sql ?? '', expected, preview.error);
  await webview.send({ type: 'submit', values: all });
  assert.ok(panel.disposed, JSON.stringify(webview.messages.at(-1)));
  return form;
}

const grant = (node: unknown, values: Values, expected: RegExp) =>
  submit('neon.managePrivileges', node, { grantee: 'e2e_grantee', ...values }, expected);
const exists = async (query: string) => (await sql(query)).length > 0;
const editorText = () => vscode.window.activeTextEditor?.document.getText() ?? '';

liveSuite('Schema objects', () => {
  suiteSetup(async () => {
    await sql(`DROP SCHEMA IF EXISTS sch, sch_r CASCADE;
      DROP ROLE IF EXISTS e2e_grantee; CREATE ROLE e2e_grantee NOLOGIN;`);
  });
  suiteTeardown(async () => {
    await closeEditors();
    const { project, branch } = await setup();
    await admin.postgres.databases
      .delete({ projectId: project.id, branchId: branch.id, databaseName: 'e2e_trig' })
      .catch(() => undefined);
    await sql(`DROP SCHEMA IF EXISTS sch, sch_r CASCADE;
      REVOKE ALL ON DATABASE ${(await setup()).database} FROM e2e_grantee;
      DROP ROLE IF EXISTS e2e_grantee;`);
  });

  liveTest('creates, edits and describes schemas', async () => {
    const { database, role } = await setup();
    await previews('neon.createSchema', await find(database), [
      [{ name: ' ' }, 'Enter a schema name.'],
    ]);

    const { webview } = await openForm('neon.createSchema', await find(database));
    await webview.send({ type: 'openSql', values: {} });
    assert.deepEqual(webview.last('formState'), {
      type: 'formState',
      status: 'failed',
      error: { message: 'Name is required.' },
    });
    await webview.send({ type: 'openSql', values: { name: 'sch', owner: role } });
    assert.ok(editorText().startsWith(`CREATE SCHEMA "sch" AUTHORIZATION "${role}";\n`));
    await closeEditors();

    const { panel, webview: create } = await openForm('neon.createSchema', await find(database));
    const values = { ...create.last('form').values, name: 'sch' };
    await Promise.all([
      create.send({ type: 'submit', values }),
      create.send({ type: 'submit', values }),
    ]);
    assert.ok(panel.disposed);
    assert.ok(ui.status.includes('$(check) Created schema sch'));

    await previews('neon.editSchema', await at('sch'), [
      [{}, 'No changes yet.'],
      [{ name: '' }, 'Enter a schema name.'],
    ]);
    const { webview: edit } = await openForm('neon.editSchema', await at('sch'));
    await edit.send({ type: 'change', values: { name: 'sch', owner: 'e2e_grantee' } });
    assert.equal(edit.last('preview').sql, 'ALTER SCHEMA "sch" OWNER TO "e2e_grantee";');
    await closeEditors();
    await submit('neon.editSchema', await at('sch'), { name: 'sch_r' }, /RENAME TO "sch_r"/);
    await submit('neon.editSchema', await at('sch_r'), { name: 'sch' });

    const { webview: about } = await openForm('neon.schemaProperties', await at('sch'));
    const fields = about.last('form').fields;
    assert.deepEqual(
      fields.map((f) => (f.kind === 'info' ? f.text : '')),
      [
        role,
        `${(await setup()).branch.name} / ${database}`,
        '0 tables, 0 views, 0 functions, 0 sequences',
        'Only the owner (no explicit grants).',
      ],
    );
    const count = about.messages.length;
    await about.send({ type: 'change', values: {} });
    await about.send({ type: 'openSql', values: {} });
    assert.equal(about.messages.length, count);
    await closeEditors();
  });

  liveTest('creates and edits tables and columns', async () => {
    await run('neon.createTable', await find('Roles'));
    ui.error(/Choose a schema/);
    await previews('neon.createTable', await at('sch'), [
      [{ name: 'x', columns: [] }, 'Add at least one column.'],
      [{ name: '' }, 'Enter a table name.'],
      [{ name: 'x', columns: [{ name: 'c', type: '' }] }, 'Enter a type for c.'],
      [{ name: 'x', columns: [{ name: '', type: 'int' }] }, 'Enter a name for every column.'],
    ]);
    const defaults = (await openForm('neon.createTable', await at('sch'))).form.values
      .columns as Values[];
    await closeEditors();
    const form = await submit(
      'neon.createTable',
      await at('sch', 'Tables'),
      {
        name: 'orders',
        columns: [
          ...defaults,
          {
            name: 'total',
            type: 'numeric',
            notNull: true,
            default: '0',
            unique: true,
            primaryKey: false,
          },
        ],
      },
      /CREATE TABLE "sch"\."orders" \(\n {2}"id" bigint GENERATED ALWAYS AS IDENTITY,\n {2}"created_at" timestamptz NOT NULL DEFAULT now\(\),\n {2}"total" numeric NOT NULL DEFAULT 0 UNIQUE,\n {2}PRIMARY KEY \("id"\)\n\);/,
    );
    assert.equal(form.title, 'New Table in sch');
    await closeEditors();
    assert.ok(
      await exists(`SELECT FROM pg_tables WHERE schemaname = 'sch' AND tablename = 'orders'`),
    );

    const orders = await at('sch', 'Tables', 'orders');
    const { form: edit } = await openForm('neon.editTable', orders);
    await closeEditors();
    const [id, , total] = edit.values.columns as [Values, Values, Values];
    await previews('neon.editTable', orders, [[{}, 'No changes yet.']]);
    const { webview: variants } = await openForm('neon.editTable', orders);
    await variants.send({
      type: 'change',
      values: {
        ...edit.values,
        name: 'orders_x',
        columns: [id, { ...total, default: '', notNull: true }],
      },
    });
    assert.match(variants.last('preview').sql ?? '', /DROP DEFAULT;[\s\S]*RENAME TO "orders_x";/);
    await closeEditors();
    await submit(
      'neon.editTable',
      orders,
      {
        columns: [
          id,
          { ...total, name: 'amount', type: 'numeric(12,2)', default: '1', notNull: false },
          { name: 'note', type: 'text', notNull: false, default: '' },
        ],
      },
      /DROP COLUMN "created_at";[\s\S]*TYPE numeric\(12,2\) USING "total"::numeric\(12,2\);[\s\S]*SET DEFAULT 1;[\s\S]*DROP NOT NULL;[\s\S]*RENAME COLUMN "total" TO "amount";[\s\S]*ADD COLUMN "note" text;/,
    );

    await submit('neon.addColumn', orders, { name: 'qty', type: 'int' }, /ADD COLUMN "qty" int;/);
    const qty = await at('sch', 'Tables', 'orders', 'qty');
    await submit('neon.editColumn', qty, { type: 'bigint', default: '0' }, /TYPE bigint/);
    await run('neon.editColumn', detail(qty, 'ghost'));
    ui.error(/Column ghost no longer exists/);

    const note = await at('sch', 'Tables', 'orders', 'note');
    ui.answer(undefined);
    await run('neon.dropColumn', note);
    ui.answer('Drop Column');
    await run('neon.dropColumn', note);
    assert.ok(
      !(await exists(
        `SELECT FROM information_schema.columns WHERE table_name = 'orders' AND column_name = 'note'`,
      )),
    );

    await sql(`INSERT INTO sch.orders (amount, qty) VALUES (5, 1), (20, 2)`);
    ui.answer(undefined);
    await run('neon.truncateTable', orders);
    ui.answer('Truncate');
    await run('neon.truncateTable', orders);
    ui.answer('Truncate and Reset Identity');
    await run('neon.truncateTable', orders);
    await sql(`INSERT INTO sch.orders (amount, qty) VALUES (5, 1), (20, 2)`);
    assert.deepEqual(
      (await sql('SELECT id FROM sch.orders ORDER BY id')).map((r) => r.id),
      ['1', '2'],
    );
  });

  liveTest('manages indexes, constraints and foreign keys', async () => {
    await sql(
      'CREATE TABLE sch.items (id int PRIMARY KEY, order_id bigint); CREATE TABLE sch.keyless (k int)',
    );
    const orders = await at('sch', 'Tables', 'orders');
    await run('neon.createIndex', await at('sch', 'Tables'));
    ui.error(/Choose a table/);
    await previews('neon.createIndex', orders, [[{ columns: [] }, 'Choose at least one column.']]);
    await submit(
      'neon.createIndex',
      orders,
      { name: 'orders_amount', columns: ['amount'], unique: true },
      /^CREATE UNIQUE INDEX "orders_amount" ON "sch"\."orders" \("amount"\);$/,
    );
    await submit(
      'neon.createIndex',
      await at('sch', 'Tables', 'orders', 'Indexes'),
      { columns: ['qty'], method: 'brin', where: 'qty > 0' },
      /^CREATE INDEX ON "sch"\."orders" USING brin \("qty"\) WHERE qty > 0;$/,
    );
    const index = await at('sch', 'Tables', 'orders', 'Indexes', 'orders_amount');
    ui.answer(undefined);
    await run('neon.reindex', index);
    ui.answer('Rebuild');
    await run('neon.reindex', index);
    const { form: about } = await openForm('neon.showProperties', index);
    assert.equal(about.title, 'orders_amount');
    await closeEditors();
    ui.answer(undefined);
    await run('neon.dropIndex', index);
    ui.answer('Drop Index');
    await run('neon.dropIndex', index);
    assert.ok(!(await exists(`SELECT FROM pg_indexes WHERE indexname = 'orders_amount'`)));

    await previews('neon.createConstraint', orders, [
      [{ type: 'check', check: '' }, 'Enter a check expression.'],
      [{ type: 'unique', columns: [] }, 'Choose at least one column.'],
    ]);
    await submit(
      'neon.createConstraint',
      orders,
      { name: 'orders_qty_uniq', columns: ['qty'] },
      /ADD CONSTRAINT "orders_qty_uniq" UNIQUE \("qty"\);/,
    );
    await submit(
      'neon.createConstraint',
      await at('sch', 'Tables', 'orders', 'Constraints'),
      { type: 'check', check: 'amount >= 0' },
      /ADD CHECK \(amount >= 0\);/,
    );
    await submit(
      'neon.createConstraint',
      await at('sch', 'Tables', 'keyless'),
      { type: 'primary', columns: ['k'] },
      /ADD PRIMARY KEY \("k"\);/,
    );

    const items = await at('sch', 'Tables', 'items');
    await previews('neon.createForeignKey', items, [
      [{ columns: [] }, 'Choose at least one column.'],
      [{ columns: ['order_id'], references: '' }, 'Enter a referenced table.'],
      [
        { columns: ['order_id'], references: '["sch","orders"]', referencedColumns: 'id, qty' },
        'Choose as many referenced columns as columns.',
      ],
    ]);
    await submit(
      'neon.createForeignKey',
      await at('sch', 'Tables', 'items', 'Constraints'),
      {
        name: 'items_order',
        columns: ['order_id'],
        references: '["sch","orders"]',
        referencedColumns: 'id',
        onDelete: 'CASCADE',
        onUpdate: 'RESTRICT',
      },
      /^ALTER TABLE "sch"\."items" ADD CONSTRAINT "items_order" FOREIGN KEY \("order_id"\) REFERENCES "sch"\."orders" \("id"\) ON DELETE CASCADE ON UPDATE RESTRICT;$/,
    );

    const check = await at('sch', 'Tables', 'orders', 'Constraints', 'orders_amount_check');
    await run('neon.editConstraint', check);
    assert.match(
      editorText(),
      /DROP CONSTRAINT "orders_amount_check";\nALTER TABLE "sch"\."orders" ADD CONSTRAINT "orders_amount_check" CHECK/,
    );
    await closeEditors();
    ui.answer('Drop with Dependents');
    await run(
      'neon.dropConstraint',
      await at('sch', 'Tables', 'orders', 'Constraints', 'orders_qty_uniq'),
    );
    assert.ok(!(await exists(`SELECT FROM pg_constraint WHERE conname = 'orders_qty_uniq'`)));
  });

  liveTest('manages views, functions and sequences', async () => {
    const schema = await at('sch');
    await previews('neon.createView', schema, [
      [{ name: '', query: 'SELECT 1' }, 'Enter a view name.'],
      [{ name: 'v', query: ' ' }, 'Enter the view’s query.'],
    ]);
    await submit(
      'neon.createView',
      await at('sch', 'Views'),
      { name: 'big_orders', query: 'SELECT * FROM sch.orders WHERE amount > 10;' },
      /^CREATE OR REPLACE VIEW "sch"\."big_orders" AS\nSELECT \* FROM sch\.orders WHERE amount > 10;$/,
    );
    await submit(
      'neon.createView',
      schema,
      { name: 'order_count', query: 'SELECT count(*) AS n FROM sch.orders', materialized: true },
      /^CREATE MATERIALIZED VIEW/,
    );
    await run('neon.editView', await at('sch', 'Views', 'big_orders'));
    assert.match(editorText(), /^CREATE OR REPLACE VIEW "sch"\."big_orders" AS\n/);
    await closeEditors();
    const counted = await at('sch', 'Views', 'order_count');
    await run('neon.editView', counted);
    assert.match(
      editorText(),
      /^-- Materialized views can't be replaced in place[\s\S]*DROP MATERIALIZED VIEW "sch"\."order_count";/,
    );
    await closeEditors();
    ui.answer(undefined);
    await run('neon.refreshMaterializedView', counted);
    ui.answer('Refresh');
    await run('neon.refreshMaterializedView', counted);
    assert.deepEqual(
      (await sql('SELECT n FROM sch.order_count')).map((r) => r.n),
      ['2'],
    );
    ui.answer('Drop with Dependents');
    await run('neon.dropView', counted);
    ui.answer('Drop View');
    await run('neon.dropView', await at('sch', 'Views', 'big_orders'));
    assert.ok(
      !(await exists(`SELECT FROM pg_class WHERE relname IN ('order_count', 'big_orders')`)),
    );

    await previews('neon.createFunction', schema, [
      [{ name: 'f', returns: '' }, 'Enter a return type.'],
      [{ name: '' }, 'Enter a name.'],
      [{ name: 'f', returns: 'int', body: '' }, 'Enter a body.'],
    ]);
    await submit(
      'neon.createFunction',
      await at('sch', 'Functions'),
      {
        name: 'double_it',
        args: 'x int',
        returns: 'int',
        language: 'sql',
        volatility: 'IMMUTABLE',
        body: 'SELECT x * 2',
      },
      /^CREATE OR REPLACE FUNCTION "sch"\."double_it"\(x int\)\nRETURNS int\nLANGUAGE sql\nIMMUTABLE\nAS \$fn\$\nSELECT x \* 2\n\$fn\$;$/,
    );
    await submit(
      'neon.createFunction',
      schema,
      { kind: 'procedure', name: 'log_it', body: 'BEGIN RAISE NOTICE $fn$hi$fn$; END;' },
      /^CREATE OR REPLACE PROCEDURE "sch"\."log_it"\(\)\nLANGUAGE plpgsql\nAS \$fn4\$\n/,
    );
    assert.deepEqual(
      (await sql('SELECT sch.double_it(21) AS v')).map((r) => r.v),
      [42],
    );
    const fn = await at('sch', 'Functions', 'double_it(x integer)');
    await run('neon.editFunction', fn);
    assert.match(editorText(), /CREATE OR REPLACE FUNCTION sch\.double_it\(x integer\)/);
    await closeEditors();
    await run('neon.editFunction', { ...fn, object: { ...fn.object, name: 'ghost()' } });
    ui.error(/ghost\(\) no longer exists/);
    ui.answer('Drop Function');
    await run('neon.dropFunction', await at('sch', 'Functions', 'log_it()'));
    assert.ok(!(await exists(`SELECT FROM pg_proc WHERE proname = 'log_it'`)));

    await previews('neon.createSequence', schema, [
      [{ name: '' }, 'Enter a sequence name.'],
      [{ name: 's', increment: 'x' }, 'Increment must be a whole number.'],
    ]);
    await submit(
      'neon.createSequence',
      await at('sch', 'Sequences'),
      { name: 'tickets', increment: '2', start: '10', max: '1000', cycle: true },
      /^CREATE SEQUENCE "sch"\."tickets" INCREMENT BY 2 MAXVALUE 1000 START WITH 10 CACHE 1 CYCLE;$/,
    );
    const tickets = await at('sch', 'Sequences', 'tickets');
    const fresh = await submit(
      'neon.editSequence',
      tickets,
      { max: '', min: '' },
      /NO MINVALUE NO MAXVALUE/,
    );
    assert.equal(fresh.description, 'Not used yet.');
    await sql(`SELECT nextval('sch.tickets'), nextval('sch.tickets')`);
    const { form: used } = await openForm('neon.editSequence', tickets);
    assert.equal(used.description, 'Last value: 12');
    await closeEditors();

    ui.input(undefined);
    await run('neon.restartSequence', tickets);
    ui.input('5', { x: 'Enter a whole number.' });
    ui.answer(undefined);
    await run('neon.restartSequence', tickets);
    ui.input('5');
    ui.answer('Move Back');
    await run('neon.restartSequence', tickets);
    assert.deepEqual(
      (await sql(`SELECT nextval('sch.tickets') AS v`)).map((r) => r.v),
      ['5'],
    );
    ui.input('100');
    await run('neon.restartSequence', tickets);

    ui.input(undefined);
    await run('neon.setSequenceValue', tickets);
    ui.input('50');
    await run('neon.setSequenceValue', tickets);
    ui.input('20');
    ui.answer(undefined);
    await run('neon.setSequenceValue', tickets);
    ui.input('20');
    ui.answer('Move Back');
    await run('neon.setSequenceValue', tickets);
    assert.deepEqual(
      (await sql(`SELECT nextval('sch.tickets') AS v`)).map((r) => r.v),
      ['22'],
    );

    await sql(
      `CREATE SEQUENCE sch.down INCREMENT -1; SELECT nextval('sch.down'), nextval('sch.down')`,
    );
    ui.input('-1');
    ui.answer('Move Back');
    await run('neon.setSequenceValue', await at('sch', 'Sequences', 'down'));
    await run('neon.editSequence', { ...tickets, object: { ...tickets.object, name: 'ghost' } });
    ui.error(/Sequence ghost no longer exists/);
    ui.answer('Drop Sequence');
    await run('neon.dropSequence', tickets);
    assert.ok(
      !(await exists(
        `SELECT FROM pg_sequences WHERE schemaname = 'sch' AND sequencename = 'tickets'`,
      )),
    );
  });

  liveTest('manages triggers and row-level security policies', async () => {
    await sql(
      `CREATE FUNCTION sch.stamp() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN RETURN NEW; END'`,
    );
    const orders = await at('sch', 'Tables', 'orders');
    await previews('neon.createTrigger', orders, [
      [{ name: 't', events: [] }, 'Choose at least one event.'],
      [{ name: '' }, 'Enter a trigger name.'],
      [{ name: 't', fn: '' }, 'Enter a trigger function.'],
    ]);
    await submit(
      'neon.createTrigger',
      await at('sch', 'Tables', 'orders', 'Triggers'),
      {
        name: 'orders_stamp',
        events: ['INSERT', 'UPDATE'],
        fn: '["sch","stamp"]',
        when: 'NEW.amount IS NOT NULL',
      },
      /^CREATE TRIGGER "orders_stamp"\nBEFORE INSERT OR UPDATE ON "sch"\."orders"\nFOR EACH ROW\nWHEN \(NEW\.amount IS NOT NULL\)\nEXECUTE FUNCTION "sch"\."stamp"\(\);$/,
    );
    const trigger = await at('sch', 'Tables', 'orders', 'Triggers', 'orders_stamp');
    await run('neon.editTrigger', trigger);
    assert.match(
      editorText(),
      /^CREATE OR REPLACE TRIGGER orders_stamp BEFORE INSERT OR UPDATE ON sch\.orders/,
    );
    await closeEditors();
    ui.answer(undefined);
    await run('neon.disableTrigger', trigger);
    ui.answer('Disable');
    await run('neon.disableTrigger', trigger);
    assert.ok(
      await exists(`SELECT FROM pg_trigger WHERE tgname = 'orders_stamp' AND tgenabled = 'D'`),
    );
    await run(
      'neon.enableTrigger',
      await at('sch', 'Tables', 'orders', 'Triggers', 'orders_stamp'),
    );
    assert.ok(
      await exists(`SELECT FROM pg_trigger WHERE tgname = 'orders_stamp' AND tgenabled = 'O'`),
    );
    ui.answer('Drop Trigger');
    await run('neon.dropTrigger', trigger);

    const { project, branch } = await setup();
    await admin.postgres.databases.create(
      {
        projectId: project.id,
        branchId: branch.id,
        name: 'e2e_trig',
        owner_name: (await setup()).role,
      },
      { waitForReadiness: true },
    );
    const other = await waitFor(
      async () => find('e2e_trig', 'public').catch(() => undefined),
      'the new database',
    );
    await submit('neon.createTable', other, { name: 'plain' });
    const { form: lonely } = await openForm(
      'neon.createTrigger',
      await find('e2e_trig', 'public', 'Tables', 'plain'),
    );
    assert.match(lonely.description ?? '', /no trigger functions yet/);
    await closeEditors();

    const { form: first } = await openForm('neon.createPolicy', orders);
    assert.ok(first.fields.some((f) => f.name === 'enableRls'));
    await closeEditors();
    await submit(
      'neon.createPolicy',
      await at('sch', 'Tables', 'orders', 'Policies'),
      { name: 'own_rows', roles: ['e2e_grantee'], using: 'amount > 0' },
      /^ALTER TABLE "sch"\."orders" ENABLE ROW LEVEL SECURITY;\nCREATE POLICY "own_rows" ON "sch"\."orders"\nAS PERMISSIVE FOR ALL\nTO "e2e_grantee"\nUSING \(amount > 0\);$/,
    );
    const second = await submit(
      'neon.createPolicy',
      orders,
      { name: 'reads', command: 'INSERT', permissive: false, check: 'true' },
      /^CREATE POLICY "reads" ON "sch"\."orders"\nAS RESTRICTIVE FOR INSERT\nTO PUBLIC\nWITH CHECK \(true\);$/,
    );
    assert.ok(!second.fields.some((f) => f.name === 'enableRls'));
    await previews('neon.createPolicy', orders, [[{ name: '' }, 'Enter a policy name.']]);

    const own = await at('sch', 'Tables', 'orders', 'Policies', 'own_rows');
    const edited = await submit(
      'neon.editPolicy',
      own,
      { name: 'own_rows2', roles: [], using: 'amount > 1', check: 'amount > 1' },
      /^ALTER POLICY "own_rows" ON "sch"\."orders"\nTO PUBLIC\nUSING \(amount > 1\)\nWITH CHECK \(amount > 1\);\nALTER POLICY "own_rows" ON "sch"\."orders" RENAME TO "own_rows2";$/,
    );
    assert.deepEqual(edited.values.roles, ['e2e_grantee']);
    const { form: reads } = await openForm(
      'neon.editPolicy',
      await at('sch', 'Tables', 'orders', 'Policies', 'reads'),
    );
    assert.deepEqual(reads.values.roles, []);
    assert.match(reads.description ?? '', /restrictive/);
    await closeEditors();
    await run('neon.editPolicy', detail(own, 'ghost'));
    ui.error(/Policy ghost no longer exists/);
    ui.answer('Drop Policy');
    await run('neon.dropPolicy', await at('sch', 'Tables', 'orders', 'Policies', 'own_rows2'));
    assert.ok(!(await exists(`SELECT FROM pg_policies WHERE policyname = 'own_rows2'`)));
  });

  liveTest('grants and revokes privileges on every kind of object', async () => {
    const { database } = await setup();
    await sql(`CREATE VIEW sch.v AS SELECT 1 AS one; CREATE SEQUENCE sch.s;
      CREATE FUNCTION sch.f() RETURNS int LANGUAGE sql AS 'SELECT 1'`);
    await previews('neon.managePrivileges', await at('sch'), [
      [{ privileges: [] }, 'Choose at least one privilege.'],
      [{ privileges: ['USAGE'], grantee: '' }, 'Enter a role.'],
    ]);
    await grant(
      await find(database),
      { privileges: ['CONNECT'] },
      new RegExp(`^GRANT CONNECT ON DATABASE "${database}" TO "e2e_grantee";$`),
    );
    await grant(
      await at('sch'),
      { privileges: ['USAGE'], grantOption: true },
      /^GRANT USAGE ON SCHEMA "sch" TO "e2e_grantee" WITH GRANT OPTION;$/,
    );
    await grant(
      await at('sch'),
      { action: 'revoke', privileges: ['USAGE'], grantOption: true },
      /^REVOKE GRANT OPTION FOR USAGE ON SCHEMA "sch" FROM "e2e_grantee";$/,
    );
    await grant(
      await at('sch', 'Tables', 'orders'),
      { grantee: 'PUBLIC', privileges: ['SELECT', 'INSERT'] },
      /^GRANT SELECT, INSERT ON TABLE "sch"\."orders" TO PUBLIC;$/,
    );
    await grant(await at('sch', 'Views', 'v'), { privileges: ['SELECT'] }, /ON TABLE "sch"\."v"/);
    await grant(
      await at('sch', 'Sequences', 's'),
      { privileges: ['USAGE'] },
      /ON SEQUENCE "sch"\."s"/,
    );
    await grant(
      await at('sch', 'Functions', 'f()'),
      { action: 'revoke', grantee: 'PUBLIC', privileges: ['EXECUTE'] },
      /^REVOKE EXECUTE ON ROUTINE "sch"\."f"\(\) FROM PUBLIC;$/,
    );
    assert.ok(
      await exists(`SELECT FROM information_schema.usage_privileges WHERE grantee = 'e2e_grantee'`),
    );

    const { form } = await openForm('neon.schemaProperties', await at('sch'));
    const privileges = form.fields.find((f) => f.name === 'grants');
    assert.match(privileges?.kind === 'info' ? privileges.text : '', /e2e_grantee: USAGE/);
    await closeEditors();
  });

  liveTest('drops tables and schemas, with or without dependents', async () => {
    const items = await at('sch', 'Tables', 'items');
    ui.answer(undefined);
    await run('neon.dropTable', items);
    ui.answer('Drop Table');
    await run('neon.dropTable', await at('sch', 'Tables', 'orders'));
    ui.error(/depend/);
    ui.answer('Drop with Dependents');
    await run('neon.dropTable', await at('sch', 'Tables', 'orders'));
    ui.answer('Drop with Dependents');
    await run('neon.dropSchema', await at('sch'));
    assert.ok(!(await exists(`SELECT FROM pg_namespace WHERE nspname = 'sch'`)));
  });
});
