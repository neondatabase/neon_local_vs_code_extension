import { qualified, quoteIdent as q } from './db/connections';
import { NeonError } from './errors';

export const literal = (value: string) => `'${value.replaceAll("'", "''")}'`;
const lines = (...parts: (string | false | undefined)[]) => parts.filter(Boolean).join('\n');
const need = (value: string, what: string) => {
  if (!value.trim()) throw new NeonError(`Enter ${what}.`);
  return value.trim();
};
const idents = (names: string[]) => names.map(q).join(', ');

export const createSchema = (name: string, owner: string) =>
  `CREATE SCHEMA ${q(need(name, 'a schema name'))}${owner ? ` AUTHORIZATION ${q(owner)}` : ''};`;

export function alterSchema(schema: string, name: string, owner: string, oldOwner: string) {
  const sql: string[] = [];
  const newName = need(name, 'a schema name');
  if (owner && owner !== oldOwner) sql.push(`ALTER SCHEMA ${q(schema)} OWNER TO ${q(owner)};`);
  if (newName !== schema) sql.push(`ALTER SCHEMA ${q(schema)} RENAME TO ${q(newName)};`);
  return nothingToDo(sql);
}

function nothingToDo(sql: string[]) {
  if (!sql.length) throw new NeonError('No changes yet.');
  return sql.join('\n');
}

export interface ColumnSpec {
  name: string;
  type: string;
  notNull: boolean;
  default: string;
  primaryKey?: boolean;
  unique?: boolean;
  original?: string;
}

const columnDefinition = (c: ColumnSpec) =>
  [
    q(need(c.name, 'a name for every column')),
    need(c.type, `a type for ${c.name}`),
    c.notNull && 'NOT NULL',
    c.default && `DEFAULT ${c.default}`,
    c.unique && 'UNIQUE',
  ]
    .filter(Boolean)
    .join(' ');

export function createTable(schema: string, name: string, columns: ColumnSpec[]) {
  if (!columns.length) throw new NeonError('Add at least one column.');
  const keys = columns.filter((c) => c.primaryKey).map((c) => c.name);
  const items = [
    ...columns.map(columnDefinition),
    ...(keys.length ? [`PRIMARY KEY (${idents(keys)})`] : []),
  ];
  return `CREATE TABLE ${qualified(schema, need(name, 'a table name'))} (\n  ${items.join(',\n  ')}\n);`;
}

export function alterTable(
  schema: string,
  table: string,
  newName: string,
  before: ColumnSpec[],
  after: ColumnSpec[],
) {
  const t = qualified(schema, table);
  const sql: string[] = [];
  const kept = new Set(after.map((c) => c.original).filter(Boolean));
  for (const old of before) {
    if (!kept.has(old.name)) sql.push(`ALTER TABLE ${t} DROP COLUMN ${q(old.name)};`);
  }
  for (const column of after) {
    const old = before.find((c) => c.name === column.original);
    if (!old) sql.push(`ALTER TABLE ${t} ADD COLUMN ${columnDefinition(column)};`);
    else sql.push(...alterColumn(t, old, column));
  }
  const name = need(newName, 'a table name');
  if (name !== table) sql.push(`ALTER TABLE ${t} RENAME TO ${q(name)};`);
  return nothingToDo(sql);
}

function alterColumn(table: string, old: ColumnSpec, column: ColumnSpec): string[] {
  const sql: string[] = [];
  const name = need(column.name, 'a name for every column');
  const at = `ALTER TABLE ${table} ALTER COLUMN ${q(old.name)}`;
  const type = need(column.type, `a type for ${name}`);
  if (type !== old.type) sql.push(`${at} TYPE ${type} USING ${q(old.name)}::${type};`);
  if (column.default !== old.default) {
    sql.push(column.default ? `${at} SET DEFAULT ${column.default};` : `${at} DROP DEFAULT;`);
  }
  if (column.notNull !== old.notNull)
    sql.push(`${at} ${column.notNull ? 'SET' : 'DROP'} NOT NULL;`);
  if (name !== old.name) {
    sql.push(`ALTER TABLE ${table} RENAME COLUMN ${q(old.name)} TO ${q(name)};`);
  }
  return sql;
}

export const addColumn = (schema: string, table: string, column: ColumnSpec) =>
  `ALTER TABLE ${qualified(schema, table)} ADD COLUMN ${columnDefinition(column)};`;

export const editColumn = (schema: string, table: string, old: ColumnSpec, column: ColumnSpec) =>
  nothingToDo(alterColumn(qualified(schema, table), old, column));

export function createIndex(
  schema: string,
  table: string,
  index: { name: string; columns: string[]; unique: boolean; method: string; where: string },
) {
  if (!index.columns.length) throw new NeonError('Choose at least one column.');
  return [
    `CREATE${index.unique ? ' UNIQUE' : ''} INDEX`,
    index.name ? q(index.name) : '',
    `ON ${qualified(schema, table)}`,
    index.method && index.method !== 'btree' ? `USING ${index.method}` : '',
    `(${idents(index.columns)})`,
    index.where ? `WHERE ${index.where}` : '',
  ]
    .filter(Boolean)
    .join(' ')
    .concat(';');
}

