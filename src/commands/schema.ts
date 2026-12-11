import * as vscode from 'vscode';
import { loading, type Context } from '../context';
import * as catalog from '../db/catalog';
import { qualified, quoteIdent as q, type DatabaseTarget } from '../db/connections';
import * as ddl from '../ddl';
import { NeonError } from '../errors';
import { flag, list, rows, text } from '../form';
import {
  databaseTarget,
  type DatabaseNode,
  type DetailNode,
  type GroupNode,
  type ObjectNode,
  type SchemaNode,
} from '../tree';
import type { Field, FieldValue, Option, Values } from '../webview/protocol';

const options = (values: string[]): Option[] => values.map((value) => ({ value, label: value }));

const schemaOf = (node: SchemaNode | GroupNode): SchemaNode => {
  if (node.kind === 'schema') return node;
  if (node.parent.kind !== 'schema') throw new NeonError('Choose a schema.');
  return node.parent;
};

const tableOf = (node: ObjectNode | GroupNode): ObjectNode => {
  if (node.kind === 'object') return node;
  if (node.parent.kind !== 'object') throw new NeonError('Choose a table.');
  return node.parent;
};

const columnFields = (withKeys: boolean): Field[] => [
  { kind: 'text', name: 'name', label: 'Name', required: true },
  {
    kind: 'text',
    name: 'type',
    label: 'Type',
    required: true,
    placeholder: 'text, integer, timestamptz, jsonb…',
  },
  { kind: 'checkbox', name: 'notNull', label: 'Not null' },
  {
    kind: 'text',
    name: 'default',
    label: 'Default',
    placeholder: 'An expression, such as now() or 0',
    help: "Quote text values: 'pending'.",
  },
  ...(withKeys ? ([{ kind: 'checkbox', name: 'unique', label: 'Unique' }] as Field[]) : []),
];

const columnSpec = (v: Values | Record<string, FieldValue>): ddl.ColumnSpec => ({
  name: text(v, 'name'),
  type: text(v, 'type'),
  notNull: flag(v, 'notNull'),
  default: text(v, 'default'),
  primaryKey: flag(v, 'primaryKey'),
  unique: flag(v, 'unique'),
  original: text(v, 'original') || undefined,
});

const fromColumn = (c: catalog.Column): ddl.ColumnSpec => ({
  name: c.name,
  type: c.type,
  notNull: !c.nullable,
  default: c.default ?? '',
});

const sequenceFields: Field[] = [
  { kind: 'number', name: 'increment', label: 'Increment by' },
  { kind: 'number', name: 'start', label: 'Start with' },
  { kind: 'number', name: 'min', label: 'Minimum', placeholder: 'Default' },
  { kind: 'number', name: 'max', label: 'Maximum', placeholder: 'Default' },
  {
    kind: 'number',
    name: 'cache',
    label: 'Cache',
    help: 'How many values each session reserves at once.',
  },
  { kind: 'checkbox', name: 'cycle', label: 'Start over after the last value' },
];

const sequenceSpec = (v: Values): ddl.SequenceSpec => ({
  increment: text(v, 'increment'),
  start: text(v, 'start'),
  min: text(v, 'min'),
  max: text(v, 'max'),
  cache: text(v, 'cache'),
  cycle: flag(v, 'cycle'),
});

const askNumber = (title: string, value: string) =>
  vscode.window.showInputBox({
    title,
    value,
    validateInput: (v) => (/^-?\d+$/.test(v.trim()) ? undefined : 'Enter a whole number.'),
  });

const confirm = async (message: string, detail: string, action: string) =>
  (await vscode.window.showWarningMessage(message, { modal: true, detail }, action)) === action;

const behind = (info: { last: string | null; increment: string }, value: string) =>
  info.last !== null &&
  (BigInt(info.increment) < 0n
    ? BigInt(value.trim()) > BigInt(info.last)
    : BigInt(value.trim()) < BigInt(info.last));

const reuses = (name: string, info: { last: string | null }, value: string) =>
  confirm(
    `Move ${name} back to ${value.trim()}?`,
    `It has already handed out ${info.last}, so new rows can get values that are already in use and fail with duplicate key errors.`,
    'Move Back',
  );

