import * as assert from 'node:assert/strict';
import * as vscode from 'vscode';
import {
  closeEditors,
  find,
  liveSuite,
  liveTest,
  run,
  setup,
  sql,
  ui,
  workspaceFile,
  writeWorkspaceFile,
} from './harness';

const node = async (...path: string[]) => find((await setup()).database, ...path);
const read = async (name: string) =>
  new TextDecoder().decode(await vscode.workspace.fs.readFile(workspaceFile(name)));
const rows = async () =>
  (await sql('SELECT id, name, score FROM dat_s.imp ORDER BY id')).map((r) => [
    r.id,
    r.name,
    r.score,
  ]);

async function importFile(
  name: string,
  text: string,
  confirm: 'Import' | 'cancel' | 'none' = 'Import',
) {
  await writeWorkspaceFile(name, text);
  ui.openFile(workspaceFile(name));
  if (confirm !== 'none') ui.answer(confirm === 'Import' ? confirm : undefined);
  await run('neon.importData', await node('dat_s', 'Tables', 'imp'));
}

async function exportAs(format: string, table: string, open?: string) {
  ui.pick(format);
  ui.saveFile(workspaceFile(`${table}.${format.toLowerCase()}`));
  ui.answer(open);
  await run('neon.exportData', await node('dat_s', 'Tables', table));
  return read(`${table}.${format.toLowerCase()}`);
}

async function models(orm: string, ...path: string[]) {
  ui.pick(orm);
  await run('neon.generateModels', await node(...path));
  const document = vscode.window.activeTextEditor!.document;
  const text = document.getText();
  await closeEditors();
  return { text, language: document.languageId };
}

