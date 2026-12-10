import { errorBox, h, render, send } from './dom';
import type { Field, FieldValue, ScalarField, ToWebview, Values } from './protocol';

type FormMessage = Extract<ToWebview, { type: 'form' }>;
type Record_ = Record<string, FieldValue>;

let values: Values = {};
let fields: Field[] = [];
let preview: HTMLElement | undefined;
let status: HTMLElement | undefined;
let actions: HTMLElement[] = [];
let timer: ReturnType<typeof setTimeout> | undefined;

function changed() {
  updateVisibility();
  clearTimeout(timer);
  timer = setTimeout(() => send({ type: 'change', values }), 120);
}

const visible = (field: Field, scope: Record_ | Values) =>
  !field.when || field.when.is.includes(scope[field.when.field] as string | boolean);

const wrappers = new Map<HTMLElement, { field: Field; scope: () => Record_ | Values }>();
function updateVisibility() {
  for (const [element, { field, scope }] of wrappers) element.hidden = !visible(field, scope());
}

function input(field: ScalarField, scope: Record_): HTMLElement {
  const value = scope[field.name];
  switch (field.kind) {
    case 'checkbox':
      return h('vscode-checkbox', {
        label: field.label,
        checked: value === true,
        onchange: (e: Event) => {
          scope[field.name] = (e.target as HTMLInputElement).checked;
          changed();
        },
      });
    case 'select':
      return h(
        'vscode-single-select',
        {
          onchange: (e: Event) => {
            scope[field.name] = (e.target as HTMLSelectElement).value;
            changed();
          },
        },
        ...field.options.map((o) =>
          h('vscode-option', { value: o.value, selected: o.value === value }, o.label),
        ),
      );
    case 'multi': {
      const selected = new Set(Array.isArray(value) ? value : []);
      return h(
        'div',
        { class: 'choices' },
        ...field.options.map((o) =>
          h('vscode-checkbox', {
            label: o.label,
            checked: selected.has(o.value),
            onchange: (e: Event) => {
              if ((e.target as HTMLInputElement).checked) selected.add(o.value);
              else selected.delete(o.value);
              scope[field.name] = field.options.map((x) => x.value).filter((v) => selected.has(v));
              changed();
            },
          }),
        ),
      );
    }
    default: {
      const common = {
        value: typeof value === 'string' ? value : '',
        placeholder: field.placeholder ?? '',
        title: field.placeholder ?? '',
        oninput: (e: Event) => {
          scope[field.name] = (e.target as HTMLInputElement).value;
          changed();
        },
      };
      if (field.kind === 'textarea') {
        return h('vscode-textarea', { ...common, rows: 8, monospace: true });
      }
      return h('vscode-textfield', {
        ...common,
        type: field.kind === 'password' ? 'password' : field.kind === 'number' ? 'number' : 'text',
      });
    }
  }
}

function labelled(field: Field, control: HTMLElement, scope: () => Record_ | Values) {
  const wrapper = h(
    'div',
    { class: 'field' },
    field.kind !== 'checkbox' &&
      h('span', { class: 'label' }, field.label, 'required' in field && field.required && ' *'),
    control,
    field.help && h('span', { class: 'muted help' }, field.help),
  );
  wrappers.set(wrapper, { field, scope });
  return wrapper;
}

function rows(field: Extract<Field, { kind: 'rows' }>): HTMLElement {
  const list = (values[field.name] ??= []) as Record_[];
  const container = h('div', { class: 'rows' });
  const draw = () => {
    container.replaceChildren(
      h(
        'div',
        { class: list.length ? 'row-grid head' : 'row-grid head empty' },
        ...field.fields.map((f) =>
          h('span', { class: 'label' }, f.kind === 'checkbox' ? '' : f.label),
        ),
        h('span'),
      ),
      ...list.map((row, index) =>
        h(
          'div',
          { class: 'row-grid' },
          ...field.fields.map((f) => input(f, row)),
          h('vscode-toolbar-button', {
            icon: 'trash',
            label: 'Remove',
            title: 'Remove',
            onclick: () => {
              list.splice(index, 1);
              draw();
              changed();
            },
          }),
        ),
      ),
      h(
        'vscode-button',
        {
          icon: 'add',
          secondary: true,
          onclick: () => {
            list.push(Object.fromEntries(field.fields.map((f) => [f.name, blank(f)])));
            draw();
            changed();
          },
        },
        field.addLabel,
      ),
    );
    container.style.setProperty(
      '--columns',
      field.fields.map((f) => (f.kind === 'checkbox' ? 'auto' : 'minmax(90px, 1fr)')).join(' '),
    );
  };
  draw();
  return container;
}

const blank = (field: ScalarField): FieldValue =>
  field.kind === 'checkbox'
    ? false
    : field.kind === 'multi'
      ? []
      : field.kind === 'select'
        ? (field.options[0]?.value ?? '')
        : '';

export function form(message: FormMessage) {
  values = structuredClone(message.values);
  fields = message.fields;
  wrappers.clear();
  preview = message.sql ? h('pre', { class: 'sql invalid' }, 'Building the SQL…') : undefined;
  status = h('div', { class: 'status' });
  actions = [];
  if (message.submitLabel) {
    actions.push(
      h('vscode-button', { onclick: () => send({ type: 'submit', values }) }, message.submitLabel),
    );
  }
  if (message.sql) {
    actions.push(
      h(
        'vscode-button',
        { secondary: true, icon: 'go-to-file', onclick: () => send({ type: 'openSql', values }) },
        'Open in SQL Editor',
      ),
    );
  }
  render(
    h('h2', {}, message.title),
    message.description && h('p', { class: 'muted' }, message.description),
    h(
      'div',
      { class: 'form' },
      ...fields.map((field) =>
        labelled(
          field,
          field.kind === 'rows'
            ? rows(field)
            : field.kind === 'info'
              ? h('div', { class: 'info' }, field.text)
              : input(field, values as Record_),
          () => values,
        ),
      ),
    ),
    actions.length > 0 && h('div', { class: 'row' }, ...actions),
    status,
    preview &&
      h('div', { class: 'field sql-preview' }, h('span', { class: 'label' }, 'SQL'), preview),
  );
  updateVisibility();
  if (message.sql) send({ type: 'change', values });
}

export function formMessage(message: Extract<ToWebview, { type: 'preview' | 'formState' }>) {
  if (message.type === 'preview') {
    if (!preview) return;
    preview.textContent = message.sql ?? message.error ?? '';
    preview.classList.toggle('invalid', !message.sql);
    return;
  }
  const submitting = message.status === 'submitting';
  for (const action of actions) (action as HTMLButtonElement).disabled = submitting;
  switch (message.status) {
    case 'editing':
      return status?.replaceChildren();
    case 'submitting':
      return status?.replaceChildren(
        h('p', { class: 'muted row' }, h('vscode-progress-ring'), 'Working…'),
      );
    case 'failed':
      return status?.replaceChildren(errorBox(message.error));
  }
}
