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
import type { ResultSet, Row, TableColumn, ToWebview, Value } from './protocol';

const sheet = new CSSStyleSheet();
sheet.replaceSync(styles);
document.adoptedStyleSheets = [sheet];

function grid(columns: string[], rows: Value[][], onRow?: (row: number, open: boolean) => void) {
  return h(
    'div',
    { class: 'grid' },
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

function results(message: ToWebview) {
  switch (message.type) {
    case 'idle':
      return render(h('p', { class: 'muted' }, 'Run SQL (Ctrl/Cmd+Enter) to see results here.'));
    case 'running':
      return render(
        h('p', { class: 'muted row' }, h('vscode-progress-ring'), `Running on ${message.title}…`),
      );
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
    default:
      return undefined;
  }
}

type TableMessage = Extract<ToWebview, { type: 'table' }>;
let table: TableMessage | undefined;
let selected: number | undefined;

const keyOf = (row: Value[], columns: TableColumn[]): Row =>
  Object.fromEntries(columns.flatMap((c, i) => (c.pk ? [[c.name, row[i] ?? null]] : [])));

function showTable(message: TableMessage) {
  table = message;
  selected = undefined;
  const { columns, rows, page, pageSize, readOnly } = message;
  const go = (to: number, size = pageSize) => send({ type: 'page', page: to, pageSize: size });
  const editSelected = () => selected !== undefined && form(rows[selected]);
  const deleteSelected = () =>
    selected !== undefined && send({ type: 'delete', key: keyOf(rows[selected]!, columns) });

  const edit = h(
    'vscode-button',
    { icon: 'edit', secondary: true, disabled: true, onclick: editSelected },
    'Edit',
  );
  const remove = h(
    'vscode-button',
    { icon: 'trash', secondary: true, disabled: true, onclick: deleteSelected },
    'Delete',
  );
  const size = h(
    'vscode-single-select',
    { onchange: (e: Event) => go(0, Number((e.target as HTMLInputElement).value)) },
    ...[25, 50, 100, 500].map((n) =>
      h('vscode-option', { value: String(n), selected: n === pageSize }, String(n)),
    ),
  );
  const first = page * pageSize + 1;
  const body = grid(
    columns.map((c) => c.name),
    rows,
    readOnly
      ? undefined
      : (index, open) => {
          selected = index;
          for (const [i, tr] of document.querySelectorAll('tbody tr').entries()) {
            tr.classList.toggle('selected', i === index);
          }
          (edit as HTMLButtonElement).disabled = false;
          (remove as HTMLButtonElement).disabled = false;
          if (open) editSelected();
        },
  );

  render(
    h(
      'div',
      { class: 'toolbar' },
      h('strong', {}, message.title),
      h('span', { class: 'spacer' }),
      !readOnly && !message.error && button('add', 'Add Row', () => form()),
      !readOnly && !message.error && edit,
      !readOnly && !message.error && remove,
      button('refresh', 'Refresh', () => go(page)),
    ),
    readOnly && h('p', { class: 'muted' }, readOnly),
    message.error ? errorBox(message.error) : body,
    h(
      'div',
      { class: 'toolbar' },
      h(
        'span',
        { class: 'muted' },
        rows.length ? `Rows ${first}–${first + rows.length - 1}` : 'No rows',
      ),
      h('span', { class: 'spacer' }),
      h('span', { class: 'muted' }, 'Rows per page'),
      size,
      button('chevron-left', 'Previous', () => go(page - 1), page === 0),
      button('chevron-right', 'Next', () => go(page + 1), !message.hasMore),
    ),
  );
}

function form(row?: Value[]) {
  if (!table) return;
  const { columns } = table;
  const changed: Row = {};
  const fields = columns.map((column, i) => {
    const original = row ? (row[i] ?? null) : undefined;
    const input = h('vscode-textfield', {
      value: original ?? '',
      placeholder: original === null ? 'NULL' : !row && column.hasDefault ? 'DEFAULT' : '',
      oninput: (e: Event) => {
        changed[column.name] = (e.target as HTMLInputElement).value;
        (nullBox as HTMLInputElement).checked = false;
      },
    });
    const nullBox = h('vscode-checkbox', {
      label: 'NULL',
      checked: original === null,
      onchange: (e: Event) => {
        const isNull = (e.target as HTMLInputElement).checked;
        if (isNull) changed[column.name] = null;
        else changed[column.name] = (input as HTMLInputElement).value;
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
    if (!row) return send({ type: 'insert', values: changed });
    send({ type: 'update', key: keyOf(row, columns), values: changed });
  };
  render(
    h(
      'div',
      { class: 'toolbar' },
      h('strong', {}, row ? 'Edit Row' : 'Add Row'),
      h('span', { class: 'muted' }, table.title),
    ),
    h('div', { class: 'form' }, ...fields),
    h(
      'div',
      { class: 'row' },
      h('vscode-button', { onclick: save }, row ? 'Save' : 'Insert'),
      h('vscode-button', { secondary: true, onclick: () => table && showTable(table) }, 'Cancel'),
    ),
  );
}

window.addEventListener('message', ({ data }: MessageEvent<ToWebview>) => {
  if (data.type === 'table') showTable(data);
  else if (data.type === 'form') showForm(data);
  else if (data.type === 'preview' || data.type === 'formState') formMessage(data);
  else results(data);
});
if (document.body.dataset.view === 'results') results({ type: 'idle' });
send({ type: 'ready' });
