import type { GridView, Value } from './webview/protocol';

export const emptyView = (): GridView => ({ filter: '', hidden: [] });

export const cleanFilter = (filter: string) => filter.replaceAll('\0', '').trim();

export function validView(view: GridView, columns: number): GridView {
  const hidden = [...new Set(view.hidden)]
    .filter((i) => Number.isInteger(i) && i >= 0 && i < columns)
    .toSorted((a, b) => a - b);
  const sort =
    view.sort && Number.isInteger(view.sort.column) && view.sort.column < columns
      ? { column: view.sort.column, desc: !!view.sort.desc }
      : undefined;
  return {
    filter: cleanFilter(String(view.filter ?? '')),
    hidden: hidden.length >= columns ? [] : hidden,
    ...(sort && { sort }),
  };
}

type Kind = 'decimal' | 'float' | 'time' | 'text';

const TYPE_OID = {
  int8: 20,
  int2: 21,
  int4: 23,
  oid: 26,
  numeric: 1700,
  float4: 700,
  float8: 701,
  date: 1082,
  timestamp: 1114,
  timestamptz: 1184,
} as const;

const KINDS = new Map<number, Kind>([
  [TYPE_OID.int8, 'decimal'],
  [TYPE_OID.int2, 'decimal'],
  [TYPE_OID.int4, 'decimal'],
  [TYPE_OID.oid, 'decimal'],
  [TYPE_OID.numeric, 'decimal'],
  [TYPE_OID.float4, 'float'],
  [TYPE_OID.float8, 'float'],
  [TYPE_OID.date, 'time'],
  [TYPE_OID.timestamp, 'time'],
  [TYPE_OID.timestamptz, 'time'],
]);

export const kindOf = (typeId: number): Kind => KINDS.get(typeId) ?? 'text';

const collator = new Intl.Collator(undefined, { numeric: true });

interface Decimal {
  rank: number;
  int: string;
  frac: string;
}

const SPECIAL: Record<string, number> = { NaN: 3, Infinity: 2, '-Infinity': -2 };

function decimal(s: string): Decimal {
  const special = SPECIAL[s];
  if (special) return { rank: special, int: '', frac: '' };
  const negative = s.startsWith('-');
  const [int = '', frac = ''] = s.replace(/^[-+]/, '').split('.');
  return {
    rank: negative ? -1 : 1,
    int: int.replace(/^0+/, ''),
    frac: frac.replace(/0+$/, ''),
  };
}

function compareDecimals(a: Decimal, b: Decimal): number {
  if (a.rank !== b.rank || Math.abs(a.rank) !== 1) return Math.sign(a.rank - b.rank);
  let result = a.int.length - b.int.length;
  if (!result) result = a.int < b.int ? -1 : a.int > b.int ? 1 : 0;
  if (!result) result = a.frac < b.frac ? -1 : a.frac > b.frac ? 1 : 0;
  return Math.sign(result) * a.rank;
}

export const compareDecimal = (a: string, b: string) => compareDecimals(decimal(a), decimal(b));

const TIME =
  /^(\d{4,})-(\d\d)-(\d\d)(?:[ T](\d\d):(\d\d):(\d\d)(?:\.(\d{1,6}))?)?(?:([+-])(\d\d)(?::?(\d\d))?(?::(\d\d))?)?( BC)?$/;

export function timeKey(s: string): [number, number] | undefined {
  if (s === 'infinity') return [Infinity, 0];
  if (s === '-infinity') return [-Infinity, 0];
  const m = TIME.exec(s);
  if (!m) return undefined;
  const [
    ,
    y,
    mo,
    d,
    hh = '0',
    mi = '0',
    ss = '0',
    frac = '',
    sign,
    oh = '0',
    om = '0',
    os = '0',
    bc,
  ] = m;
  const year = bc ? 1 - Number(y) : Number(y);
  const date = new Date(0);
  date.setUTCFullYear(year, Number(mo) - 1, Number(d));
  date.setUTCHours(Number(hh), Number(mi), Number(ss), 0);
  const micros = Number(frac.padEnd(6, '0'));
  const offset = sign
    ? (sign === '-' ? -1 : 1) * ((Number(oh) * 60 + Number(om)) * 60 + Number(os)) * 1000
    : 0;
  return [date.getTime() - offset + Math.floor(micros / 1000), micros % 1000];
}

type Key = string | number | [number, number] | Decimal | null;

function keyFor(kind: Kind, value: Value): Key {
  if (value === null) return null;
  switch (kind) {
    case 'decimal':
      return decimal(value);
    case 'float':
      return Number(value);
    case 'time':
      return timeKey(value) ?? value;
    default:
      return value;
  }
}

function compareKeys(a: Key, b: Key): number {
  if (a === null || b === null) return a === b ? 0 : a === null ? 1 : -1;
  if (typeof a === 'number' && typeof b === 'number') {
    if (Number.isNaN(a) || Number.isNaN(b))
      return Number(Number.isNaN(a)) - Number(Number.isNaN(b));
    return a < b ? -1 : a > b ? 1 : 0;
  }
  if (typeof a === 'string' && typeof b === 'string') return collator.compare(a, b);
  if (Array.isArray(a) && Array.isArray(b)) {
    return a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] - b[1];
  }
  if (typeof a === 'object' && typeof b === 'object' && !Array.isArray(a) && !Array.isArray(b)) {
    return compareDecimals(a, b);
  }
  return typeof a === 'string' ? 1 : -1;
}

export class Grid {
  private lower?: (string | null)[][];
  private sorted?: { key: string; order: number[] };
  private current?: { key: string; rows: number[] };

  constructor(
    readonly columns: string[],
    readonly rows: Value[][],
    private readonly kinds: Kind[],
    public view: GridView = emptyView(),
  ) {
    this.view = validView(view, columns.length);
  }

  get visible(): number[] {
    const hidden = new Set(this.view.hidden);
    return this.columns.flatMap((_, i) => (hidden.has(i) ? [] : [i]));
  }

  apply(): number[] {
    const { sort, filter, hidden } = this.view;
    const key = JSON.stringify([sort, filter, hidden]);
    if (this.current?.key === key) return this.current.rows;
    let rows = this.order();
    if (filter) {
      const needle = filter.toLowerCase();
      const lower = (this.lower ??= this.rows.map((row) =>
        row.map((value) => (value === null ? null : value.toLowerCase())),
      ));
      const visible = this.visible;
      rows = rows.filter((r) => {
        const row = lower[r]!;
        return visible.some((c) => row[c]?.includes(needle));
      });
    }
    this.current = { key, rows };
    return rows;
  }

  private order(): number[] {
    const { sort } = this.view;
    if (!sort) return this.rows.map((_, i) => i);
    const key = `${sort.column}:${sort.desc}`;
    if (this.sorted?.key === key) return this.sorted.order;
    const kind = this.kinds[sort.column] ?? 'text';
    const keys = this.rows.map((row) => keyFor(kind, row[sort.column] ?? null));
    const direction = sort.desc ? -1 : 1;
    const order = this.rows
      .map((_, i) => i)
      .toSorted((a, b) => direction * compareKeys(keys[a]!, keys[b]!));
    this.sorted = { key, order };
    return order;
  }
}

export const likePattern = (filter: string) => `%${filter.replace(/[\\%_]/g, '\\$&')}%`;
