// Every value is Postgres' own text (or null), so what the webview sends back round-trips unchanged.
export type Value = string | null;

export interface ResultSet {
  command: string;
  rowCount: number | null;
  columns: string[];
  rows: Value[][];
  hiddenRows: number;
}

export interface QueryError {
  message: string;
  detail?: string;
  hint?: string;
}

export interface TableColumn {
  name: string;
  type: string;
  nullable: boolean;
  hasDefault: boolean;
  pk: boolean;
}

export interface Option {
  value: string;
  label: string;
}

export interface Condition {
  field: string;
  is: (string | boolean)[];
}

interface FieldBase {
  name: string;
  label: string;
  help?: string;
  when?: Condition;
}

export type ScalarField = FieldBase &
  (
    | {
        kind: 'text' | 'password' | 'textarea' | 'number';
        placeholder?: string;
        required?: boolean;
      }
    | { kind: 'checkbox' }
    | { kind: 'select'; options: Option[] }
    | { kind: 'multi'; options: Option[] }
  );

export type Field =
  | ScalarField
  | (FieldBase & { kind: 'rows'; fields: ScalarField[]; addLabel: string })
  | (FieldBase & { kind: 'info'; text: string });

export type FieldValue = string | boolean | string[];
export type Values = Record<string, FieldValue | Record<string, FieldValue>[]>;

export type ToWebview =
  | { type: 'idle' }
  | { type: 'running'; title: string }
  | { type: 'results'; title: string; durationMs: number; sets: ResultSet[] }
  | { type: 'error'; title: string; error: QueryError }
  | {
      type: 'table';
      title: string;
      columns: TableColumn[];
      rows: Value[][];
      page: number;
      pageSize: number;
      hasMore: boolean;
      readOnly?: string;
      error?: QueryError;
    }
  | {
      type: 'form';
      title: string;
      description?: string;
      fields: Field[];
      values: Values;
      submitLabel?: string;
      sql: boolean;
    }
  | { type: 'preview'; sql?: string; error?: string }
  | { type: 'formState'; busy: boolean; error?: QueryError };

export type Row = Record<string, Value>;
export type Format = 'csv' | 'json';

export type FromWebview =
  | { type: 'ready' }
  | { type: 'export'; set: number; format: Format }
  | { type: 'page'; page: number; pageSize: number }
  | { type: 'insert'; values: Row }
  | { type: 'update'; key: Row; values: Row }
  | { type: 'delete'; key: Row }
  | { type: 'change' | 'submit' | 'openSql'; values: Values };
