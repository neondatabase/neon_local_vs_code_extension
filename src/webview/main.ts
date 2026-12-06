import '@vscode/codicons/dist/codicon.css';
import '@vscode-elements/elements/dist/vscode-button/index.js';
import '@vscode-elements/elements/dist/vscode-checkbox/index.js';
import '@vscode-elements/elements/dist/vscode-textarea/index.js';
import '@vscode-elements/elements/dist/vscode-option/index.js';
import '@vscode-elements/elements/dist/vscode-progress-ring/index.js';
import '@vscode-elements/elements/dist/vscode-single-select/index.js';
import '@vscode-elements/elements/dist/vscode-tab-header/index.js';
import '@vscode-elements/elements/dist/vscode-tab-panel/index.js';
import '@vscode-elements/elements/dist/vscode-tabs/index.js';
import '@vscode-elements/elements/dist/vscode-textfield/index.js';
import '@vscode-elements/elements/dist/vscode-toolbar-button/index.js';
import styles from './styles.css?inline';
import { button, errorBox, h, render, send } from './dom';
import { form as showForm, formMessage } from './form';
import type {
  QueryError,
  ResultSet,
  Row,
  TableColumn,
  TableData,
  ToWebview,
  Value,
} from './protocol';

const sheet = new CSSStyleSheet();
sheet.replaceSync(styles);
document.adoptedStyleSheets = [sheet];

function grid(
  columns: string[],
  rows: Value[][],
  onRow?: (row: number, open: boolean) => void,
  selected?: number,
  stale = false,
) {
  return h(
    'div',
    { class: stale ? 'grid stale' : 'grid' },
    h(
      'table',
      { class: onRow ? 'clickable' : '' },
      h('thead', {}, h('tr', {}, ...columns.map((name) => h('th', { title: name }, name)))),
      h(
        'tbody',
        {},
        ...rows.map((row, index) =>
          h(
            'tr',
            onRow && {
              class: index === selected ? 'selected' : '',
              onclick: () => onRow(index, false),
              ondblclick: () => onRow(index, true),
            },
            ...row.map((value) =>
              value === null
                ? h('td', { class: 'null' }, 'NULL')
                : h('td', { title: value.length > 60 ? value : '' }, value),
            ),
          ),
        ),
      ),
    ),
  );
}

function resultSet(set: ResultSet, index: number) {
  if (!set.columns.length) {
    return h('p', { class: 'muted' }, `${set.command} ${set.rowCount ?? ''}`.trim());
  }
  const shown = set.rows.length;
  return h(
    'div',
    { class: 'set' },
    h(
      'div',
      { class: 'toolbar' },
      h(
        'span',
        { class: 'muted' },
        `${shown + set.hiddenRows} rows`,
        set.hiddenRows > 0 && ` (showing the first ${shown}; export includes all)`,
      ),
      h('span', { class: 'spacer' }),
      h('vscode-toolbar-button', {
        icon: 'export',
        label: 'Export CSV',
        title: 'Export CSV',
        onclick: () => send({ type: 'export', set: index, format: 'csv' }),
      }),
      h('vscode-toolbar-button', {
        icon: 'json',
        label: 'Export JSON',
        title: 'Export JSON',
        onclick: () => send({ type: 'export', set: index, format: 'json' }),
      }),
    ),
    grid(set.columns, set.rows),
  );
}

type ResultsMessage = Extract<
  ToWebview,
  { type: 'idle' | 'running' | 'results' | 'error' | 'cancelled' }
>;

const spinner = (text: string) => h('p', { class: 'muted row' }, h('vscode-progress-ring'), text);

function results(message: ResultsMessage) {
  switch (message.type) {
    case 'idle':
      return render(h('p', { class: 'muted' }, 'Run SQL (Ctrl/Cmd+Enter) to see results here.'));
    case 'running':
      return render(spinner(`Running on ${message.title}…`));
    case 'cancelled':
      return render(h('p', { class: 'muted' }, `Cancelled the query on ${message.title}.`));
    case 'error':
      return render(h('p', { class: 'muted' }, message.title), errorBox(message.error));
    case 'results': {
      const { sets } = message;
      const summary = `${message.title} · ${sets.length === 1 ? '1 statement' : `${sets.length} statements`} · ${Math.round(message.durationMs)} ms`;
      if (sets.length === 1)
        return render(h('p', { class: 'muted' }, summary), resultSet(sets[0]!, 0));
      return render(
        h('p', { class: 'muted' }, summary),
        h(
          'vscode-tabs',
          { panel: true },
          ...sets.flatMap((set, i) => [
            h('vscode-tab-header', { slot: 'header' }, `${i + 1}: ${set.command}`),
            h('vscode-tab-panel', {}, resultSet(set, i)),
          ]),
        ),
      );
    }
  }
}

