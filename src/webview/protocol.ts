export type Value = string | null;

export interface GridSort {
  column: number;
  desc: boolean;
}

export interface GridView {
  sort?: GridSort;
  filter: string;
  hidden: number[];
}

export interface ResultSet {
  command: string;
  rowCount: number | null;
  kept: 'all' | 'first';
  columns: string[];
  numeric: boolean[];
  rows: Value[][];
  total: number;
  matched: number;
  view: GridView;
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
  generated: boolean;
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

export interface TableData {
  columns: TableColumn[];
  rows: Value[][];
  page: number;
  pageSize: number;
  hasMore: boolean;
  readOnly?: string;
}

export type TableState =
  | { status: 'loading'; activity: string; data?: TableData }
  | { status: 'ready'; data: TableData; notice?: QueryError }
  | { status: 'failed'; error: QueryError; data?: TableData };

export type FormStatus =
  | { status: 'editing' }
  | { status: 'submitting' }
  | { status: 'failed'; error: QueryError };

export type ToWebview =
  | { type: 'idle' }
  | { type: 'running'; title: string }
  | {
      type: 'results';
      run: number;
      title: string;
      durationMs: number;
      sets: ResultSet[];
      notices: string[];
    }
  | { type: 'resultSet'; run: number; index: number; set: ResultSet }
  | { type: 'error'; title: string; error: QueryError; notices: string[] }
  | { type: 'cancelled'; title: string }
  | ({ type: 'table'; title: string; view: GridView } & TableState)
  | { type: 'saved' }
  | { type: 'saveFailed'; error: QueryError }
  | {
      type: 'form';
      title: string;
      description?: string;
      fields: Field[];
      values: Values;
      submitLabel?: string;
      sql: boolean;
    }
  | { type: 'preview'; status: 'valid'; sql: string; error?: undefined }
  | { type: 'preview'; status: 'invalid'; error: string; sql?: undefined }
  | ({ type: 'formState' } & FormStatus);

export type Row = Record<string, Value>;
export type Format = 'csv' | 'json';

export type FromWebview =
  | { type: 'ready' }
  | { type: 'cancel' }
  | { type: 'export'; set: number; format: Format }
  | { type: 'filter'; filter: string; run?: number; set?: number }
  | { type: 'sort'; sort?: GridSort; run?: number; set?: number }
  | { type: 'columns'; run?: number; set?: number }
  | { type: 'page'; page: number; pageSize: number }
  | { type: 'refresh' }
  | { type: 'insert'; values: Row }
  | { type: 'update'; key: Row; values: Row }
  | { type: 'delete'; key: Row }
  | { type: 'change' | 'submit' | 'openSql'; values: Values };
