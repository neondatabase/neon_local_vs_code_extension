import type { Column } from './db/catalog';

export interface Table {
  schema: string;
  name: string;
  columns: Column[];
}

export const ORMS = {
  prisma: { label: 'Prisma', language: 'prisma' },
  drizzle: { label: 'Drizzle', language: 'typescript' },
  typeorm: { label: 'TypeORM', language: 'typescript' },
  sequelize: { label: 'Sequelize', language: 'javascript' },
  django: { label: 'Django', language: 'python' },
} as const;
export type Orm = keyof typeof ORMS;

type Kind =
  | 'string'
  | 'int'
  | 'smallint'
  | 'bigint'
  | 'float'
  | 'decimal'
  | 'boolean'
  | 'date'
  | 'time'
  | 'timestamp'
  | 'timestamptz'
  | 'json'
  | 'uuid'
  | 'bytes'
  | 'other';

interface Type {
  kind: Kind;
  array: boolean;
  args: number[];
  raw: string;
}

export function parseType(raw: string): Type {
  const array = raw.endsWith('[]');
  const base = raw.replace(/\[\]$/, '');
  const args = [...(base.match(/\(([\d,\s]+)\)/)?.[1]?.split(',') ?? [])].map(Number);
  const name = base.replace(/\(.*?\)/, '').trim();
  const kinds: [RegExp, Kind][] = [
    [/^(text|character varying|character|citext|name)$/, 'string'],
    [/^integer$/, 'int'],
    [/^smallint$/, 'smallint'],
    [/^bigint$/, 'bigint'],
    [/^(real|double precision)$/, 'float'],
    [/^(numeric|money)$/, 'decimal'],
    [/^boolean$/, 'boolean'],
    [/^date$/, 'date'],
    [/^time /, 'time'],
    [/^timestamp without time zone$/, 'timestamp'],
    [/^timestamp with time zone$/, 'timestamptz'],
    [/^jsonb?$/, 'json'],
    [/^uuid$/, 'uuid'],
    [/^bytea$/, 'bytes'],
  ];
  const kind = kinds.find(([pattern]) => pattern.test(name))?.[1] ?? 'other';
  return { kind, array, args, raw };
}

const words = (name: string) => name.split(/[^A-Za-z0-9]+|(?<=[a-z0-9])(?=[A-Z])/).filter(Boolean);
export const pascal = (name: string) =>
  words(name)
    .map((w) => w[0]!.toUpperCase() + w.slice(1).toLowerCase())
    .join('') || 'Model';
export const camel = (name: string) => {
  const p = pascal(name);
  return p[0]!.toLowerCase() + p.slice(1);
};

const autoIncrement = (c: Column) => c.identity || (c.default ?? '').startsWith('nextval(');
const keys = (t: Table) => t.columns.filter((c) => c.pk);

export function generate(orm: Orm, tables: Table[]): string {
  switch (orm) {
    case 'prisma':
      return tables.map(prisma).join('\n\n');
    case 'drizzle':
      return drizzle(tables);
    case 'typeorm':
      return typeorm(tables);
    case 'sequelize':
      return sequelize(tables);
    case 'django':
      return django(tables);
  }
}

const PRISMA: Record<Kind, string> = {
  string: 'String',
  int: 'Int',
  smallint: 'Int',
  bigint: 'BigInt',
  float: 'Float',
  decimal: 'Decimal',
  boolean: 'Boolean',
  date: 'DateTime',
  time: 'DateTime',
  timestamp: 'DateTime',
  timestamptz: 'DateTime',
  json: 'Json',
  uuid: 'String',
  bytes: 'Bytes',
  other: 'Unsupported',
};

function prismaNative(type: Type): string | undefined {
  const name = type.raw
    .replace(/\[\]$/, '')
    .replace(/\(.*?\)/, '')
    .trim();
  const args = type.args.join(', ');
  if (name === 'character varying') return args ? `@db.VarChar(${args})` : '@db.VarChar';
  if (name === 'character') return `@db.Char(${args || 1})`;
  if (name === 'citext') return '@db.Citext';
  if (name === 'smallint') return '@db.SmallInt';
  if (name === 'real') return '@db.Real';
  if (name === 'numeric' && args) return `@db.Decimal(${args})`;
  if (name === 'money') return '@db.Money';
  if (name === 'json') return '@db.Json';
  if (type.kind === 'uuid') return '@db.Uuid';
  if (type.kind === 'date') return '@db.Date';
  if (type.kind === 'time') return '@db.Time';
  if (type.kind === 'timestamp') return args ? `@db.Timestamp(${args})` : '@db.Timestamp';
  if (type.kind === 'timestamptz') return args ? `@db.Timestamptz(${args})` : '@db.Timestamptz';
  return undefined;
}