type TableMessage = Extract<ToWebview, { type: 'table' }>;
type Mode =
  | { kind: 'browse'; selected?: number }
  | { kind: 'edit'; row?: Value[]; changed: Row; saving: boolean; error?: QueryError };

let table: TableMessage | undefined;
let mode: Mode = { kind: 'browse' };
let editView: { save: HTMLElement; cancel: HTMLElement; status: HTMLElement } | undefined;

const keyOf = (row: Value[], columns: TableColumn[]): Row =>
  Object.fromEntries(columns.flatMap((c, i) => (c.pk ? [[c.name, row[i] ?? null]] : [])));

const dataOf = (message: TableMessage): TableData | undefined =>
  message.status === 'failed' ? undefined : message.data;

function tableMessage(message: Extract<ToWebview, { type: 'table' | 'saved' | 'saveFailed' }>) {
  switch (message.type) {
    case 'table':
      table = message;
      if (mode.kind === 'browse') {
        if (message.status === 'ready') mode = { kind: 'browse' };
        showTable();
      }
      return;
    case 'saved':
      mode = { kind: 'browse' };
      return showTable();
    case 'saveFailed':
      if (mode.kind !== 'edit') return;
      mode = { ...mode, saving: false, error: message.error };
      return updateEdit();
  }
}

const go = (to: number, size: number) => send({ type: 'page', page: to, pageSize: size });

function showTable() {
  if (!table || mode.kind !== 'browse') return;
  const state = table;
  const data = dataOf(state);
  const busy = state.status === 'loading';
  const selected = mode.selected;
  const editable = !!data && !data.readOnly;

  const pick = (index: number, open: boolean) => {
    if (busy || !data) return;
    mode = { kind: 'browse', selected: index };
    if (open) return edit(data.rows[index]);
    for (const [i, tr] of document.querySelectorAll('tbody tr').entries()) {
      tr.classList.toggle('selected', i === index);
    }
    for (const b of rowActions) (b as HTMLButtonElement).disabled = false;
  };

  const chosen = () => (mode.kind === 'browse' ? mode.selected : undefined);
  const rowActions = editable
    ? [
        button(
          'edit',
          'Edit',
          () => {
            const index = chosen();
            if (index !== undefined) edit(data.rows[index]);
          },
          busy || selected === undefined,
        ),
        button(
          'trash',
          'Delete',
          () => {
            const index = chosen();
            if (index !== undefined) {
              send({ type: 'delete', key: keyOf(data.rows[index]!, data.columns) });
            }
          },
          busy || selected === undefined,
        ),
      ]
    : [];

  const toolbar = h(
    'div',
    { class: 'toolbar' },
    h('strong', {}, state.title),
    busy && data && h('span', { class: 'muted row' }, h('vscode-progress-ring'), state.activity),
    h('span', { class: 'spacer' }),
    editable && button('add', 'Add Row', () => edit(), busy),
    ...rowActions,
    button('refresh', 'Refresh', () => send({ type: 'refresh' }), busy),
  );

  const body = (() => {
    switch (state.status) {
      case 'failed':
        return [errorBox(state.error)];
      case 'loading':
      case 'ready':
        if (!data) return [spinner(state.status === 'loading' ? state.activity : '')];
        return [
          data.readOnly && h('p', { class: 'muted' }, data.readOnly),
          state.status === 'ready' && state.notice && errorBox(state.notice),
          grid(
            data.columns.map((c) => c.name),
            data.rows,
            data.readOnly ? undefined : pick,
            selected,
            busy,
          ),
        ];
    }
  })();

  const footer =
    data &&
    h(
      'div',
      { class: 'toolbar' },
      h(
        'span',
        { class: 'muted' },
        data.rows.length
          ? `Rows ${data.page * data.pageSize + 1}–${data.page * data.pageSize + data.rows.length}`
          : data.page > 0
            ? 'No more rows'
            : 'No rows',
      ),
      h('span', { class: 'spacer' }),
      h('span', { class: 'muted' }, 'Rows per page'),
      h(
        'vscode-single-select',
        {
          disabled: busy,
          onchange: (e: Event) => go(0, Number((e.target as HTMLInputElement).value)),
        },
        ...[25, 50, 100, 500].map((n) =>
          h('vscode-option', { value: String(n), selected: n === data.pageSize }, String(n)),
        ),
      ),
      button(
        'chevron-left',
        'Previous',
        () => go(data.page - 1, data.pageSize),
        busy || data.page === 0,
      ),
      button(
        'chevron-right',
        'Next',
        () => go(data.page + 1, data.pageSize),
        busy || !data.hasMore,
      ),
    );

  const scroll = document.querySelector('.grid');
  const [top, left] = scroll ? [scroll.scrollTop, scroll.scrollLeft] : [0, 0];
  render(toolbar, ...body, footer);
  const next = document.querySelector('.grid');
  if (next) next.scrollTo(left, top);
}