liveSuite('Import, export and models', () => {
  suiteSetup(async () => {
    await sql(`DROP SCHEMA IF EXISTS dat_s CASCADE; DROP SCHEMA IF EXISTS mdl CASCADE;
      DROP SCHEMA IF EXISTS mdl_empty; DROP TABLE IF EXISTS public.model_all;
      CREATE SCHEMA dat_s; CREATE SCHEMA mdl; CREATE SCHEMA mdl_empty;
      CREATE TABLE dat_s.imp (id int PRIMARY KEY, name text, score int);
      CREATE TABLE dat_s.empty (id int);
      CREATE TABLE dat_s.nocols ();
      CREATE TABLE dat_s.gen (id int GENERATED ALWAYS AS IDENTITY, name text,
        twice int GENERATED ALWAYS AS (id * 2) STORED);
      CREATE EXTENSION IF NOT EXISTS citext;
      CREATE TABLE public.model_all (
        id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
        "createdAt" timestamptz NOT NULL DEFAULT now(),
        user_name varchar(40) DEFAULT 'it''s'::character varying,
        note varchar, code char(3), flag char, email citext,
        small smallint DEFAULT 3, big bigint, ratio real, score double precision DEFAULT 1.5,
        price numeric(10,2), amount numeric(5), total numeric, cash money,
        doc json, meta jsonb, uid uuid DEFAULT gen_random_uuid(),
        born date, at_time time, stamp timestamp(3), stamp2 timestamp DEFAULT now(),
        zoned timestamptz(3), plain_zoned timestamptz DEFAULT CURRENT_TIMESTAMP,
        raw bytea, tags text[], ip inet DEFAULT '127.0.0.1'::inet, active boolean DEFAULT true,
        lowered text DEFAULT lower('X'), tick text DEFAULT 'a\`b'::text, "Weird-Name" int);
      CREATE TABLE mdl.serial_t (id serial PRIMARY KEY, name text NOT NULL, ids int[]);
      CREATE TABLE mdl.small_t (id smallserial PRIMARY KEY);
      CREATE TABLE mdl.pair (a int, b smallint, PRIMARY KEY (a, b));
      CREATE TABLE mdl.loose (x int);`);
  });
  suiteTeardown(async () => {
    await closeEditors();
    await sql(
      'DROP SCHEMA IF EXISTS dat_s, mdl, mdl_empty CASCADE; DROP TABLE IF EXISTS public.model_all',
    );
    for (const name of [
      'imp.csv',
      'imp.json',
      'imp.sql',
      'empty.json',
      'nocols.sql',
      'gen.sql',
      'gen.json',
      'in.csv',
      'in.json',
      'boom.csv',
    ]) {
      await vscode.workspace.fs.delete(workspaceFile(name)).then(undefined, () => undefined);
    }
  });

  liveTest('imports CSV and JSON rows, all or nothing', async () => {
    ui.openFile(undefined);
    await run('neon.importData', await node('dat_s', 'Tables', 'imp'));
    await importFile('in.csv', 'id,name\n1,ann\n', 'cancel');
    assert.deepEqual(await rows(), []);

    await importFile('in.csv', '﻿id, name ,score\n1,ann,5\n2,"bo, b",7\n');
    ui.said(/Imported 2 rows into imp/);
    await importFile(
      'in.json',
      JSON.stringify([
        { id: 3, name: 'cy' },
        { id: 4, score: 9 },
      ]),
    );
    ui.said(/Imported 2 rows into imp/);
    assert.deepEqual(await rows(), [
      [1, 'ann', 5],
      [2, 'bo, b', 7],
      [3, 'cy', null],
      [4, null, 9],
    ]);

    await importFile('in.csv', 'id,name\n1,dup\n');
    ui.error(/duplicate key value/);
    assert.equal((await rows()).length, 4);
  });

  liveTest('explains files that don’t match the table', async () => {
    await importFile('in.csv', 'id,nope\n1,x\n', 'none');
    ui.error(
      /imp has no column named “nope”\. The header row must match its columns: id, name, score/,
    );
    await importFile('in.csv', '', 'none');
    ui.error(/The CSV file has no header row/);
    await importFile('in.csv', '"id,name\n1,x\n', 'none');
    ui.error(/unclosed or misplaced quote/);
    await importFile('in.json', '{"id":1}', 'none');
    ui.error(/must hold an array of objects/);
    await importFile('in.json', '[{"nope":1}]', 'none');
    ui.error(/The keys must match its columns/);
  });

  liveTest('exports tables as CSV, JSON and SQL', async () => {
    await sql(
      `TRUNCATE dat_s.imp; INSERT INTO dat_s.imp VALUES (1, E'a\\nb\\t"c"', 5), (2, NULL, NULL)`,
    );
    ui.pick(undefined);
    await run('neon.exportData', await node('dat_s', 'Tables', 'imp'));
    ui.pick('CSV');
    ui.saveFile(undefined);
    await run('neon.exportData', await node('dat_s', 'Tables', 'imp'));

    assert.equal(
      await exportAs('CSV', 'imp', 'Open File'),
      'id,name,score\n1,"a\nb\t""c""",5\n2,,\n',
    );
    assert.match(vscode.window.activeTextEditor?.document.uri.path ?? '', /imp\.csv$/);
    await closeEditors();
    assert.deepEqual(JSON.parse(await exportAs('JSON', 'imp')), [
      { id: 1, name: 'a\nb\t"c"', score: 5 },
      { id: 2, name: null, score: null },
    ]);
    const statements = await exportAs('SQL', 'imp');
    assert.equal(
      statements,
      `INSERT INTO "dat_s"."imp" ("id", "name", "score") VALUES ('1', 'a\nb\t"c"', '5');\n` +
        `INSERT INTO "dat_s"."imp" ("id", "name", "score") VALUES ('2', NULL, NULL);\n`,
    );
    await sql(`TRUNCATE dat_s.imp; ${statements}`);
    assert.equal((await rows()).length, 2);

    await sql(
      `INSERT INTO dat_s.gen (id, name) OVERRIDING SYSTEM VALUE VALUES (7, E'a\u2028b\u2029c')`,
    );
    assert.deepEqual(JSON.parse(await exportAs('JSON', 'gen')), [
      { id: 7, name: 'a\u2028b\u2029c', twice: 14 },
    ]);
    const generated = await exportAs('SQL', 'gen');
    assert.equal(
      generated,
      `INSERT INTO "dat_s"."gen" ("id", "name") OVERRIDING SYSTEM VALUE VALUES ('7', 'a\u2028b\u2029c');\n`,
    );
    await sql(`TRUNCATE dat_s.gen; ${generated}`);
    assert.deepEqual(
      (await sql('SELECT id, name, twice FROM dat_s.gen')).map((r) => [r.id, r.name, r.twice]),
      [[7, 'a\u2028b\u2029c', 14]],
    );

    assert.equal(await exportAs('JSON', 'empty'), '[]\n');
    assert.equal(await exportAs('SQL', 'nocols'), '');
    ui.pick('CSV');
    ui.saveFile(workspaceFile('missing/folder/imp.csv'));
    await run('neon.exportData', await node('dat_s', 'Tables', 'imp'));
    ui.error(/./);

    await sql(
      'CREATE VIEW dat_s.boom AS SELECT 1 / (x - 5000) AS y FROM generate_series(1, 9000) x',
    );
    await writeWorkspaceFile('boom.csv', 'kept\n');
    ui.pick('CSV');
    ui.saveFile(workspaceFile('boom.csv'));
    await run('neon.exportData', await node('dat_s', 'Views', 'boom'));
    ui.error(/division by zero/);
    assert.equal(await read('boom.csv'), 'kept\n');
    const folder = await vscode.workspace.fs.readDirectory(workspaceFile(''));
    assert.deepEqual(
      folder.filter(([name]) => name.endsWith('.part')),
      [],
    );
  });

  liveTest('generates models for every ORM', async () => {
    ui.pick(undefined);
    await run('neon.generateModels', await node('mdl'));
    ui.pick('Prisma');
    await run('neon.generateModels', await node('mdl_empty'));
    ui.error(/mdl_empty has no tables/);

    const prisma = await models('Prisma', 'public', 'Tables', 'model_all');
    assert.equal(prisma.language, 'plaintext');
    for (const expected of [
      'model ModelAll {',
      'id BigInt @id @default(autoincrement())',
      'createdAt DateTime @default(now()) @db.Timestamptz',
      'userName String? @default("it\'s") @map("user_name") @db.VarChar(40)',
      'note String? @db.VarChar',
      'code String? @db.Char(3)',
      'email String? @db.Citext',
      'small Int? @default(3) @db.SmallInt',
      'ratio Float? @db.Real',
      'score Float? @default(1.5)',
      'price Decimal? @db.Decimal(10, 2)',
      'cash Decimal? @db.Money',
      'doc Json? @db.Json',
      'uid String? @default(dbgenerated("gen_random_uuid()")) @db.Uuid',
      'born DateTime? @db.Date',
      'atTime DateTime? @map("at_time") @db.Time',
      'stamp DateTime? @db.Timestamp(3)',
      'zoned DateTime? @db.Timestamptz(3)',
      'tags String[]',
      'ip Unsupported("inet")? @default("127.0.0.1")',
      'active Boolean? @default(true)',
      '@@map("model_all")',
    ]) {
      assert.ok(prisma.text.includes(expected), `Prisma output lacks ${expected}:\n${prisma.text}`);
    }
    const prismaSchema = await models('Prisma', 'mdl');
    assert.match(prismaSchema.text, /@@id\(\[a, b\]\)/);
    assert.match(prismaSchema.text, /@@schema\("mdl"\)/);

    const drizzle = await models('Drizzle', 'public', 'Tables', 'model_all');
    assert.equal(drizzle.language, 'typescript');
    for (const expected of [
      "import { sql } from 'drizzle-orm';",
      "id: bigint('id', { mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(),",
      "userName: varchar('user_name', { length: 40 }).default(sql`'it''s'::character varying`),",
      "price: numeric('price', { precision: 10, scale: 2 }),",
      "amount: numeric('amount', { precision: 5, scale: 0 }),",
      "uid: uuid('uid').defaultRandom(),",
      "createdAt: timestamp('createdAt', { withTimezone: true }).notNull().defaultNow(),",
      "tags: text('tags').array(),",
      "ip: text('ip') /* inet */",
      "tick: text('tick').default(sql`'a\\`b'::text`),",
      "raw: text('raw') /* bytea */,",
      "ratio: real('ratio'),",
      "score: doublePrecision('score')",
      "doc: json('doc'),",
      "meta: jsonb('meta'),",
    ]) {
      assert.ok(
        drizzle.text.includes(expected),
        `Drizzle output lacks ${expected}:\n${drizzle.text}`,
      );
    }
    const drizzleSchema = await models('Drizzle', 'mdl');
    assert.match(drizzleSchema.text, /export const mdlSchema = pgSchema\('mdl'\);/);
    assert.match(drizzleSchema.text, /primaryKey\(\{ columns: \[t\.a, t\.b\] \}\)/);

    const typeorm = await models('TypeORM', 'public', 'Tables', 'model_all');
    assert.match(typeorm.text, /@PrimaryGeneratedColumn\('identity', \{ name: 'id' \}\)/);
    assert.match(
      typeorm.text,
      /@Column\(\{ name: 'tags', type: 'text', array: true, nullable: true \}\)\n {2}tags!: string\[\] \| null;/,
    );
    const typeormSchema = await models('TypeORM', 'mdl');
    assert.match(typeormSchema.text, /@Entity\(\{ name: 'pair', schema: 'mdl' \}\)/);
    assert.match(typeormSchema.text, /@PrimaryColumn\(\{ name: 'a', type: 'integer' \}\)/);
    assert.match(typeormSchema.text, /@PrimaryGeneratedColumn\(\{ name: 'id' \}\)/);

    const sequelize = await models('Sequelize', 'public', 'Tables', 'model_all');
    for (const expected of [
      "userName: { type: DataTypes.STRING(40), field: 'user_name' },",
      'tags: { type: DataTypes.ARRAY(DataTypes.TEXT) },',
      'price: { type: DataTypes.DECIMAL(10, 2) },',
      'uid: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4 },',
      'createdAt: { type: DataTypes.DATE, allowNull: false, defaultValue: DataTypes.NOW },',
      'id: { type: DataTypes.BIGINT, primaryKey: true, autoIncrement: true, allowNull: false },',
    ]) {
      assert.ok(
        sequelize.text.includes(expected),
        `Sequelize output lacks ${expected}:\n${sequelize.text}`,
      );
    }
    const sequelizeSchema = await models('Sequelize', 'mdl');
    assert.match(sequelizeSchema.text, /\{ tableName: 'pair', schema: 'mdl', timestamps: false \}/);

    const django = await models('Django', 'public', 'Tables', 'model_all');
    for (const expected of [
      'id = models.BigAutoField(primary_key=True)',
      'createdat = models.DateTimeField(auto_now_add=True, db_column="createdAt")',
      'user_name = models.CharField(max_length=40, null=True, blank=True)',
      'price = models.DecimalField(max_digits=10, decimal_places=2, null=True, blank=True)',
      'total = models.DecimalField(max_digits=65, decimal_places=30, null=True, blank=True)',
      'tags = ArrayField(models.TextField(null=True, blank=True))',
      'ip = models.TextField(db_comment="inet", null=True, blank=True)',
      'weird_name = models.IntegerField(null=True, blank=True, db_column="Weird-Name")',
      'from django.contrib.postgres.fields import ArrayField',
    ]) {
      assert.ok(django.text.includes(expected), `Django output lacks ${expected}:\n${django.text}`);
    }
    const djangoSchema = await models('Django', 'mdl');
    for (const expected of [
      'id = models.AutoField(primary_key=True)',
      'id = models.SmallAutoField(primary_key=True)',
      `db_table = 'mdl"."pair'`,
      'constraints = [models.UniqueConstraint(fields=["a", "b"], name="pair_pkey")]',
    ]) {
      assert.ok(
        djangoSchema.text.includes(expected),
        `Django output lacks ${expected}:\n${djangoSchema.text}`,
      );
    }
  });
});