const policyFields = (roles: string[], isNew: boolean, rls: boolean): Field[] => [
  { kind: 'text', name: 'name', label: 'Name', required: true },
  ...(isNew
    ? ([
        {
          kind: 'select',
          name: 'command',
          label: 'Applies to',
          options: options(['ALL', 'SELECT', 'INSERT', 'UPDATE', 'DELETE']),
        },
        {
          kind: 'checkbox',
          name: 'permissive',
          label: 'Permissive',
          help: 'Rows pass if any permissive policy allows them. Turn off for a restrictive policy, which every row must also pass.',
        },
      ] as Field[])
    : []),
  {
    kind: 'multi',
    name: 'roles',
    label: 'Roles',
    help: 'None selected means every role (PUBLIC).',
    options: options(roles),
  },
  {
    kind: 'textarea',
    name: 'using',
    label: 'Rows visible when (USING)',
    placeholder: "user_id = current_setting('app.user_id')::bigint",
  },
  {
    kind: 'textarea',
    name: 'check',
    label: 'New rows allowed when (WITH CHECK)',
    placeholder: 'Leave empty to use the USING condition',
  },
  ...(isNew && !rls
    ? ([
        {
          kind: 'checkbox',
          name: 'enableRls',
          label: 'Turn on row-level security for this table',
          help: 'Policies have no effect until it’s on.',
        },
      ] as Field[])
    : []),
];

const policySpec = (v: Values): ddl.PolicySpec => ({
  name: text(v, 'name'),
  permissive: flag(v, 'permissive'),
  command: text(v, 'command'),
  roles: list(v, 'roles'),
  using: text(v, 'using'),
  check: text(v, 'check'),
});

