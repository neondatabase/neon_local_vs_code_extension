import * as vscode from 'vscode';
import { createReadStream, createWriteStream } from 'node:fs';
import { open, rename, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { posix } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { CsvError, parse } from 'csv-parse/sync';
import { from as copyFrom, to as copyTo } from 'pg-copy-streams';
import { loading, type Context } from '../context';
import * as catalog from '../db/catalog';
import { qualified, quoteIdent as q } from '../db/connections';
import { NeonError } from '../errors';
import { generate, ORMS, type Orm, type Table } from '../models';
import type { ObjectNode, SchemaNode } from '../tree';

const HEADER_BYTES = 64 * 1024;

const isLocal = (uri: vscode.Uri) => uri.scheme === 'file';

async function readAll(uri: vscode.Uri): Promise<Buffer> {
  const bytes = await vscode.workspace.fs.readFile(uri);
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

async function readHead(uri: vscode.Uri): Promise<Buffer> {
  if (!isLocal(uri)) return (await readAll(uri)).subarray(0, HEADER_BYTES);
  const file = await open(uri.fsPath);
  try {
    const { buffer, bytesRead } = await file.read(Buffer.alloc(HEADER_BYTES), 0, HEADER_BYTES, 0);
    return buffer.subarray(0, bytesRead);
  } finally {
    await file.close();
  }
}

async function readStream(uri: vscode.Uri): Promise<Readable> {
  return isLocal(uri) ? createReadStream(uri.fsPath) : Readable.from([await readAll(uri)]);
}

async function writeWhole<T>(uri: vscode.Uri, write: (sink: Writable) => Promise<T>): Promise<T> {
  if (!isLocal(uri)) return write(bufferedSink(uri));
  const partial = `${uri.fsPath}.${crypto.randomUUID()}.part`;
  try {
    const result = await write(createWriteStream(partial));
    await rename(partial, uri.fsPath);
    return result;
  } catch (error) {
    await rm(partial, { force: true });
    throw error;
  }
}

function bufferedSink(uri: vscode.Uri): Writable {
  const chunks: Buffer[] = [];
  return new Writable({
    write(chunk: Buffer, _encoding, callback) {
      chunks.push(chunk);
      callback();
    },
    final(callback) {
      vscode.workspace.fs.writeFile(uri, Buffer.concat(chunks)).then(() => callback(), callback);
    },
  });
}

async function csvHeader(uri: vscode.Uri): Promise<string[]> {
  const head = await readHead(uri);
  try {
    const [header = []] = parse(head, {
      bom: true,
      to: 1,
      trim: true,
      relax_quotes: true,
    }) as string[][];
    return header;
  } catch (error) {
    if (error instanceof CsvError) {
      throw new NeonError('The CSV header row has an unclosed or misplaced quote.');
    }
    throw error;
  }
}

const unescapeCopy = (line: string) =>
  line.replace(
    /\\(.)/g,
    (_, ch: string) => ({ n: '\n', r: '\r', t: '\t', b: '\b', f: '\f', v: '\v' })[ch] ?? ch,
  );

async function* splitLines(source: Readable): AsyncGenerator<string> {
  const decoder = new TextDecoder();
  let rest = '';
  for await (const chunk of source) {
    const parts = (rest + decoder.decode(chunk as Buffer, { stream: true })).split('\n');
    rest = parts.pop() ?? '';
    yield* parts;
  }
  rest += decoder.decode();
  if (rest) yield rest;
}

const lines = (each: (line: string, first: boolean) => string, end = '') =>
  async function* (source: Readable) {
    let first = true;
    for await (const line of splitLines(source)) {
      yield each(unescapeCopy(line), first);
      first = false;
    }
    yield end;
  };

const folder = () => vscode.workspace.workspaceFolders?.[0]?.uri ?? vscode.Uri.file(homedir());

export function registerDataCommands(ctx: Context): void {
  const { command, db } = ctx;

  command('neon.importData', async ({ target, schema, object }: ObjectNode) => {
    const [file] =
      (await vscode.window.showOpenDialog({
        title: `Import into ${object.name}`,
        defaultUri: folder(),
        filters: { 'CSV or JSON': ['csv', 'json'] },
        openLabel: 'Import',
      })) ?? [];
    if (!file) return;
    const table = qualified(schema, object.name);
    const columns = (
      await loading(`Loading ${object.name}…`, () =>
        catalog.columns(db, target, schema, object.name),
      )
    ).map((c) => c.name);
    const json = posix.extname(file.path).toLowerCase() === '.json';

    let names: string[];
    let rows: unknown[] = [];
    if (json) {
      const parsed: unknown = JSON.parse((await readAll(file)).toString('utf8'));
      if (
        !Array.isArray(parsed) ||
        parsed.some((r) => typeof r !== 'object' || r === null || Array.isArray(r))
      ) {
        throw new NeonError('The JSON file must hold an array of objects, one per row.');
      }
      rows = parsed;
      names = [...new Set(parsed.flatMap((r) => Object.keys(r as object)))];
    } else {
      names = await csvHeader(file);
      if (!names.length) throw new NeonError('The CSV file has no header row.');
    }
    const unknown = names.filter((n) => !columns.includes(n));
    if (unknown.length) {
      throw new NeonError(
        `${object.name} has no column named ${unknown.map((n) => `“${n}”`).join(', ')}. The ${json ? 'keys' : 'header row'} must match its columns: ${columns.join(', ')}.`,
      );
    }
    const confirmed = await vscode.window.showInformationMessage(
      `Import ${posix.basename(file.path)} into ${object.name}?`,
      {
        modal: true,
        detail: `${json ? `${rows.length} rows. ` : ''}Columns: ${names.join(', ')}. Rows are added to the table. If any row fails, nothing is imported.`,
      },
      'Import',
    );
    if (!confirmed) return;

    const count = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: `Importing into ${object.name}…` },
      (progress) =>
        db.session(target, async (client) => {
          if (json) {
            const list = names.map(q).join(', ');
            const result = await client.query(
              `INSERT INTO ${table} (${list}) SELECT ${list} FROM json_populate_recordset(NULL::${table}, $1)`,
              [JSON.stringify(rows)],
            );
            return result.rowCount ?? 0;
          }
          const size = (await vscode.workspace.fs.stat(file)).size || 1;
          let read = 0;
          const source = await readStream(file);
          source.on('data', (chunk) => {
            read += chunk.length;
            progress.report({ message: `${Math.round((read / size) * 100)}%` });
          });
          const sink = client.query(
            copyFrom(
              `COPY ${table} (${names.map(q).join(', ')}) FROM STDIN WITH (FORMAT csv, HEADER true)`,
            ),
          );
          await pipeline(source, sink);
          return sink.rowCount;
        }),
    );
    ctx.changed(target);
    void vscode.window.showInformationMessage(`Imported ${count} rows into ${object.name}.`);
  });

  command('neon.exportData', async ({ target, schema, object }: ObjectNode) => {
    const format = await vscode.window.showQuickPick(
      [
        { label: 'CSV', description: 'With a header row', value: 'csv' as const },
        { label: 'JSON', description: 'An array of objects', value: 'json' as const },
        { label: 'SQL', description: 'INSERT statements', value: 'sql' as const },
      ],
      { title: `Export ${object.name}` },
    );
    if (!format) return;
    const uri = await vscode.window.showSaveDialog({
      defaultUri: vscode.Uri.joinPath(folder(), `${object.name}.${format.value}`),
      filters: { [format.label]: [format.value] },
    });
    if (!uri) return;
    const table = qualified(schema, object.name);
    const all = await loading(`Loading ${object.name}…`, () =>
      catalog.columns(db, target, schema, object.name),
    );
    const columns = all.filter((c) => c.identity || !c.generated).map((c) => c.name);
    const overriding = all.some((c) => c.identity && c.generated) ? ' OVERRIDING SYSTEM VALUE' : '';
    const list = columns.map(q).join(', ');
    const query = {
      csv: `COPY (SELECT * FROM ${table}) TO STDOUT WITH (FORMAT csv, HEADER true)`,
      json: `COPY (SELECT row_to_json(t) FROM ${table} t) TO STDOUT`,
      sql: `COPY (SELECT ${columns.length ? `concat_ws(', ', ${columns.map((c) => `quote_nullable(t.${q(c)})`).join(', ')})` : "''"} FROM ${table} t) TO STDOUT`,
    }[format.value];
    const transform = {
      csv: undefined,
      json: lines((line, first) => `${first ? '[\n  ' : ',\n  '}${line}`, '\n]\n'),
      sql: lines((line) => `INSERT INTO ${table} (${list})${overriding} VALUES (${line});\n`),
    }[format.value];

    const rows = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: `Exporting ${object.name}…` },
      () =>
        db.session(target, (client) =>
          writeWhole(uri, async (sink) => {
            const source = client.query(copyTo(query));
            await (transform ? pipeline(source, transform, sink) : pipeline(source, sink));
            return source.rowCount;
          }),
        ),
    );
    if (format.value === 'json' && rows === 0) {
      await vscode.workspace.fs.writeFile(uri, new TextEncoder().encode('[]\n'));
    }
    const action = await vscode.window.showInformationMessage(
      `Exported ${rows} rows from ${object.name}.`,
      'Open File',
    );
    if (action) await vscode.window.showTextDocument(uri);
  });

  command('neon.generateModels', async (node: ObjectNode | SchemaNode) => {
    const orm = await vscode.window.showQuickPick(
      (Object.keys(ORMS) as Orm[]).map((value) => ({ label: ORMS[value].label, value })),
      { title: 'Generate models for' },
    );
    if (!orm) return;
    const { target } = node;
    const schema = node.schema;
    const tables: Table[] = await loading(`Loading ${schema}…`, async () => {
      const names =
        node.kind === 'object'
          ? [node.object.name]
          : (await catalog.objects(db, target, schema))
              .filter((o) => o.kind === 'table')
              .map((o) => o.name);
      if (!names.length) throw new NeonError(`${schema} has no tables.`);
      return Promise.all(
        names.map(async (name) => ({
          schema,
          name,
          columns: await catalog.columns(db, target, schema, name),
        })),
      );
    });
    const languages = await vscode.languages.getLanguages();
    const { language } = ORMS[orm.value];
    const doc = await vscode.workspace.openTextDocument({
      language: languages.includes(language) ? language : 'plaintext',
      content: `${generate(orm.value, tables)}\n`,
    });
    await vscode.window.showTextDocument(doc);
  });
}
