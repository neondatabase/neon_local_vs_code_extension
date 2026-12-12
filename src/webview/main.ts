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
import { columnsButton, count, filterBox, plural, table as table_ } from './grid';
import type {
  Format,
  FormStatus,
  GridView,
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

const spinner = (text: string) => h('p', { class: 'muted row' }, h('vscode-progress-ring'), text);

type ResultsMessage = Extract<
  ToWebview,
  { type: 'idle' | 'running' | 'results' | 'error' | 'cancelled' }
>;

interface SetPanel {
  status: HTMLElement;
  columns: HTMLElement;
  csv: HTMLElement;
  json: HTMLElement;
  scroller: HTMLElement;
}

type ResultsScreen =
  | { status: 'message' }
  | {
      status: 'sets';
      run: number;
      panels: (SetPanel | undefined)[];
      summary: HTMLElement;
      content: HTMLElement;
    };

let resultsScreen: ResultsScreen = { status: 'message' };

function keptRows({ kept, total, rowCount }: ResultSet) {
  if (kept === 'all') return plural(total, 'row');
  return `first ${count(total)}${rowCount === null ? '' : ` of ${count(rowCount)}`} rows`;
}

function setStatus(set: ResultSet) {
  const { kept, matched, rows, view } = set;
  const shown = keptRows(set);
  const text = view.filter
    ? `${count(matched)} of ${kept === 'all' ? '' : 'the '}${shown} match`
    : `${shown[0]!.toUpperCase()}${shown.slice(1)}`;
  const parts = [text];
  if (matched > rows.length) parts.push(`showing the first ${count(rows.length)}`);
  if (kept === 'first') parts.push('add a LIMIT or WHERE to see other rows');
  return parts.join(' · ');
}

function updateSet(panel: SetPanel, set: ResultSet, run: number, index: number) {
  const narrowed = set.view.filter || set.view.hidden.length || set.view.sort;
  const what = `Export ${plural(set.matched, 'row')}`;
  const how = narrowed ? ', with the filter, sort, and hidden columns applied' : '';
  panel.status.textContent = setStatus(set);
  panel.columns.replaceChildren(
    columnsButton(set.view, () => send({ type: 'columns', run, set: index })),
  );
  panel.csv.title = `${what} as CSV${how}`;
  panel.json.title = `${what} as JSON${how}`;
  panel.scroller.replaceChildren(
    table_({
      columns: set.columns,
      numeric: set.numeric,
      rows: set.rows,
      view: set.view,
      empty: set.total ? 'No rows match the filter.' : 'No rows.',
      onSort: (sort) => send({ type: 'sort', run, set: index, sort }),
    }),
  );
}

function resultSet(set: ResultSet, run: number, index: number) {
  if (!set.columns.length) {
    return [
      h('p', { class: 'muted' }, `${set.command} ${set.rowCount ?? ''}`.trim()),
      undefined,
    ] as const;
  }
  const exportAs = (format: Format, icon: string) =>
    h('vscode-toolbar-button', {
      icon,
      label: `Export ${format.toUpperCase()}`,
      onclick: () => send({ type: 'export', set: index, format }),
    });
  const panel: SetPanel = {
    status: h('span', { class: 'muted' }),
    columns: h('span', { class: 'row' }),
    csv: exportAs('csv', 'export'),
    json: exportAs('json', 'json'),
    scroller: h('div', { class: 'grid' }),
  };
  updateSet(panel, set, run, index);
  const filter = filterBox(set.view.filter, (text) =>
    send({ type: 'filter', run, set: index, filter: text }),
  );
  const element = h(
    'div',
    { class: 'set' },
    h(
      'div',
      { class: 'toolbar' },
      filter,
      panel.status,
      h('span', { class: 'spacer' }),
      panel.columns,
      panel.csv,
      panel.json,
    ),
    panel.scroller,
  );
  return [element, panel] as const;
}

const note = (text: string) => h('p', { class: 'muted row' }, text);

function cancelButton() {
  const stop: HTMLElement = h(
    'vscode-toolbar-button',
    {
      icon: 'debug-stop',
      label: 'Cancel',
      onclick: () => {
        stop.replaceWith(h('span', {}, 'Cancelling…'));
        send({ type: 'cancel' });
      },
    },
    'Cancel',
  );
  return stop;
}

const running = (title: string) => [
  h('vscode-progress-ring'),
  `Running on ${title}…`,
  cancelButton(),
];
const noticeLines = (notices: string[]) => notices.map((text) => h('p', { class: 'muted' }, text));

function results(message: ResultsMessage) {
  if (message.type === 'running' && resultsScreen.status === 'sets') {
    resultsScreen.summary.replaceChildren(...running(message.title));
    resultsScreen.content.classList.add('stale');
    return;
  }
  resultsScreen = { status: 'message' };
  switch (message.type) {
    case 'idle':
      return render(note('Run SQL (Ctrl/Cmd+Enter) to see results here.'));
    case 'running':
      return render(h('p', { class: 'muted row summary' }, ...running(message.title)));
    case 'cancelled':
      return render(note(`Cancelled the query on ${message.title}.`));
    case 'error':
      return render(note(message.title), errorBox(message.error), ...noticeLines(message.notices));
    case 'results': {
      const { sets, run } = message;
      const built = sets.map((set, i) => resultSet(set, run, i));
      const summary = h(
        'p',
        { class: 'muted row summary' },
        `${message.title} · ${plural(sets.length, 'statement')} · ${Math.round(message.durationMs)} ms`,
      );
      const content =
        sets.length === 1
          ? built[0]![0]
          : h(
              'vscode-tabs',
              { panel: true },
              ...sets.flatMap((set, i) => [
                h('vscode-tab-header', { slot: 'header' }, `${i + 1}: ${set.command}`),
                h('vscode-tab-panel', {}, built[i]![0]),
              ]),
            );
      resultsScreen = {
        status: 'sets',
        run,
        panels: built.map(([, panel]) => panel),
        summary,
        content,
      };
      return render(
        h('div', { class: 'screen' }, summary, ...noticeLines(message.notices), content),
      );
    }
  }
}

function resultSetMessage({ run, index, set }: Extract<ToWebview, { type: 'resultSet' }>) {
  if (resultsScreen.status !== 'sets' || resultsScreen.run !== run) return;
  const panel = resultsScreen.panels[index];
  if (!panel) return;
  const left = panel.scroller.scrollLeft;
  updateSet(panel, set, run, index);
  panel.scroller.scrollTo(left, 0);
}

type TableMessage = Extract<ToWebview, { type: 'table' }>;

interface TableScreen {
  title: HTMLElement;
  actions: HTMLElement;
  notices: HTMLElement;
  scroller: HTMLElement;
  footer: HTMLElement;
  showingRows: string;
}

interface EditView {
  save: HTMLButtonElement;
  cancel: HTMLButtonElement;
  status: HTMLElement;
}

type Mode =
  | { kind: 'starting' }
  | { kind: 'browse'; table: TableMessage; screen: TableScreen; selected?: number }
  | {
      kind: 'edit';
      table: TableMessage;
      row?: Value[];
      changed: Row;
      save: FormStatus;
      view: EditView;
    };

let mode: Mode = { kind: 'starting' };

const NUMERIC_TYPE = /^(smallint|integer|bigint|numeric|real|double precision)\b/;

const keyOf = (row: Value[], columns: TableColumn[]): Row =>
  Object.fromEntries(columns.flatMap((c, i) => (c.pk ? [[c.name, row[i] ?? null]] : [])));

function browse(table: TableMessage) {
  mode = { kind: 'browse', table, screen: tableScreen(table.view) };
  showTable();
}

function tableMessage(message: Extract<ToWebview, { type: 'table' | 'saved' | 'saveFailed' }>) {
  switch (message.type) {
    case 'table':
      switch (mode.kind) {
        case 'starting':
          return browse(message);
        case 'browse':
          mode = {
            ...mode,
            table: message,
            selected: message.status === 'ready' ? undefined : mode.selected,
          };
          return showTable();
        case 'edit':
          mode = { ...mode, table: message };
          return;
      }
      return;
    case 'saved':
      if (mode.kind !== 'starting') browse(mode.table);
      return;
    case 'saveFailed':
      if (mode.kind !== 'edit') return;
      mode = { ...mode, save: { status: 'failed', error: message.error } };
      return updateEdit();
  }
}

const go = (to: number, size: number) => send({ type: 'page', page: to, pageSize: size });

const rowsKey = (data: TableData, view: GridView) =>
  JSON.stringify([data.page, data.pageSize, view.sort, view.filter]);

function tableScreen(view: GridView): TableScreen {
  const filter = filterBox(view.filter, (text) => send({ type: 'filter', filter: text }), 250);
  const screen: TableScreen = {
    title: h('strong'),
    actions: h('span', { class: 'row' }),
    notices: h('div'),
    scroller: h('div', { class: 'grid' }),
    footer: h('div', { class: 'toolbar footer' }),
    showingRows: '',
  };
  render(
    h(
      'div',
      { class: 'screen' },
      h(
        'div',
        { class: 'toolbar' },
        screen.title,
        filter,
        h('span', { class: 'spacer' }),
        screen.actions,
      ),
      screen.notices,
      screen.scroller,
      screen.footer,
    ),
  );
  return screen;
}

function showTable() {
  if (mode.kind !== 'browse') return;
  const { table: state, selected, screen: parts } = mode;
  const { data, view } = state;
  const busy = state.status === 'loading';
  const current = state.status === 'ready';
  const editable = !!data && !data.readOnly;

  const pick = (index: number, open: boolean) => {
    if (mode.kind !== 'browse' || mode.table.status !== 'ready' || !data) return;
    mode = { ...mode, selected: index };
    if (open) return edit(data.rows[index]);
    for (const [i, tr] of parts.scroller.querySelectorAll('tbody tr').entries()) {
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
          !current || selected === undefined,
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
          !current || selected === undefined,
        ),
      ]
    : [];

  parts.title.textContent = state.title;
  parts.actions.replaceChildren(
    ...[
      editable && button('add', 'Add Row', () => edit(), !current),
      ...rowActions,
      data && columnsButton(view, () => send({ type: 'columns' }), busy),
      button('refresh', 'Refresh', () => send({ type: 'refresh' }), busy),
    ].filter((b): b is HTMLElement => !!b),
  );

  parts.notices.replaceChildren(
    ...[
      state.status === 'failed' && errorBox(state.error),
      !data && busy && spinner(state.activity),
      data?.readOnly && h('p', { class: 'muted' }, data.readOnly),
      state.status === 'ready' && state.notice && errorBox(state.notice),
    ].filter((n): n is HTMLElement => !!n),
  );

  parts.scroller.hidden = !data;
  parts.scroller.classList.toggle('stale', busy);
  parts.scroller.classList.toggle('outdated', state.status === 'failed');
  if (data) {
    const { scrollLeft, scrollTop } = parts.scroller;
    const rows = rowsKey(data, view);
    const newRows = current && rows !== parts.showingRows;
    if (current) parts.showingRows = rows;
    parts.scroller.replaceChildren(
      table_({
        columns: data.columns.map((c) => c.name),
        numeric: data.columns.map((c) => NUMERIC_TYPE.test(c.type)),
        rows: data.rows,
        view,
        empty: view.filter
          ? data.page > 0
            ? 'No more rows match the filter.'
            : 'No rows match the filter.'
          : data.page > 0
            ? 'No more rows.'
            : 'No rows.',
        onSort: (sort) => send({ type: 'sort', sort }),
        onRow: data.readOnly || state.status === 'failed' ? undefined : pick,
        selected,
      }),
    );
    parts.scroller.scrollTo(scrollLeft, newRows ? 0 : scrollTop);
  }

  parts.footer.replaceChildren(
    ...(data
      ? [
          busy
            ? h('span', { class: 'muted row' }, h('vscode-progress-ring'), state.activity)
            : h(
                'span',
                { class: 'muted row' },
                data.rows.length
                  ? `Rows ${count(data.page * data.pageSize + 1)}–${count(data.page * data.pageSize + data.rows.length)}${view.filter ? ' matching the filter' : ''}`
                  : '',
              ),
          h('span', { class: 'spacer' }),
          h('span', { class: 'muted' }, 'Rows per page'),
          h(
            'vscode-single-select',
            {
              disabled: busy,
              label: 'Rows per page',
              position: 'above',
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
        ]
      : []),
  );
}

function edit(row?: Value[]) {
  if (mode.kind !== 'browse') return;
  const { table } = mode;
  const { data } = table;
  if (!data) return;
  const { columns } = data;
  const changed: Row = {};
  const fields = columns.map((column, i) => {
    const original = row ? (row[i] ?? null) : undefined;
    const required = !column.nullable && !column.hasDefault && !column.generated;
    const change = (value: Value) => {
      if (row ? value === original : value === '') delete changed[column.name];
      else changed[column.name] = value;
    };
    const input = h('vscode-textfield', {
      value: original ?? '',
      label: column.name,
      disabled: column.generated,
      placeholder: original === null ? 'NULL' : !row && column.hasDefault ? 'DEFAULT' : '',
      oninput: (e: Event) => {
        change((e.target as HTMLInputElement).value);
        (nullBox as HTMLInputElement).checked = false;
        input.classList.remove('null');
        updateEdit();
      },
    });
    const nullBox = h('vscode-checkbox', {
      label: 'NULL',
      checked: original === null,
      onchange: (e: Event) => {
        const isNull = (e.target as HTMLInputElement).checked;
        change(isNull ? null : (input as HTMLInputElement).value);
        input.classList.toggle('null', isNull);
        updateEdit();
      },
    });
    if (!column.nullable || column.generated) nullBox.classList.add('placeholder');
    return h(
      'label',
      { class: 'field' },
      h(
        'span',
        {},
        column.name,
        h(
          'span',
          { class: 'muted' },
          ` ${column.type}${column.pk ? ' · primary key' : ''}${column.generated ? ' · generated' : ''}${required ? ' · required' : ''}`,
        ),
      ),
      h('div', { class: 'row' }, input, nullBox),
    );
  });
  const save = () => {
    if (mode.kind !== 'edit' || mode.save.status === 'submitting') return;
    mode = { ...mode, save: { status: 'submitting' } };
    updateEdit();
    if (!row) return send({ type: 'insert', values: changed });
    send({ type: 'update', key: keyOf(row, columns), values: changed });
  };
  const cancel = () => {
    if (mode.kind === 'edit') browse(mode.table);
  };
  const view: EditView = {
    save: h('vscode-button', { onclick: save }, row ? 'Save' : 'Insert') as HTMLButtonElement,
    cancel: h('vscode-button', { secondary: true, onclick: cancel }, 'Cancel') as HTMLButtonElement,
    status: h('div', { class: 'status' }),
  };
  mode = { kind: 'edit', table, row, changed, save: { status: 'editing' }, view };
  render(
    h('h2', {}, row ? 'Edit Row' : 'Add Row'),
    h('p', { class: 'muted' }, table.title),
    h('div', { class: 'form' }, ...fields),
    h('div', { class: 'row' }, view.save, view.cancel),
    view.status,
  );
  updateEdit();
}

function updateEdit() {
  if (mode.kind !== 'edit') return;
  const { view, save, row, changed } = mode;
  const saving = save.status === 'submitting';
  view.save.disabled = saving || (!!row && !Object.keys(changed).length);
  view.cancel.disabled = saving;
  view.status.replaceChildren(
    saving ? spinner(row ? 'Saving…' : 'Inserting…') : '',
    save.status === 'failed' ? errorBox(save.error) : '',
  );
  if (save.status === 'failed') view.status.scrollIntoView({ block: 'nearest' });
}

window.addEventListener('message', ({ data }: MessageEvent<ToWebview>) => {
  switch (data.type) {
    case 'table':
    case 'saved':
    case 'saveFailed':
      return tableMessage(data);
    case 'resultSet':
      return resultSetMessage(data);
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
