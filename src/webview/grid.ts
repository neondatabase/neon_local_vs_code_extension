import { h } from './dom';
import type { GridSort, GridView, Value } from './protocol';

export const count = (n: number) => n.toLocaleString();
export const plural = (n: number, one: string, many = `${one}s`) =>
  `${count(n)} ${n === 1 ? one : many}`;

function nextSort(view: GridView, column: number): GridSort | undefined {
  if (view.sort?.column !== column) return { column, desc: false };
  return view.sort.desc ? undefined : { column, desc: true };
}

function rowKey(e: KeyboardEvent, index: number, onRow: (row: number, open: boolean) => void) {
  const row = e.currentTarget as HTMLTableRowElement;
  switch (e.key) {
    case 'Enter':
      e.preventDefault();
      return onRow(index, true);
    case ' ':
      e.preventDefault();
      return onRow(index, false);
    case 'ArrowDown':
    case 'ArrowUp': {
      const down = e.key === 'ArrowDown';
      const next = down ? row.nextElementSibling : row.previousElementSibling;
      if (!(next instanceof HTMLElement)) return;
      e.preventDefault();
      next.focus();
      return onRow(down ? index + 1 : index - 1, false);
    }
  }
}

export interface GridProps {
  columns: string[];
  numeric?: boolean[];
  rows: Value[][];
  view: GridView;
  empty?: string;
  onSort?: (sort: GridSort | undefined) => void;
  onRow?: (row: number, open: boolean) => void;
  selected?: number;
}

export function table({ columns, numeric, rows, view, empty, onSort, onRow, selected }: GridProps) {
  const hidden = new Set(view.hidden);
  const visible = columns.flatMap((_, i) => (hidden.has(i) ? [] : [i]));

  const header = visible.map((i) => {
    const name = columns[i]!;
    const sorted = view.sort?.column === i ? (view.sort.desc ? 'descending' : 'ascending') : 'none';
    const sort = () => onSort?.(nextSort(view, i));
    const next =
      sorted === 'none' ? 'sort ascending' : sorted === 'ascending' ? 'sort descending' : 'unsort';
    return h(
      'th',
      onSort
        ? {
            class: 'sortable',
            title: `${name}\nClick to ${next}`,
            tabIndex: 0,
            ariaSort: sorted,
            onclick: sort,
            onkeydown: (e: KeyboardEvent) => {
              if (e.key !== 'Enter' && e.key !== ' ') return;
              e.preventDefault();
              sort();
            },
          }
        : { title: name },
      h(
        'span',
        { class: 'th' },
        h('span', { class: 'name' }, name),
        onSort &&
          h('span', {
            class: `codicon codicon-arrow-${sorted === 'descending' ? 'down' : 'up'} sort${sorted === 'none' ? ' off' : ''}`,
            ariaHidden: 'true',
          }),
      ),
    );
  });

  const body = rows.length
    ? rows.map((row, index) =>
        h(
          'tr',
          onRow && {
            class: index === selected ? 'selected' : '',
            tabIndex: 0,
            onclick: () => onRow(index, false),
            ondblclick: () => onRow(index, true),
            onkeydown: (e: KeyboardEvent) => rowKey(e, index, onRow),
          },
          ...visible.map((c) => {
            const value = row[c] ?? null;
            return value === null
              ? h('td', { class: 'null' }, 'NULL')
              : h(
                  'td',
                  { class: numeric?.[c] ? 'num' : '', title: value.length > 60 ? value : '' },
                  value,
                );
          }),
        ),
      )
    : empty
      ? [h('tr', {}, h('td', { class: 'empty muted', colSpan: visible.length || 1 }, empty))]
      : [];

  return h(
    'table',
    { class: onRow && rows.length ? 'clickable' : '' },
    h('thead', {}, h('tr', {}, ...header)),
    h('tbody', {}, ...body),
  );
}

type Typing = { status: 'idle' } | { status: 'paused'; timer: ReturnType<typeof setTimeout> };

export function filterBox(value: string, onChange: (filter: string) => void, delay = 150) {
  let reported = value.trim();
  let typing: Typing = { status: 'idle' };
  const stopWaiting = () => {
    if (typing.status === 'paused') clearTimeout(typing.timer);
    typing = { status: 'idle' };
  };
  const waitForPause = () => {
    stopWaiting();
    typing = { status: 'paused', timer: setTimeout(report, delay) };
  };
  const clear = h('vscode-toolbar-button', {
    slot: 'content-after',
    icon: 'close',
    label: 'Clear filter',
    title: 'Clear filter (Escape)',
    hidden: !value,
    onclick: () => {
      field.value = '';
      report();
      field.focus();
    },
  });
  const field = h(
    'vscode-textfield',
    {
      class: 'filter',
      value,
      placeholder: 'Filter rows',
      title: 'Show rows where any visible column contains this text, ignoring case',
      ariaLabel: 'Filter rows',
      oninput: (e: InputEvent) => {
        clear.hidden = !field.value;
        if (!e.isComposing) waitForPause();
      },
      oncompositionend: waitForPause,
      onkeydown: (e: KeyboardEvent) => {
        if (e.isComposing) return;
        if (e.key === 'Enter') report();
        if (e.key === 'Escape' && field.value) {
          e.stopPropagation();
          field.value = '';
          report();
        }
      },
    },
    h('span', { slot: 'content-before', class: 'codicon codicon-filter', ariaHidden: 'true' }),
    clear,
  ) as HTMLInputElement;
  function report() {
    stopWaiting();
    clear.hidden = !field.value;
    const filter = field.value.trim();
    if (filter === reported) return;
    reported = filter;
    onChange(filter);
  }
  return field;
}

export function columnsButton(view: GridView, onclick: () => void, disabled = false) {
  const hidden = view.hidden.length;
  return h(
    'vscode-button',
    {
      icon: hidden ? 'eye-closed' : 'eye',
      title: hidden
        ? `${plural(hidden, 'column')} hidden. Choose columns to show`
        : 'Choose columns to show',
      secondary: true,
      disabled,
      onclick,
    },
    hidden ? `Columns (${count(hidden)} hidden)` : 'Columns',
  );
}