export const createView = (schema: string, name: string, query: string, materialized: boolean) =>
  `CREATE ${materialized ? 'MATERIALIZED VIEW' : 'OR REPLACE VIEW'} ${qualified(schema, need(name, 'a view name'))} AS\n${need(query, 'the view’s query').replace(/;\s*$/, '')};`;

export function createFunction(
  schema: string,
  fn: {
    kind: string;
    name: string;
    args: string;
    returns: string;
    language: string;
    volatility: string;
    body: string;
  },
) {
  const procedure = fn.kind === 'procedure';
  const body = need(fn.body, 'a body');
  let tag = '$fn$';
  while (body.includes(tag)) tag = `$fn${tag.length}$`;
  return lines(
    `CREATE OR REPLACE ${procedure ? 'PROCEDURE' : 'FUNCTION'} ${qualified(schema, need(fn.name, 'a name'))}(${fn.args})`,
    !procedure && `RETURNS ${need(fn.returns, 'a return type')}`,
    `LANGUAGE ${fn.language}`,
    !procedure && fn.volatility !== 'VOLATILE' && fn.volatility,
    `AS ${tag}`,
    body,
    `${tag};`,
  );
}

export function routine(schema: string, signature: string) {
  const open = signature.indexOf('(');
  return `${qualified(schema, signature.slice(0, open))}${signature.slice(open)}`;
}

export interface SequenceSpec {
  increment: string;
  start: string;
  min: string;
  max: string;
  cache: string;
  cycle: boolean;
}

const number = (value: string, what: string) => {
  if (!/^-?\d+$/.test(value)) throw new NeonError(`${what} must be a whole number.`);
  return value;
};

const sequenceOptions = (s: SequenceSpec, alter: boolean) =>
  [
    s.increment && `INCREMENT BY ${number(s.increment, 'Increment')}`,
    s.min ? `MINVALUE ${number(s.min, 'Minimum')}` : alter && 'NO MINVALUE',
    s.max ? `MAXVALUE ${number(s.max, 'Maximum')}` : alter && 'NO MAXVALUE',
    s.start && `START WITH ${number(s.start, 'Start')}`,
    s.cache && `CACHE ${number(s.cache, 'Cache')}`,
    s.cycle ? 'CYCLE' : 'NO CYCLE',
  ]
    .filter(Boolean)
    .join(' ');

export const createSequence = (schema: string, name: string, s: SequenceSpec) =>
  `CREATE SEQUENCE ${qualified(schema, need(name, 'a sequence name'))} ${sequenceOptions(s, false)};`;

export const alterSequence = (schema: string, name: string, s: SequenceSpec) =>
  `ALTER SEQUENCE ${qualified(schema, name)} ${sequenceOptions(s, true)};`;

export function addConstraint(
  schema: string,
  table: string,
  c: { name: string; type: string; columns: string[]; check: string },
) {
  const name = c.name ? `CONSTRAINT ${q(c.name)} ` : '';
  let body: string;
  if (c.type === 'check') body = `CHECK (${need(c.check, 'a check expression')})`;
  else if (!c.columns.length) throw new NeonError('Choose at least one column.');
  else body = `${c.type === 'primary' ? 'PRIMARY KEY' : 'UNIQUE'} (${idents(c.columns)})`;
  return `ALTER TABLE ${qualified(schema, table)} ADD ${name}${body};`;
}

export function addForeignKey(
  schema: string,
  table: string,
  fk: {
    name: string;
    columns: string[];
    references: string;
    referencedColumns: string;
    onDelete: string;
    onUpdate: string;
  },
) {
  if (!fk.columns.length) throw new NeonError('Choose at least one column.');
  const [refSchema = '', refTable = ''] = JSON.parse(
    need(fk.references, 'a referenced table'),
  ) as string[];
  const refColumns = fk.referencedColumns
    .split(',')
    .map((c) => c.trim())
    .filter(Boolean);
  if (refColumns.length && refColumns.length !== fk.columns.length) {
    throw new NeonError('Choose as many referenced columns as columns.');
  }
  return [
    `ALTER TABLE ${qualified(schema, table)} ADD`,
    fk.name ? `CONSTRAINT ${q(fk.name)}` : '',
    `FOREIGN KEY (${idents(fk.columns)}) REFERENCES ${qualified(refSchema, refTable)}`,
    refColumns.length ? `(${idents(refColumns)})` : '',
    fk.onDelete !== 'NO ACTION' ? `ON DELETE ${fk.onDelete}` : '',
    fk.onUpdate !== 'NO ACTION' ? `ON UPDATE ${fk.onUpdate}` : '',
  ]
    .filter(Boolean)
    .join(' ')
    .concat(';');
}

export function createTrigger(
  schema: string,
  table: string,
  t: { name: string; timing: string; events: string[]; level: string; fn: string; when: string },
) {
  if (!t.events.length) throw new NeonError('Choose at least one event.');
  const [fnSchema = '', fnName = ''] = JSON.parse(need(t.fn, 'a trigger function')) as string[];
  return lines(
    `CREATE TRIGGER ${q(need(t.name, 'a trigger name'))}`,
    `${t.timing} ${t.events.join(' OR ')} ON ${qualified(schema, table)}`,
    `FOR EACH ${t.level}`,
    t.when && `WHEN (${t.when})`,
    `EXECUTE FUNCTION ${qualified(fnSchema, fnName)}();`,
  );
}

