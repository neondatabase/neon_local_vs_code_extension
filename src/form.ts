import * as vscode from 'vscode';
import type { DatabaseTarget, Connections } from './db/connections';
import { NeonError } from './errors';
import { html, queryError, webviewOptions } from './panels';
import type { SqlEditor } from './sql';
import type {
  Field,
  FieldValue,
  FormStatus,
  FromWebview,
  ToWebview,
  Values,
} from './webview/protocol';

export interface FormSpec {
  title: string;
  description?: string;
  fields: Field[];
  values?: Values;
  submitLabel?: string;
  sql?: (values: Values) => string;
  target?: DatabaseTarget;
  submit?: (values: Values) => Promise<void>;
  done?: (values: Values) => string;
}

export class Forms {
  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly db: Connections,
    private readonly sql: SqlEditor,
    private readonly changed: (target?: DatabaseTarget) => void,
  ) {}

  show(spec: FormSpec): void {
    const panel = vscode.window.createWebviewPanel(
      'neon.form',
      spec.title,
      vscode.ViewColumn.Active,
      { ...webviewOptions(this.extensionUri), retainContextWhenHidden: true },
    );
    panel.webview.html = html(panel.webview, this.extensionUri, 'form');
    const post = (message: ToWebview) => panel.webview.postMessage(message);
    let state: FormStatus = { status: 'editing' };
    const set = (next: FormStatus) => {
      state = next;
      return post({ type: 'formState', ...next });
    };

    panel.webview.onDidReceiveMessage(async (message: FromWebview) => {
      switch (message.type) {
        case 'ready':
          await post({
            type: 'form',
            title: spec.title,
            description: spec.description,
            fields: spec.fields,
            values: spec.values ?? {},
            submitLabel: spec.submitLabel,
            sql: !!spec.sql,
          });
          return set(state);
        case 'change':
          if (!spec.sql) return;
          try {
            return post({ type: 'preview', status: 'valid', sql: spec.sql(message.values) });
          } catch (error) {
            return post({ type: 'preview', status: 'invalid', error: queryError(error).message });
          }
        case 'openSql':
          if (!spec.sql || !spec.target) return;
          try {
            missing(spec.fields, message.values);
            await this.sql.open(spec.target, `${spec.sql(message.values)}\n`);
          } catch (error) {
            await set({ status: 'failed', error: queryError(error) });
          }
          return;
        case 'submit': {
          if (state.status === 'submitting') return;
          await set({ status: 'submitting' });
          try {
            missing(spec.fields, message.values);
            if (spec.submit) {
              await spec.submit(message.values);
            } else if (spec.sql && spec.target) {
              // Several statements in one simple query run as one transaction.
              const text = spec.sql(message.values);
              await this.db.session(spec.target, (client) => client.query(text));
            }
            this.changed(spec.target);
            panel.dispose();
            if (spec.done) {
              vscode.window.setStatusBarMessage(`$(check) ${spec.done(message.values)}`, 4000);
            }
          } catch (error) {
            await set({ status: 'failed', error: queryError(error) });
          }
          return;
        }
      }
    });
  }
}

function missing(fields: Field[], values: Values): void {
  for (const field of fields) {
    if (!('required' in field) || !field.required) continue;
    if (field.when && !field.when.is.includes(values[field.when.field] as string | boolean))
      continue;
    if (!String(values[field.name] ?? '').trim())
      throw new NeonError(`${field.label} is required.`);
  }
}

export const text = (values: Values | Record<string, FieldValue>, name: string): string => {
  const value = values[name];
  return typeof value === 'string' ? value.trim() : '';
};
export const flag = (values: Values | Record<string, FieldValue>, name: string): boolean =>
  values[name] === true;
export const list = (values: Values | Record<string, FieldValue>, name: string): string[] => {
  const value = values[name];
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [];
};
export const rows = (values: Values, name: string): Record<string, FieldValue>[] => {
  const value = values[name];
  return Array.isArray(value)
    ? (value.filter((v) => typeof v === 'object') as Record<string, FieldValue>[])
    : [];
};
export function required(value: string, what: string): string {
  if (!value) throw new NeonError(`Enter ${what}.`);
  return value;
}