export function registerSchemaCommands(ctx: Context): void {
  const { command, forms, db, sql } = ctx;

  const columnsOf = (target: DatabaseTarget, schema: string, table: string) =>
    loading(`Loading ${table}…`, () => catalog.columns(db, target, schema, table));

  const run = async (target: DatabaseTarget, title: string, statement: string) => {
    await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title },
      () => db.query(target, statement),
    );
    ctx.changed(target);
  };

  const drop = async (
    target: DatabaseTarget,
    what: string,
    name: string,
    statement: string,
    cascade = true,
  ) => {
    const plain = `Drop ${what}`;
    const choice = await vscode.window.showWarningMessage(
      `Drop ${what.toLowerCase()} “${name}”?`,
      {
        modal: true,
        detail: cascade
          ? 'This can’t be undone. Dropping with dependents also drops every object that depends on it, such as views and foreign keys.'
          : 'This can’t be undone.',
      },
      plain,
      ...(cascade ? ['Drop with Dependents'] : []),
    );
    if (!choice) return;
    await run(target, `Dropping ${name}…`, `${statement}${choice === plain ? '' : ' CASCADE'}`);
  };

  command('neon.createSchema', async (node: DatabaseNode) => {
    const target = databaseTarget(node);
    const roles = await loading(`Loading ${target.database}…`, () => catalog.roles(db, target));
    forms.show({
      title: `New Schema in ${target.database}`,
      target,
      fields: [
        { kind: 'text', name: 'name', label: 'Name', required: true },
        { kind: 'select', name: 'owner', label: 'Owner', options: options(roles) },
      ],
      values: { owner: target.role },
      submitLabel: 'Create Schema',
      sql: (v) => ddl.createSchema(text(v, 'name'), text(v, 'owner')),
      done: (v) => `Created schema ${text(v, 'name')}`,
    });
  });

  command('neon.editSchema', async ({ target, schema }: SchemaNode) => {
    const [roles, owner] = await loading(`Loading ${schema}…`, () =>
      Promise.all([catalog.roles(db, target), catalog.schemaOwner(db, target, schema)]),
    );
    forms.show({
      title: `Edit Schema ${schema}`,
      target,
      fields: [
        { kind: 'text', name: 'name', label: 'Name', required: true },
        { kind: 'select', name: 'owner', label: 'Owner', options: options(roles) },
      ],
      values: { name: schema, owner },
      submitLabel: 'Save',
      sql: (v) => ddl.alterSchema(schema, text(v, 'name'), text(v, 'owner'), owner),
      done: () => `Updated schema ${schema}`,
    });
  });

  command('neon.dropSchema', ({ target, schema }: SchemaNode) =>
    drop(target, 'Schema', schema, `DROP SCHEMA ${q(schema)}`),
  );

  command('neon.schemaProperties', async ({ target, schema }: SchemaNode) => {
    const [owner, objects, grants] = await loading(`Loading ${schema}…`, () =>
      Promise.all([
        catalog.schemaOwner(db, target, schema),
        catalog.objects(db, target, schema),
        catalog.grants(db, target, 'schema', '', schema),
      ]),
    );
    const count = (kind: catalog.ObjectKind) => objects.filter((o) => o.kind === kind).length;
    forms.show({
      title: `Schema ${schema}`,
      fields: [
        { kind: 'info', name: 'owner', label: 'Owner', text: owner },
        {
          kind: 'info',
          name: 'database',
          label: 'Database',
          text: `${target.branchName} / ${target.database}`,
        },
        {
          kind: 'info',
          name: 'objects',
          label: 'Objects',
          text: `${count('table')} tables, ${count('view')} views, ${count('function')} functions, ${count('sequence')} sequences`,
        },
        { kind: 'info', name: 'grants', label: 'Privileges', text: describeGrants(grants) },
      ],
    });
  });

  command('neon.createTable', (from: SchemaNode | GroupNode) => {
    const { target, schema } = schemaOf(from);
    forms.show({
      title: `New Table in ${schema}`,
      target,
      fields: [
        { kind: 'text', name: 'name', label: 'Name', required: true },
        {
          kind: 'rows',
          name: 'columns',
          label: 'Columns',
          addLabel: 'Add Column',
          fields: [
            ...(columnFields(true) as Extract<Field, { kind: 'text' | 'checkbox' }>[]),
            { kind: 'checkbox', name: 'primaryKey', label: 'Primary key' },
          ],
        },
      ],
      values: {
        columns: [
          {
            name: 'id',
            type: 'bigint GENERATED ALWAYS AS IDENTITY',
            notNull: false,
            default: '',
            unique: false,
            primaryKey: true,
          },
          {
            name: 'created_at',
            type: 'timestamptz',
            notNull: true,
            default: 'now()',
            unique: false,
            primaryKey: false,
          },
        ],
      },
      submitLabel: 'Create Table',
      sql: (v) => ddl.createTable(schema, text(v, 'name'), rows(v, 'columns').map(columnSpec)),
      done: (v) => `Created table ${text(v, 'name')}`,
    });
  });

  command('neon.editTable', async ({ target, schema, object }: ObjectNode) => {
    const before = (await columnsOf(target, schema, object.name)).map(fromColumn);
    forms.show({
      title: `Edit Table ${object.name}`,
      description:
        'Change the table’s name and columns. Indexes, constraints, triggers, and policies have their own actions in the tree.',
      target,
      fields: [
        { kind: 'text', name: 'name', label: 'Name', required: true },
        {
          kind: 'rows',
          name: 'columns',
          label: 'Columns',
          addLabel: 'Add Column',
          fields: columnFields(false) as Extract<Field, { kind: 'text' | 'checkbox' }>[],
        },
      ],
      values: {
        name: object.name,
        columns: before.map((c) => ({ ...c, original: c.name })),
      },
      submitLabel: 'Save Changes',
      sql: (v) =>
        ddl.alterTable(
          schema,
          object.name,
          text(v, 'name'),
          before,
          rows(v, 'columns').map(columnSpec),
        ),
      done: () => `Updated table ${object.name}`,
    });
  });

  command('neon.truncateTable', async ({ target, schema, object }: ObjectNode) => {
    const choice = await vscode.window.showWarningMessage(
      `Delete every row in “${object.name}”?`,
      {
        modal: true,
        detail:
          'This can’t be undone. Resetting identity also restarts the table’s identity and serial columns.',
      },
      'Truncate',
      'Truncate and Reset Identity',
    );
    if (!choice) return;
    const restart = choice === 'Truncate' ? '' : ' RESTART IDENTITY';
    await run(
      target,
      `Truncating ${object.name}…`,
      `TRUNCATE ${qualified(schema, object.name)}${restart}`,
    );
  });

  command('neon.dropTable', ({ target, schema, object }: ObjectNode) =>
    drop(target, 'Table', object.name, `DROP TABLE ${qualified(schema, object.name)}`),
  );

  command('neon.addColumn', ({ target, schema, object }: ObjectNode) =>
    forms.show({
      title: `Add Column to ${object.name}`,
      target,
      fields: columnFields(true),
      submitLabel: 'Add Column',
      sql: (v) => ddl.addColumn(schema, object.name, columnSpec(v)),
      done: (v) => `Added column ${text(v, 'name')}`,
    }),
  );

  command('neon.editColumn', async ({ parent: { target, schema, object }, detail }: DetailNode) => {
    const column = (await columnsOf(target, schema, object.name)).find(
      (c) => c.name === detail.name,
    );
    if (!column) throw new NeonError(`Column ${detail.name} no longer exists.`);
    const old = fromColumn(column);
    forms.show({
      title: `Edit Column ${object.name}.${column.name}`,
      description: 'Changing the type converts existing values with a cast.',
      target,
      fields: columnFields(false),
      values: { ...old },
      submitLabel: 'Save',
      sql: (v) => ddl.editColumn(schema, object.name, old, columnSpec(v)),
      done: () => `Updated column ${column.name}`,
    });
  });

  command('neon.dropColumn', ({ parent: { target, schema, object }, detail }: DetailNode) =>
    drop(
      target,
      'Column',
      `${object.name}.${detail.name}`,
      `ALTER TABLE ${qualified(schema, object.name)} DROP COLUMN ${q(detail.name)}`,
    ),
  );

  command('neon.createIndex', async (from: ObjectNode | GroupNode) => {
    const { target, schema, object } = tableOf(from);
    const columns = await columnsOf(target, schema, object.name);
    forms.show({
      title: `New Index on ${object.name}`,
      target,
      fields: [
        {
          kind: 'text',
          name: 'name',
          label: 'Name',
          placeholder: 'Leave empty for a generated name',
        },
        {
          kind: 'multi',
          name: 'columns',
          label: 'Columns',
          options: options(columns.map((c) => c.name)),
        },
        { kind: 'checkbox', name: 'unique', label: 'Unique' },
        {
          kind: 'select',
          name: 'method',
          label: 'Method',
          options: [
            { value: 'btree', label: 'B-tree (equality and ranges)' },
            { value: 'hash', label: 'Hash (equality only)' },
            { value: 'gin', label: 'GIN (jsonb, arrays, full-text search)' },
            { value: 'gist', label: 'GiST (geometric and range types)' },
            { value: 'brin', label: 'BRIN (very large, naturally ordered tables)' },
          ],
        },
        {
          kind: 'text',
          name: 'where',
          label: 'Only rows where',
          placeholder: 'Optional condition for a partial index, such as deleted_at IS NULL',
        },
      ],
      values: { method: 'btree' },
      submitLabel: 'Create Index',
      sql: (v) =>
        ddl.createIndex(schema, object.name, {
          name: text(v, 'name'),
          columns: list(v, 'columns'),
          unique: flag(v, 'unique'),
          method: text(v, 'method'),
          where: text(v, 'where'),
        }),
      done: () => `Created an index on ${object.name}`,
    });
  });

  command('neon.reindex', async ({ parent: { target, schema, object }, detail }: DetailNode) => {
    const ok = await confirm(
      `Rebuild index “${detail.name}”?`,
      `Writes to ${object.name} wait until the rebuild finishes, which can take a while on a large table.`,
      'Rebuild',
    );
    if (!ok) return;
    await run(
      target,
      `Rebuilding ${detail.name}…`,
      `REINDEX INDEX ${qualified(schema, detail.name)}`,
    );
  });

  command('neon.dropIndex', ({ parent: { target, schema }, detail }: DetailNode) =>
    drop(target, 'Index', detail.name, `DROP INDEX ${qualified(schema, detail.name)}`, false),
  );

  command('neon.createView', (from: SchemaNode | GroupNode) => {
    const { target, schema } = schemaOf(from);
    forms.show({
      title: `New View in ${schema}`,
      target,
      fields: [
        { kind: 'text', name: 'name', label: 'Name', required: true },
        {
          kind: 'checkbox',
          name: 'materialized',
          label: 'Materialized',
          help: 'Stores the results, which you refresh on demand. Faster to read; can be stale.',
        },
        {
          kind: 'textarea',
          name: 'query',
          label: 'Query',
          required: true,
          placeholder: 'SELECT …',
        },
      ],
      submitLabel: 'Create View',
      sql: (v) =>
        ddl.createView(schema, text(v, 'name'), text(v, 'query'), flag(v, 'materialized')),
      done: (v) => `Created view ${text(v, 'name')}`,
    });
  });

  command('neon.editView', async ({ target, schema, object }: ObjectNode) => {
    const definition = (
      await loading(`Loading ${object.name}…`, () =>
        catalog.viewDefinition(db, target, schema, object.name),
      )
    ).trim();
    const name = qualified(schema, object.name);
    await sql.open(
      target,
      object.detail === 'materialized'
        ? `-- Materialized views can't be replaced in place: this drops and recreates it, with its indexes.\nDROP MATERIALIZED VIEW ${name};\nCREATE MATERIALIZED VIEW ${name} AS\n${definition}\n`
        : `CREATE OR REPLACE VIEW ${name} AS\n${definition}\n`,
    );
  });

  command('neon.refreshMaterializedView', async ({ target, schema, object }: ObjectNode) => {
    const ok = await confirm(
      `Refresh “${object.name}”?`,
      'Its query runs again and replaces the stored rows. Reads of the view wait until it finishes.',
      'Refresh',
    );
    if (!ok) return;
    await run(
      target,
      `Refreshing ${object.name}…`,
      `REFRESH MATERIALIZED VIEW ${qualified(schema, object.name)}`,
    );
  });

  command('neon.dropView', ({ target, schema, object }: ObjectNode) => {
    const kind = object.detail === 'materialized' ? 'MATERIALIZED VIEW' : 'VIEW';
    return drop(target, 'View', object.name, `DROP ${kind} ${qualified(schema, object.name)}`);
  });

  command('neon.createFunction', (from: SchemaNode | GroupNode) => {
    const { target, schema } = schemaOf(from);
    forms.show({
      title: `New Function in ${schema}`,
      target,
      fields: [
        {
          kind: 'select',
          name: 'kind',
          label: 'Kind',
          options: [
            { value: 'function', label: 'Function (returns a value)' },
            { value: 'procedure', label: 'Procedure (called with CALL; can commit)' },
          ],
        },
        { kind: 'text', name: 'name', label: 'Name', required: true },
        {
          kind: 'text',
          name: 'args',
          label: 'Arguments',
          placeholder: 'user_id bigint, active boolean DEFAULT true',
        },
        {
          kind: 'text',
          name: 'returns',
          label: 'Returns',
          required: true,
          placeholder: 'integer, SETOF users, TABLE (id bigint, name text), trigger…',
          when: { field: 'kind', is: ['function'] },
        },
        {
          kind: 'select',
          name: 'language',
          label: 'Language',
          options: options(['plpgsql', 'sql']),
        },
        {
          kind: 'select',
          name: 'volatility',
          label: 'Volatility',
          help: 'STABLE and IMMUTABLE let Postgres optimize calls; use them only when they’re true.',
          options: options(['VOLATILE', 'STABLE', 'IMMUTABLE']),
          when: { field: 'kind', is: ['function'] },
        },
        { kind: 'textarea', name: 'body', label: 'Body', required: true },
      ],
      values: {
        kind: 'function',
        language: 'plpgsql',
        volatility: 'VOLATILE',
        body: 'BEGIN\n  \nEND;',
      },
      submitLabel: 'Create',
      sql: (v) =>
        ddl.createFunction(schema, {
          kind: text(v, 'kind'),
          name: text(v, 'name'),
          args: text(v, 'args'),
          returns: text(v, 'returns'),
          language: text(v, 'language'),
          volatility: text(v, 'volatility'),
          body: text(v, 'body'),
        }),
      done: (v) => `Created ${text(v, 'name')}`,
    });
  });

  command('neon.editFunction', async ({ target, schema, object }: ObjectNode) => {
    const definition = await loading(`Loading ${object.name}…`, () =>
      catalog.functionDefinition(db, target, schema, object.name),
    );
    if (!definition) throw new NeonError(`${object.name} no longer exists.`);
    await sql.open(target, `${definition.trim()};\n`);
  });

  command('neon.dropFunction', ({ target, schema, object }: ObjectNode) =>
    drop(target, 'Function', object.name, `DROP ROUTINE ${ddl.routine(schema, object.name)}`),
  );

  command('neon.createSequence', (from: SchemaNode | GroupNode) => {
    const { target, schema } = schemaOf(from);
    forms.show({
      title: `New Sequence in ${schema}`,
      target,
      fields: [{ kind: 'text', name: 'name', label: 'Name', required: true }, ...sequenceFields],
      values: { increment: '1', start: '1', cache: '1' },
      submitLabel: 'Create Sequence',
      sql: (v) => ddl.createSequence(schema, text(v, 'name'), sequenceSpec(v)),
      done: (v) => `Created sequence ${text(v, 'name')}`,
    });
  });

  const sequence = async ({ target, schema, object }: ObjectNode) => {
    const info = await loading(`Loading ${object.name}…`, () =>
      catalog.sequenceInfo(db, target, schema, object.name),
    );
    if (!info) throw new NeonError(`Sequence ${object.name} no longer exists.`);
    return info;
  };

  command('neon.editSequence', async (node: ObjectNode) => {
    const { target, schema, object } = node;
    const info = await sequence(node);
    forms.show({
      title: `Edit Sequence ${object.name}`,
      description: info.last === null ? 'Not used yet.' : `Last value: ${info.last}`,
      target,
      fields: sequenceFields,
      values: { ...info, last: info.last ?? '' },
      submitLabel: 'Save',
      sql: (v) => ddl.alterSequence(schema, object.name, sequenceSpec(v)),
      done: () => `Updated sequence ${object.name}`,
    });
  });

  command('neon.restartSequence', async (node: ObjectNode) => {
    const { target, schema, object } = node;
    const info = await sequence(node);
    const value = await askNumber(`Restart ${object.name} at`, info.start);
    if (value === undefined) return;
    if (behind(info, value) && !(await reuses(object.name, info, value))) return;
    await run(
      target,
      `Restarting ${object.name}…`,
      `ALTER SEQUENCE ${qualified(schema, object.name)} RESTART WITH ${value.trim()}`,
    );
  });

  command('neon.setSequenceValue', async (node: ObjectNode) => {
    const { target, schema, object } = node;
    const info = await sequence(node);
    const value = await askNumber(
      `Set the current value of ${object.name}`,
      info.last ?? info.start,
    );
    if (value === undefined) return;
    if (behind(info, value) && !(await reuses(object.name, info, value))) return;
    await loading(`Setting ${object.name}…`, () =>
      db.query(target, 'SELECT setval($1::regclass, $2)', [
        qualified(schema, object.name),
        value.trim(),
      ]),
    );
    vscode.window.setStatusBarMessage(
      `$(check) ${object.name} is now ${value.trim()}; the next value follows it`,
      4000,
    );
  });

  command('neon.dropSequence', ({ target, schema, object }: ObjectNode) =>
    drop(target, 'Sequence', object.name, `DROP SEQUENCE ${qualified(schema, object.name)}`),
  );

  command('neon.createConstraint', async (from: ObjectNode | GroupNode) => {
    const { target, schema, object } = tableOf(from);
    const columns = await columnsOf(target, schema, object.name);
    forms.show({
      title: `New Constraint on ${object.name}`,
      target,
      fields: [
        {
          kind: 'select',
          name: 'type',
          label: 'Type',
          options: [
            { value: 'unique', label: 'Unique' },
            { value: 'check', label: 'Check' },
            { value: 'primary', label: 'Primary key' },
          ],
        },
        {
          kind: 'text',
          name: 'name',
          label: 'Name',
          placeholder: 'Leave empty for a generated name',
        },
        {
          kind: 'multi',
          name: 'columns',
          label: 'Columns',
          options: options(columns.map((c) => c.name)),
          when: { field: 'type', is: ['unique', 'primary'] },
        },
        {
          kind: 'text',
          name: 'check',
          label: 'Every row must satisfy',
          placeholder: 'price >= 0',
          when: { field: 'type', is: ['check'] },
        },
      ],
      values: { type: 'unique' },
      submitLabel: 'Add Constraint',
      sql: (v) =>
        ddl.addConstraint(schema, object.name, {
          name: text(v, 'name'),
          type: text(v, 'type'),
          columns: list(v, 'columns'),
          check: text(v, 'check'),
        }),
      done: () => `Added a constraint to ${object.name}`,
    });
  });

  const actions = options(['NO ACTION', 'CASCADE', 'SET NULL', 'SET DEFAULT', 'RESTRICT']);
  command('neon.createForeignKey', async (from: ObjectNode | GroupNode) => {
    const { target, schema, object } = tableOf(from);
    const [columns, tables] = await loading(`Loading ${object.name}…`, () =>
      Promise.all([catalog.columns(db, target, schema, object.name), catalog.tables(db, target)]),
    );
    forms.show({
      title: `New Foreign Key on ${object.name}`,
      target,
      fields: [
        {
          kind: 'text',
          name: 'name',
          label: 'Name',
          placeholder: 'Leave empty for a generated name',
        },
        {
          kind: 'multi',
          name: 'columns',
          label: 'Columns',
          options: options(columns.map((c) => c.name)),
        },
        {
          kind: 'select',
          name: 'references',
          label: 'References table',
          options: tables.map(([s, t]) => ({
            value: JSON.stringify([s, t]),
            label: s === 'public' ? t : `${s}.${t}`,
          })),
        },
        {
          kind: 'text',
          name: 'referencedColumns',
          label: 'Referenced columns',
          placeholder: 'Leave empty to use its primary key, or list columns: id, version',
        },
        {
          kind: 'select',
          name: 'onDelete',
          label: 'When the referenced row is deleted',
          options: actions,
        },
        {
          kind: 'select',
          name: 'onUpdate',
          label: 'When the referenced key changes',
          options: actions,
        },
      ],
      values: {
        references: JSON.stringify(tables[0] ?? []),
        onDelete: 'NO ACTION',
        onUpdate: 'NO ACTION',
      },
      submitLabel: 'Add Foreign Key',
      sql: (v) =>
        ddl.addForeignKey(schema, object.name, {
          name: text(v, 'name'),
          columns: list(v, 'columns'),
          references: text(v, 'references'),
          referencedColumns: text(v, 'referencedColumns'),
          onDelete: text(v, 'onDelete'),
          onUpdate: text(v, 'onUpdate'),
        }),
      done: () => `Added a foreign key to ${object.name}`,
    });
  });

  command('neon.editConstraint', ({ parent: { target, schema, object }, detail }: DetailNode) => {
    const table = qualified(schema, object.name);
    return sql.open(
      target,
      `-- Edit the definition, then run. Both statements run in one transaction.\nALTER TABLE ${table} DROP CONSTRAINT ${q(detail.name)};\nALTER TABLE ${table} ADD CONSTRAINT ${q(detail.name)} ${detail.detail};\n`,
    );
  });

  command('neon.dropConstraint', ({ parent: { target, schema, object }, detail }: DetailNode) =>
    drop(
      target,
      'Constraint',
      detail.name,
      `ALTER TABLE ${qualified(schema, object.name)} DROP CONSTRAINT ${q(detail.name)}`,
    ),
  );

  command('neon.showProperties', ({ parent, detail }: DetailNode) =>
    forms.show({
      title: detail.name,
      fields: [
        { kind: 'info', name: 'on', label: 'On', text: `${parent.schema}.${parent.object.name}` },
        {
          kind: 'info',
          name: 'kind',
          label: 'Kind',
          text: detail.kind.replace('.disabled', ' (disabled)'),
        },
        { kind: 'info', name: 'definition', label: 'Definition', text: detail.detail },
      ],
    }),
  );

  command('neon.createTrigger', async (from: ObjectNode | GroupNode) => {
    const { target, schema, object } = tableOf(from);
    const functions = await loading(`Loading ${target.database}…`, () =>
      catalog.triggerFunctions(db, target),
    );
    forms.show({
      title: `New Trigger on ${object.name}`,
      description: functions.length
        ? undefined
        : 'This database has no trigger functions yet. Create a function that RETURNS trigger first.',
      target,
      fields: [
        { kind: 'text', name: 'name', label: 'Name', required: true },
        {
          kind: 'select',
          name: 'timing',
          label: 'When',
          options: options(['BEFORE', 'AFTER', 'INSTEAD OF']),
        },
        {
          kind: 'multi',
          name: 'events',
          label: 'Events',
          options: options(['INSERT', 'UPDATE', 'DELETE', 'TRUNCATE']),
        },
        {
          kind: 'select',
          name: 'level',
          label: 'Run once for each',
          options: [
            { value: 'ROW', label: 'Row' },
            { value: 'STATEMENT', label: 'Statement' },
          ],
        },
        {
          kind: 'select',
          name: 'fn',
          label: 'Function',
          options: functions.map(([s, f]) => ({
            value: JSON.stringify([s, f]),
            label: `${s}.${f}`,
          })),
        },
        {
          kind: 'text',
          name: 'when',
          label: 'Only when',
          placeholder: 'Optional, such as NEW.status IS DISTINCT FROM OLD.status',
        },
      ],
      values: {
        timing: 'BEFORE',
        events: ['INSERT'],
        level: 'ROW',
        fn: JSON.stringify(functions[0] ?? ''),
      },
      submitLabel: 'Create Trigger',
      sql: (v) =>
        ddl.createTrigger(schema, object.name, {
          name: text(v, 'name'),
          timing: text(v, 'timing'),
          events: list(v, 'events'),
          level: text(v, 'level'),
          fn: text(v, 'fn'),
          when: text(v, 'when'),
        }),
      done: (v) => `Created trigger ${text(v, 'name')}`,
    });
  });

  command('neon.editTrigger', ({ parent: { target }, detail }: DetailNode) =>
    sql.open(target, `${detail.detail.replace(/^CREATE TRIGGER/, 'CREATE OR REPLACE TRIGGER')};\n`),
  );

  const toggleTrigger =
    (enable: boolean) =>
    async ({ parent: { target, schema, object }, detail }: DetailNode) => {
      const ok =
        enable ||
        (await confirm(
          `Disable trigger “${detail.name}”?`,
          `Changes to ${object.name} stop running it until you enable it again, so anything it keeps in sync can fall behind.`,
          'Disable',
        ));
      if (!ok) return;
      await run(
        target,
        `${enable ? 'Enabling' : 'Disabling'} ${detail.name}…`,
        `ALTER TABLE ${qualified(schema, object.name)} ${enable ? 'ENABLE' : 'DISABLE'} TRIGGER ${q(detail.name)}`,
      );
    };
  command('neon.enableTrigger', toggleTrigger(true));
  command('neon.disableTrigger', toggleTrigger(false));

  command('neon.dropTrigger', ({ parent: { target, schema, object }, detail }: DetailNode) =>
    drop(
      target,
      'Trigger',
      detail.name,
      `DROP TRIGGER ${q(detail.name)} ON ${qualified(schema, object.name)}`,
      false,
    ),
  );

  command('neon.createPolicy', async (from: ObjectNode | GroupNode) => {
    const { target, schema, object } = tableOf(from);
    const [roles, rls] = await loading(`Loading ${object.name}…`, () =>
      Promise.all([catalog.roles(db, target), catalog.rlsEnabled(db, target, schema, object.name)]),
    );
    forms.show({
      title: `New Policy on ${object.name}`,
      target,
      fields: policyFields(roles, true, rls),
      values: { command: 'ALL', permissive: true, enableRls: !rls },
      submitLabel: 'Create Policy',
      sql: (v) => ddl.createPolicy(schema, object.name, policySpec(v), flag(v, 'enableRls')),
      done: (v) => `Created policy ${text(v, 'name')}`,
    });
  });

  command('neon.editPolicy', async ({ parent: { target, schema, object }, detail }: DetailNode) => {
    const [roles, info] = await loading(`Loading ${detail.name}…`, () =>
      Promise.all([
        catalog.roles(db, target),
        catalog.policyInfo(db, target, schema, object.name, detail.name),
      ]),
    );
    if (!info) throw new NeonError(`Policy ${detail.name} no longer exists.`);
    forms.show({
      title: `Edit Policy ${detail.name}`,
      description: `Applies to ${info.command} as a ${info.permissive ? 'permissive' : 'restrictive'} policy. To change that, drop it and create a new one.`,
      target,
      fields: policyFields(roles, false, true),
      values: {
        name: detail.name,
        roles: info.roles.filter((r) => r !== 'public'),
        using: info.using ?? '',
        check: info.check ?? '',
      },
      submitLabel: 'Save',
      sql: (v) => ddl.alterPolicy(schema, object.name, detail.name, policySpec(v)),
      done: () => `Updated policy ${detail.name}`,
    });
  });

  command('neon.dropPolicy', ({ parent: { target, schema, object }, detail }: DetailNode) =>
    drop(
      target,
      'Policy',
      detail.name,
      `DROP POLICY ${q(detail.name)} ON ${qualified(schema, object.name)}`,
      false,
    ),
  );

  command('neon.managePrivileges', async (node: DatabaseNode | SchemaNode | ObjectNode) => {
    const [target, kind, schema, name] =
      node.kind === 'database'
        ? [databaseTarget(node), 'database' as const, '', node.database.name]
        : node.kind === 'schema'
          ? [node.target, 'schema' as const, '', node.schema]
          : [node.target, node.object.kind, node.schema, node.object.name];
    const aclKind =
      kind === 'database' || kind === 'schema' || kind === 'function' ? kind : 'relation';
    const [roles, current] = await loading(`Loading ${name}…`, () =>
      Promise.all([catalog.roles(db, target), catalog.grants(db, target, aclKind, schema, name)]),
    );
    const on = ddl.grantTarget(kind, schema, name);
    forms.show({
      title: `Privileges on ${name}`,
      target,
      fields: [
        {
          kind: 'info',
          name: 'current',
          label: 'Current privileges',
          text: describeGrants(current),
        },
        {
          kind: 'select',
          name: 'action',
          label: 'Change',
          options: [
            { value: 'grant', label: 'Grant privileges' },
            { value: 'revoke', label: 'Revoke privileges' },
          ],
        },
        { kind: 'select', name: 'grantee', label: 'Role', options: options([...roles, 'PUBLIC']) },
        {
          kind: 'multi',
          name: 'privileges',
          label: 'Privileges',
          options: options(ddl.PRIVILEGES[kind]),
        },
        {
          kind: 'checkbox',
          name: 'grantOption',
          label: 'With grant option',
          help: 'Lets the role grant these privileges to others. When revoking, removes only that ability.',
        },
      ],
      values: { action: 'grant', grantee: roles[0] ?? 'PUBLIC' },
      submitLabel: 'Apply',
      sql: (v) =>
        ddl.grant(on, {
          action: text(v, 'action'),
          grantee: text(v, 'grantee'),
          privileges: list(v, 'privileges'),
          grantOption: flag(v, 'grantOption'),
        }),
      done: () => `Updated privileges on ${name}`,
    });
  });
}

function describeGrants(grants: catalog.Grant[]): string {
  if (!grants.length) return 'Only the owner (no explicit grants).';
  const byRole = Map.groupBy(grants, (g) => g.grantee);
  return [...byRole]
    .map(
      ([role, granted]) =>
        `${role}: ${granted.map((g) => g.privilege + (g.grantable ? ' (grantable)' : '')).join(', ')}`,
    )
    .join('\n');
}