function prismaDefault(c: Column): string | undefined {
  const value = c.default;
  if (autoIncrement(c)) return '@default(autoincrement())';
  if (!value) return undefined;
  if (value === 'now()' || value === 'CURRENT_TIMESTAMP') return '@default(now())';
  if (/^gen_random_uuid\(\)$/.test(value)) return '@default(dbgenerated("gen_random_uuid()"))';
  if (/^-?\d+(\.\d+)?$/.test(value)) return `@default(${value})`;
  if (value === 'true' || value === 'false') return `@default(${value})`;
  const text = /^'((?:[^']|'')*)'::[\w\s".]+$/.exec(value)?.[1];
  if (text !== undefined) return `@default(${JSON.stringify(text.replaceAll("''", "'"))})`;
  return `@default(dbgenerated(${JSON.stringify(value)}))`;
}

function prisma(table: Table): string {
  const single = keys(table).length === 1;
  const fields = table.columns.map((c) => {
    const type = parseType(c.type);
    const name = camel(c.name);
    const base = type.kind === 'other' ? `Unsupported("${c.type}")` : PRISMA[type.kind];
    const attributes = [
      single && c.pk && '@id',
      prismaDefault(c),
      name !== c.name && `@map("${c.name}")`,
      type.kind !== 'other' && prismaNative(type),
    ].filter(Boolean);
    const optional = type.array ? '[]' : c.nullable ? '?' : '';
    return `  ${name} ${base}${optional}${attributes.length ? ` ${attributes.join(' ')}` : ''}`;
  });
  const extra = [
    !single &&
      keys(table).length > 1 &&
      `  @@id([${keys(table)
        .map((c) => camel(c.name))
        .join(', ')}])`,
    `  @@map("${table.name}")`,
    table.schema !== 'public' && `  @@schema("${table.schema}")`,
  ].filter(Boolean);
  return `model ${pascal(table.name)} {\n${fields.join('\n')}\n\n${extra.join('\n')}\n}`;
}

function drizzleColumn(c: Column): [string, string] {
  const type = parseType(c.type);
  const n = `'${c.name}'`;
  const [length, scale] = type.args;
  const builder: Record<Kind, [string, string]> = {
    string: c.type.startsWith('character varying')
      ? ['varchar', `varchar(${n}${length ? `, { length: ${length} }` : ''})`]
      : ['text', `text(${n})`],
    int: ['integer', `integer(${n})`],
    smallint: ['smallint', `smallint(${n})`],
    bigint: ['bigint', `bigint(${n}, { mode: 'number' })`],
    float:
      c.type === 'real' ? ['real', `real(${n})`] : ['doublePrecision', `doublePrecision(${n})`],
    decimal: [
      'numeric',
      `numeric(${n}${length ? `, { precision: ${length}${scale === undefined ? '' : `, scale: ${scale}`} }` : ''})`,
    ],
    boolean: ['boolean', `boolean(${n})`],
    date: ['date', `date(${n})`],
    time: ['time', `time(${n})`],
    timestamp: ['timestamp', `timestamp(${n})`],
    timestamptz: ['timestamp', `timestamp(${n}, { withTimezone: true })`],
    json: c.type === 'json' ? ['json', `json(${n})`] : ['jsonb', `jsonb(${n})`],
    uuid: ['uuid', `uuid(${n})`],
    bytes: ['text', `text(${n}) /* bytea */`],
    other: ['text', `text(${n}) /* ${c.type} */`],
  };
  const [helper, code] = builder[type.kind];
  return [helper, type.array ? `${code}.array()` : code];
}