function edit(row?: Value[]) {
  const data = table && dataOf(table);
  if (!table || !data) return;
  const { columns } = data;
  const current: Extract<Mode, { kind: 'edit' }> = {
    kind: 'edit',
    row,
    changed: {},
    saving: false,
  };
  mode = current;
  const fields = columns.map((column, i) => {
    const original = row ? (row[i] ?? null) : undefined;
    const input = h('vscode-textfield', {
      value: original ?? '',
      placeholder: original === null ? 'NULL' : !row && column.hasDefault ? 'DEFAULT' : '',
      oninput: (e: Event) => {
        current.changed[column.name] = (e.target as HTMLInputElement).value;
        (nullBox as HTMLInputElement).checked = false;
      },
    });
    const nullBox = h('vscode-checkbox', {
      label: 'NULL',
      checked: original === null,
      onchange: (e: Event) => {
        const isNull = (e.target as HTMLInputElement).checked;
        current.changed[column.name] = isNull ? null : (input as HTMLInputElement).value;
      },
    });
    if (!column.nullable) nullBox.classList.add('placeholder');
    return h(
      'label',
      { class: 'field' },
      h(
        'span',
        {},
        column.name,
        h('span', { class: 'muted' }, ` ${column.type}${column.pk ? ' · primary key' : ''}`),
      ),
      h('div', { class: 'row' }, input, nullBox),
    );
  });
  const save = () => {
    if (current.saving) return;
    mode = Object.assign(current, { saving: true, error: undefined });
    updateEdit();
    if (!row) return send({ type: 'insert', values: current.changed });
    send({ type: 'update', key: keyOf(row, columns), values: current.changed });
  };
  const cancel = () => {
    mode = { kind: 'browse' };
    showTable();
  };
  editView = {
    save: h('vscode-button', { onclick: save }, row ? 'Save' : 'Insert'),
    cancel: h('vscode-button', { secondary: true, onclick: cancel }, 'Cancel'),
    status: h('div'),
  };
  render(
    h(
      'div',
      { class: 'toolbar' },
      h('strong', {}, row ? 'Edit Row' : 'Add Row'),
      h('span', { class: 'muted' }, table.title),
    ),
    h('div', { class: 'form' }, ...fields),
    editView.status,
    h('div', { class: 'row' }, editView.save, editView.cancel),
  );
}

function updateEdit() {
  if (mode.kind !== 'edit' || !editView) return;
  (editView.save as HTMLButtonElement).disabled = mode.saving;
  (editView.cancel as HTMLButtonElement).disabled = mode.saving;
  editView.status.replaceChildren(
    mode.saving ? spinner(mode.row ? 'Saving…' : 'Inserting…') : '',
    mode.error ? errorBox(mode.error) : '',
  );
}

window.addEventListener('message', ({ data }: MessageEvent<ToWebview>) => {
  switch (data.type) {
    case 'table':
    case 'saved':
    case 'saveFailed':
      return tableMessage(data);
    case 'form':
      return showForm(data);
    case 'preview':
    case 'formState':
      return formMessage(data);
    default:
      return results(data);
  }
});
const view = document.body.dataset.view;
if (view === 'results') results({ type: 'idle' });
else render(spinner('Loading…'));
send({ type: 'ready' });
