import * as vscode from 'vscode';
import { createReadStream, createWriteStream } from 'node:fs';
import { open, readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, extname } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { from as copyFrom, to as copyTo } from 'pg-copy-streams';
import type { Context } from '../context';
import * as catalog from '../db/catalog';
import { qualified, quoteIdent as q } from '../db/connections';
import { NeonError } from '../errors';
import { generate, ORMS, type Orm, type Table } from '../models';
import type { ObjectNode, SchemaNode } from '../tree';

async function csvHeader(path: string): Promise<string[]> {
  const file = await open(path);
  try {
    const { buffer, bytesRead } = await file.read(Buffer.alloc(64 * 1024), 0, 64 * 1024, 0);
    const text = buffer.subarray(0, bytesRead).toString('utf8').replace(/^﻿/, '');
    const fields: string[] = [];
    let field = '';
    let quoted = false;
    for (let i = 0; i < text.length; i++) {
      const ch = text[i]!;
      if (quoted) {
        if (ch === '"' && text[i + 1] === '"') field += text[++i];
        else if (ch === '"') quoted = false;
        else field += ch;
      } else if (ch === '"') quoted = true;
      else if (ch === ',') {
        fields.push(field);
        field = '';
      } else if (ch === '\n' || ch === '\r') break;
      else field += ch;
    }
    fields.push(field);
    return fields.map((f) => f.trim());
  } finally {
    await file.close();
  }
}

const unescapeCopy = (line: string) =>
  line.replace(
    /\\(.)/g,
    (_, ch: string) => ({ n: '\n', r: '\r', t: '\t', b: '\b', f: '\f', v: '\v' })[ch] ?? ch,
  );

function lines(each: (line: string, first: boolean) => string, end = '') {
  let rest = '';
  let first = true;
  return new Transform({
    transform(chunk: Buffer, _, done) {
      const parts = (rest + chunk.toString('utf8')).split('\n');
      rest = parts.pop() ?? '';
      done(
        null,
        parts
          .map((line) => {
            const out = each(unescapeCopy(line), first);
            first = false;
            return out;
          })
          .join(''),
      );
    },
    flush(done) {
      done(null, (rest ? each(unescapeCopy(rest), first) : '') + end);
    },
  });
}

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
    const columns = (await catalog.columns(db, target, schema, object.name)).map((c) => c.name);
    const json = extname(file.fsPath).toLowerCase() === '.json';

    let names: string[];
    let rows: unknown[] = [];
    if (json) {
      const parsed: unknown = JSON.parse(await readFile(file.fsPath, 'utf8'));
      if (
        !Array.isArray(parsed) ||
        parsed.some((r) => typeof r !== 'object' || r === null || Array.isArray(r))
      ) {
        throw new NeonError('The JSON file must hold an array of objects, one per row.');
      }
      rows = parsed;
      names = [...new Set(parsed.flatMap((r) => Object.keys(r as object)))];
    } else {
      names = await csvHeader(file.fsPath);
    }
    const unknown = names.filter((n) => !columns.includes(n));
    if (unknown.length) {
      throw new NeonError(
        `${object.name} has no column named ${unknown.map((n) => `“${n}”`).join(', ')}. The ${json ? 'keys' : 'header row'} must match its columns: ${columns.join(', ')}.`,
      );
    }
    const confirmed = await vscode.window.showInformationMessage(
      `Import ${basename(file.fsPath)} into ${object.name}?`,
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
          const size = (await stat(file.fsPath)).size || 1;
          let read = 0;
          const source = createReadStream(file.fsPath);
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
    const columns = (await catalog.columns(db, target, schema, object.name)).map((c) => c.name);
    const list = columns.map(q).join(', ');
    const query = {
      csv: `COPY (SELECT * FROM ${table}) TO STDOUT WITH (FORMAT csv, HEADER true)`,
      json: `COPY (SELECT row_to_json(t) FROM ${table} t) TO STDOUT`,
      sql: `COPY (SELECT ${columns.length ? `concat_ws(', ', ${columns.map((c) => `quote_nullable(t.${q(c)})`).join(', ')})` : "''"} FROM ${table} t) TO STDOUT`,
    }[format.value];
    const transform = {
      csv: undefined,
      json: lines((line, first) => `${first ? '[\n  ' : ',\n  '}${line}`, '\n]\n'),
      sql: lines((line) => `INSERT INTO ${table} (${list}) VALUES (${line});\n`),
    }[format.value];

    const rows = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: `Exporting ${object.name}…` },
      () =>
        db.session(target, async (client) => {
          const source = client.query(copyTo(query));
          const sink = createWriteStream(uri.fsPath);
          await (transform ? pipeline(source, transform, sink) : pipeline(source, sink));
          return source.rowCount;
        }),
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
    const names =
      node.kind === 'object'
        ? [node.object.name]
        : (await catalog.objects(db, target, schema))
            .filter((o) => o.kind === 'table')
            .map((o) => o.name);
    if (!names.length) throw new NeonError(`${schema} has no tables.`);
    const tables: Table[] = await Promise.all(
      names.map(async (name) => ({
        schema,
        name,
        columns: await catalog.columns(db, target, schema, name),
      })),
    );
    const languages = await vscode.languages.getLanguages();
    const { language } = ORMS[orm.value];
    const doc = await vscode.workspace.openTextDocument({
      language: languages.includes(language) ? language : 'plaintext',
      content: `${generate(orm.value, tables)}\n`,
    });
    await vscode.window.showTextDocument(doc);
  });
}