function drizzle(tables: Table[]): string {
  const helpers = new Set<string>();
  const schemas = new Set(tables.map((t) => t.schema).filter((s) => s !== 'public'));
  const bodies = tables.map((table) => {
    const single = keys(table).length === 1;
    const columns = table.columns.map((c) => {
      const [helper, base] = drizzleColumn(c);
      helpers.add(helper);
      let code = base;
      if (single && c.pk) code += '.primaryKey()';
      if (c.identity) code += '.generatedAlwaysAsIdentity()';
      else if (!c.nullable && !(single && c.pk)) code += '.notNull()';
      if (c.default === 'now()') code += '.defaultNow()';
      else if (/gen_random_uuid\(\)/.test(c.default ?? '')) code += '.defaultRandom()';
      else if (c.default && !autoIncrement(c))
        code += `.default(sql\`${c.default.replaceAll('`', '\\`')}\`)`;
      return `  ${camel(c.name)}: ${code},`;
    });
    const composite =
      keys(table).length > 1
        ? `, (t) => [primaryKey({ columns: [${keys(table)
            .map((c) => `t.${camel(c.name)}`)
            .join(', ')}] })]`
        : '';
    if (composite) helpers.add('primaryKey');
    const make = table.schema === 'public' ? 'pgTable' : `${camel(table.schema)}Schema.table`;
    return `export const ${camel(table.name)} = ${make}('${table.name}', {\n${columns.join('\n')}\n}${composite});`;
  });
  const usesSql = bodies.some((b) => b.includes('sql`'));
  helpers.add(schemas.size ? 'pgSchema' : 'pgTable');
  if (tables.some((t) => t.schema === 'public')) helpers.add('pgTable');
  return [
    `import { ${[...helpers].toSorted().join(', ')} } from 'drizzle-orm/pg-core';`,
    usesSql && `import { sql } from 'drizzle-orm';`,
    '',
    ...[...schemas].map((s) => `export const ${camel(s)}Schema = pgSchema('${s}');\n`),
    bodies.join('\n\n'),
  ]
    .filter((line) => line !== false)
    .join('\n');
}

const TS: Record<Kind, string> = {
  string: 'string',
  int: 'number',
  smallint: 'number',
  bigint: 'string',
  float: 'number',
  decimal: 'string',
  boolean: 'boolean',
  date: 'string',
  time: 'string',
  timestamp: 'Date',
  timestamptz: 'Date',
  json: 'unknown',
  uuid: 'string',
  bytes: 'Buffer',
  other: 'unknown',
};

function typeorm(tables: Table[]): string {
  const classes = tables.map((table) => {
    const single = keys(table).length === 1;
    const fields = table.columns.map((c) => {
      const type = parseType(c.type);
      const options = [
        `name: '${c.name}'`,
        `type: '${c.type.replace(/\[\]$/, '')}'`,
        type.array && 'array: true',
        c.nullable && 'nullable: true',
      ].filter(Boolean);
      const decorator =
        c.pk && autoIncrement(c) && single
          ? `@PrimaryGeneratedColumn(${c.identity ? `'identity', ` : ''}{ name: '${c.name}' })`
          : c.pk
            ? `@PrimaryColumn({ ${options.join(', ')} })`
            : `@Column({ ${options.join(', ')} })`;
      const ts = TS[type.kind] + (type.array ? '[]' : '') + (c.nullable ? ' | null' : '');
      return `  ${decorator}\n  ${camel(c.name)}!: ${ts};`;
    });
    const schema = table.schema === 'public' ? '' : `, schema: '${table.schema}'`;
    return `@Entity({ name: '${table.name}'${schema} })\nexport class ${pascal(table.name)} {\n${fields.join('\n\n')}\n}`;
  });
  return `import { Column, Entity, PrimaryColumn, PrimaryGeneratedColumn } from 'typeorm';\n\n${classes.join('\n\n')}`;
}

const SEQUELIZE: Record<Kind, string> = {
  string: 'STRING',
  int: 'INTEGER',
  smallint: 'SMALLINT',
  bigint: 'BIGINT',
  float: 'DOUBLE',
  decimal: 'DECIMAL',
  boolean: 'BOOLEAN',
  date: 'DATEONLY',
  time: 'TIME',
  timestamp: 'DATE',
  timestamptz: 'DATE',
  json: 'JSONB',
  uuid: 'UUID',
  bytes: 'BLOB',
  other: 'STRING',
};