export interface PolicySpec {
  name: string;
  permissive: boolean;
  command: string;
  roles: string[];
  using: string;
  check: string;
}

const roleList = (roles: string[]) =>
  roles.length ? roles.map((r) => (r === 'PUBLIC' ? r : q(r))).join(', ') : 'PUBLIC';

export function createPolicy(schema: string, table: string, p: PolicySpec, enableRls: boolean) {
  const t = qualified(schema, table);
  return lines(
    enableRls && `ALTER TABLE ${t} ENABLE ROW LEVEL SECURITY;`,
    `CREATE POLICY ${q(need(p.name, 'a policy name'))} ON ${t}`,
    `AS ${p.permissive ? 'PERMISSIVE' : 'RESTRICTIVE'} FOR ${p.command}`,
    `TO ${roleList(p.roles)}`,
    p.using && `USING (${p.using})`,
    p.check && `WITH CHECK (${p.check})`,
  ).concat(';');
}

export function alterPolicy(schema: string, table: string, old: string, p: PolicySpec) {
  const on = `ON ${qualified(schema, table)}`;
  return lines(
    `ALTER POLICY ${q(old)} ${on}`,
    `TO ${roleList(p.roles)}`,
    p.using && `USING (${p.using})`,
    p.check && `WITH CHECK (${p.check})`,
  )
    .concat(';')
    .concat(
      p.name && p.name !== old ? `\nALTER POLICY ${q(old)} ${on} RENAME TO ${q(p.name)};` : '',
    );
}

export function alterRole(
  role: string,
  r: {
    name: string;
    login: boolean;
    createdb: boolean;
    createrole: boolean;
    connectionLimit: string;
    memberOf: string[];
  },
  old: {
    login: boolean;
    createdb: boolean;
    createrole: boolean;
    connectionLimit: string;
    memberOf: string[];
  },
) {
  const sql: string[] = [];
  const attributes = [
    r.login !== old.login && (r.login ? 'LOGIN' : 'NOLOGIN'),
    r.createdb !== old.createdb && (r.createdb ? 'CREATEDB' : 'NOCREATEDB'),
    r.createrole !== old.createrole && (r.createrole ? 'CREATEROLE' : 'NOCREATEROLE'),
    (r.connectionLimit || '-1') !== (old.connectionLimit || '-1') &&
      `CONNECTION LIMIT ${number(r.connectionLimit || '-1', 'Connection limit')}`,
  ].filter(Boolean);
  if (attributes.length) sql.push(`ALTER ROLE ${q(role)} WITH ${attributes.join(' ')};`);
  for (const group of r.memberOf.filter((g) => !old.memberOf.includes(g))) {
    sql.push(`GRANT ${q(group)} TO ${q(role)};`);
  }
  for (const group of old.memberOf.filter((g) => !r.memberOf.includes(g))) {
    sql.push(`REVOKE ${q(group)} FROM ${q(role)};`);
  }
  const name = need(r.name, 'a role name');
  if (name !== role) sql.push(`ALTER ROLE ${q(role)} RENAME TO ${q(name)};`);
  return nothingToDo(sql);
}

export type PrivilegeObject = 'table' | 'view' | 'sequence' | 'function' | 'schema' | 'database';

export const PRIVILEGES: Record<PrivilegeObject, string[]> = {
  table: ['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'],
  view: ['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRIGGER'],
  sequence: ['USAGE', 'SELECT', 'UPDATE'],
  function: ['EXECUTE'],
  schema: ['USAGE', 'CREATE'],
  database: ['CONNECT', 'CREATE', 'TEMPORARY'],
};

export function grantTarget(kind: PrivilegeObject, schema: string, name: string) {
  switch (kind) {
    case 'table':
    case 'view':
      return `TABLE ${qualified(schema, name)}`;
    case 'sequence':
      return `SEQUENCE ${qualified(schema, name)}`;
    case 'function':
      return `ROUTINE ${routine(schema, name)}`;
    case 'schema':
      return `SCHEMA ${q(name)}`;
    case 'database':
      return `DATABASE ${q(name)}`;
  }
}

export function grant(
  target: string,
  g: { action: string; grantee: string; privileges: string[]; grantOption: boolean },
) {
  if (!g.privileges.length) throw new NeonError('Choose at least one privilege.');
  const grantee = need(g.grantee, 'a role');
  const who = grantee === 'PUBLIC' ? grantee : q(grantee);
  const privileges = g.privileges.join(', ');
  return g.action === 'revoke'
    ? `REVOKE ${g.grantOption ? 'GRANT OPTION FOR ' : ''}${privileges} ON ${target} FROM ${who};`
    : `GRANT ${privileges} ON ${target} TO ${who}${g.grantOption ? ' WITH GRANT OPTION' : ''};`;
}
