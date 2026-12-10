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
  GridView,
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

function setStatus(set: ResultSet) {
  const { total, matched, rows, view } = set;
  const text = view.filter
    ? `${count(matched)} of ${plural(total, 'row')} match`
    : plural(total, 'row');
  return matched > rows.length ? `${text} · showing the first ${count(rows.length)}` : text;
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
const noticeLines = (notices: string[]) => notices.map((text) => h('p', { class: 'muted' }, text));

function results(message: ResultsMessage) {
  if (message.type === 'running' && resultsScreen.status === 'sets') {
    resultsScreen.summary.replaceChildren(
      h('vscode-progress-ring'),
      `Running on ${message.title}…`,
    );
    resultsScreen.content.classList.add('stale');
    return;
  }
  resultsScreen = { status: 'message' };
  switch (message.type) {
    case 'idle':
      return render(note('Run SQL (Ctrl/Cmd+Enter) to see results here.'));
    case 'running':
      return render(spinner(`Running on ${message.title}…`));
    case 'cancelled':
      return render(note(`Cancelled the query on ${message.title}.`));
    case 'error':
      return render(note(message.title), errorBox(message.error), ...noticeLines(message.notices));
    case 'results': {
      const { sets, run } = message;
      const built = sets.map((set, i) => resultSet(set, run, i));
      const summary = note(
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

type Mode =
  | { kind: 'starting' }
  | { kind: 'browse'; screen: TableScreen; selected?: number }
  | { kind: 'edit'; row?: Value[]; changed: Row; saving: boolean; error?: QueryError };

let table: TableMessage | undefined;
let mode: Mode = { kind: 'starting' };
let editView: { save: HTMLElement; cancel: HTMLElement; status: HTMLElement } | undefined;

const NUMERIC_TYPE = /^(smallint|integer|bigint|numeric|real|double precision)\b/;

const keyOf = (row: Value[], columns: TableColumn[]): Row =>
  Object.fromEntries(columns.flatMap((c, i) => (c.pk ? [[c.name, row[i] ?? null]] : [])));

const dataOf = (message: TableMessage): TableData | undefined =>
  message.status === 'failed' ? undefined : message.data;

function browse(message: TableMessage) {
  mode = { kind: 'browse', screen: tableScreen(message.view) };
  showTable();
}

function tableMessage(message: Extract<ToWebview, { type: 'table' | 'saved' | 'saveFailed' }>) {
  switch (message.type) {
    case 'table':
      table = message;
      switch (mode.kind) {
        case 'starting':
          return browse(message);
        case 'browse':
          if (message.status === 'ready') mode = { kind: 'browse', screen: mode.screen };
          return showTable();
        case 'edit':
          return;
      }
      return;
    case 'saved':
      return table && browse(table);
    case 'saveFailed':
      if (mode.kind !== 'edit') return;
      mode = { ...mode, saving: false, error: message.error };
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
  if (!table || mode.kind !== 'browse') return;
  const state = table;
  const data = dataOf(state);
  const busy = state.status === 'loading';
  const { view } = state;
  const { selected, screen: parts } = mode;
  const editable = !!data && !data.readOnly;

  const pick = (index: number, open: boolean) => {
    if (busy || !data) return;
    mode = { kind: 'browse', screen: parts, selected: index };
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

  parts.title.textContent = state.title;
  parts.actions.replaceChildren(
    ...[
      editable && button('add', 'Add Row', () => edit(), busy),
      ...rowActions,
      data && columnsButton(view, () => send({ type: 'columns' }), busy),
      button('refresh', 'Refresh', () => send({ type: 'refresh' }), busy),
    ].filter((b): b is HTMLElement => !!b),
  );

  parts.notices.replaceChildren(
    ...[
      state.status === 'failed' && errorBox(state.error),
      !data && state.status === 'loading' && spinner(state.activity),
      data?.readOnly && h('p', { class: 'muted' }, data.readOnly),
      state.status === 'ready' && state.notice && errorBox(state.notice),
    ].filter((n): n is HTMLElement => !!n),
  );

  parts.scroller.hidden = !data;
  parts.scroller.classList.toggle('stale', busy);
  if (data) {
    const { scrollLeft, scrollTop } = parts.scroller;
    const rows = rowsKey(data, view);
    const newRows = !busy && rows !== parts.showingRows;
    if (!busy) parts.showingRows = rows;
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
        onRow: data.readOnly ? undefined : pick,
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
    const required = !column.nullable && !column.hasDefault && !column.generated;
    const change = (value: Value) => {
      if (row ? value === original : value === '') delete current.changed[column.name];
      else current.changed[column.name] = value;
    };
    const input = h('vscode-textfield', {
      value: original ?? '',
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
    if (current.saving) return;
    mode = Object.assign(current, { saving: true, error: undefined });
    updateEdit();
    if (!row) return send({ type: 'insert', values: current.changed });
    send({ type: 'update', key: keyOf(row, columns), values: current.changed });
  };
  const cancel = () => table && browse(table);
  editView = {
    save: h('vscode-button', { onclick: save }, row ? 'Save' : 'Insert'),
    cancel: h('vscode-button', { secondary: true, onclick: cancel }, 'Cancel'),
    status: h('div', { class: 'status' }),
  };
  render(
    h('h2', {}, row ? 'Edit Row' : 'Add Row'),
    h('p', { class: 'muted' }, table.title),
    h('div', { class: 'form' }, ...fields),
    h('div', { class: 'row' }, editView.save, editView.cancel),
    editView.status,
  );
  updateEdit();
}

function updateEdit() {
  if (mode.kind !== 'edit' || !editView) return;
  const unchanged = !!mode.row && !Object.keys(mode.changed).length;
  (editView.save as HTMLButtonElement).disabled = mode.saving || unchanged;
  (editView.cancel as HTMLButtonElement).disabled = mode.saving;
  editView.status.replaceChildren(
    mode.saving ? spinner(mode.row ? 'Saving…' : 'Inserting…') : '',
    mode.error ? errorBox(mode.error) : '',
  );
  if (mode.error) editView.status.scrollIntoView({ block: 'nearest' });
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