function sequelize(tables: Table[]): string {
  const models = tables.map((table) => {
    const fields = table.columns.map((c) => {
      const type = parseType(c.type);
      let dataType = `DataTypes.${type.kind === 'string' && !c.type.startsWith('character') ? 'TEXT' : SEQUELIZE[type.kind]}`;
      if (type.kind === 'string' && type.args[0]) dataType += `(${type.args[0]})`;
      if (type.kind === 'decimal' && type.args.length) dataType += `(${type.args.join(', ')})`;
      if (type.array) dataType = `DataTypes.ARRAY(${dataType})`;
      const options = [
        `type: ${dataType}`,
        c.pk && 'primaryKey: true',
        autoIncrement(c) && 'autoIncrement: true',
        !c.nullable && 'allowNull: false',
        c.default === 'now()' && 'defaultValue: DataTypes.NOW',
        /gen_random_uuid\(\)/.test(c.default ?? '') && 'defaultValue: DataTypes.UUIDV4',
        camel(c.name) !== c.name && `field: '${c.name}'`,
      ].filter(Boolean);
      return `    ${camel(c.name)}: { ${options.join(', ')} },`;
    });
    const schema = table.schema === 'public' ? '' : ` schema: '${table.schema}',`;
    return `  sequelize.define(\n    '${pascal(table.name)}',\n    {\n${fields.map((f) => `  ${f}`).join('\n')}\n    },\n    { tableName: '${table.name}',${schema} timestamps: false },\n  );`;
  });
  return `const { DataTypes } = require('sequelize');\n\nmodule.exports = (sequelize) => {\n${models.join('\n\n')}\n};`;
}

function django(tables: Table[]): string {
  const classes = tables.map((table) => {
    const single = keys(table).length === 1;
    const fields = table.columns.map((c) => {
      const type = parseType(c.type);
      const auto = single && c.pk && autoIncrement(c);
      let field: string;
      const args: string[] = [];
      switch (type.kind) {
        case 'string':
          field = type.args[0] ? 'CharField' : 'TextField';
          if (type.args[0]) args.push(`max_length=${type.args[0]}`);
          break;
        case 'int':
          field = auto ? 'AutoField' : 'IntegerField';
          break;
        case 'smallint':
          field = auto ? 'SmallAutoField' : 'SmallIntegerField';
          break;
        case 'bigint':
          field = auto ? 'BigAutoField' : 'BigIntegerField';
          break;
        case 'float':
          field = 'FloatField';
          break;
        case 'decimal':
          field = 'DecimalField';
          args.push(`max_digits=${type.args[0] ?? 65}`, `decimal_places=${type.args[1] ?? 30}`);
          break;
        case 'boolean':
          field = 'BooleanField';
          break;
        case 'date':
          field = 'DateField';
          break;
        case 'time':
          field = 'TimeField';
          break;
        case 'timestamp':
        case 'timestamptz':
          field = 'DateTimeField';
          if (c.default === 'now()') args.push('auto_now_add=True');
          break;
        case 'json':
          field = 'JSONField';
          break;
        case 'uuid':
          field = 'UUIDField';
          break;
        case 'bytes':
          field = 'BinaryField';
          break;
        default:
          field = 'TextField';
          args.push(`db_comment="${c.type}"`);
      }
      if (c.pk && single) args.push('primary_key=True');
      if (c.nullable) args.push('null=True', 'blank=True');
      if (c.name !== c.name.toLowerCase()) args.push(`db_column="${c.name}"`);
      let code = `models.${field}(${args.join(', ')})`;
      if (type.array) code = `ArrayField(${code})`;
      return `    ${c.name.toLowerCase().replace(/[^a-z0-9_]/g, '_')} = ${code}`;
    });
    const dbTable = table.schema === 'public' ? table.name : `${table.schema}"."${table.name}`;
    const meta = [
      `        db_table = '${dbTable}'`,
      '        managed = False',
      !single &&
        keys(table).length > 1 &&
        `        constraints = [models.UniqueConstraint(fields=[${keys(table)
          .map((c) => `"${c.name}"`)
          .join(', ')}], name="${table.name}_pkey")]`,
    ].filter(Boolean);
    return `class ${pascal(table.name)}(models.Model):\n${fields.join('\n')}\n\n    class Meta:\n${meta.join('\n')}`;
  });
  const arrays = tables.some((t) => t.columns.some((c) => c.type.endsWith('[]')));
  return [
    'from django.db import models',
    arrays && 'from django.contrib.postgres.fields import ArrayField',
    '',
    '',
    classes.join('\n\n\n'),
  ]
    .filter((line) => line !== false)
    .join('\n');
}
