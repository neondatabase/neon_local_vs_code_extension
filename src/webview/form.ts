import { errorBox, h, render, send } from './dom';
import type { Field, FieldValue, ScalarField, ToWebview, Values } from './protocol';

type FormMessage = Extract<ToWebview, { type: 'form' }>;
type Record_ = Record<string, FieldValue>;
type Scope = () => Record_ | Values;

interface FormScreen {
  values: Values;
  wrappers: Map<HTMLElement, { field: Field; scope: Scope }>;
  fields: HTMLElement;
  actions: HTMLElement[];
  status: HTMLElement;
  preview?: HTMLElement;
  timer?: ReturnType<typeof setTimeout>;
}

let shown: FormScreen | undefined;

const visible = (field: Field, scope: Record_ | Values) =>
  !field.when || field.when.is.includes(scope[field.when.field] as string | boolean);

function updateVisibility(screen: FormScreen) {
  for (const [element, { field, scope }] of screen.wrappers) {
    element.hidden = !visible(field, scope());
  }
}

function changed(screen: FormScreen) {
  updateVisibility(screen);
  screen.preview?.classList.add('updating');
  clearTimeout(screen.timer);
  screen.timer = setTimeout(() => send({ type: 'change', values: screen.values }), 120);
}

function input(screen: FormScreen, field: ScalarField, scope: Record_): HTMLElement {
  const value = scope[field.name];
  switch (field.kind) {
    case 'checkbox':
      return h('vscode-checkbox', {
        label: field.label,
        checked: value === true,
        onchange: (e: Event) => {
          scope[field.name] = (e.target as HTMLInputElement).checked;
          changed(screen);
        },
      });
    case 'select':
      return h(
        'vscode-single-select',
        {
          label: field.label,
          onchange: (e: Event) => {
            scope[field.name] = (e.target as HTMLSelectElement).value;
            changed(screen);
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
        { class: 'choices', role: 'group', ariaLabel: field.label },
        ...field.options.map((o) =>
          h('vscode-checkbox', {
            label: o.label,
            checked: selected.has(o.value),
            onchange: (e: Event) => {
              if ((e.target as HTMLInputElement).checked) selected.add(o.value);
              else selected.delete(o.value);
              scope[field.name] = field.options.map((x) => x.value).filter((v) => selected.has(v));
              changed(screen);
            },
          }),
        ),
      );
    }
    default: {
      const common = {
        value: typeof value === 'string' ? value : '',
        label: field.label,
        placeholder: field.placeholder ?? '',
        title: field.placeholder ?? '',
        oninput: (e: Event) => {
          scope[field.name] = (e.target as HTMLInputElement).value;
          changed(screen);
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

function labelled(screen: FormScreen, field: Field, control: HTMLElement, scope: Scope) {
  const wrapper = h(
    'div',
    { class: 'field' },
    field.kind !== 'checkbox' &&
      h('span', { class: 'label' }, field.label, 'required' in field && field.required && ' *'),
    control,
    field.help && h('span', { class: 'muted help' }, field.help),
  );
  screen.wrappers.set(wrapper, { field, scope });
  return wrapper;
}

function rows(screen: FormScreen, field: Extract<Field, { kind: 'rows' }>): HTMLElement {
  const list = (screen.values[field.name] ??= []) as Record_[];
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
          ...field.fields.map((f) => input(screen, f, row)),
          h('vscode-toolbar-button', {
            icon: 'trash',
            label: 'Remove',
            title: 'Remove',
            onclick: () => {
              list.splice(index, 1);
              draw();
              changed(screen);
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
            changed(screen);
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
  if (shown) clearTimeout(shown.timer);
  const values = structuredClone(message.values);
  const actions: HTMLElement[] = [];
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
  const current: FormScreen = {
    values,
    wrappers: new Map(),
    fields: h('div', { class: 'form' }),
    actions,
    status: h('div', { class: 'status' }),
    preview: message.sql ? h('pre', { class: 'sql invalid' }, 'Building the SQL…') : undefined,
  };
  shown = current;
  current.fields.append(
    ...message.fields.map((field) =>
      labelled(
        current,
        field,
        field.kind === 'rows'
          ? rows(current, field)
          : field.kind === 'info'
            ? h('div', { class: 'info' }, field.text)
            : input(current, field, values as Record_),
        () => values,
      ),
    ),
  );
  render(
    h('h2', {}, message.title),
    message.description && h('p', { class: 'muted' }, message.description),
    current.fields,
    actions.length > 0 && h('div', { class: 'row' }, ...actions),
    current.status,
    current.preview &&
      h(
        'div',
        { class: 'field sql-preview' },
        h('span', { class: 'label' }, 'SQL'),
        current.preview,
      ),
  );
  updateVisibility(current);
  if (message.sql) send({ type: 'change', values });
}

export function formMessage(message: Extract<ToWebview, { type: 'preview' | 'formState' }>) {
  if (!shown) return;
  if (message.type === 'preview') {
    const { preview } = shown;
    if (!preview) return;
    preview.textContent = message.status === 'valid' ? message.sql : message.error;
    preview.classList.toggle('invalid', message.status === 'invalid');
    preview.classList.remove('updating');
    return;
  }
  const submitting = message.status === 'submitting';
  for (const action of shown.actions) (action as HTMLButtonElement).disabled = submitting;
  shown.fields.inert = submitting;
  switch (message.status) {
    case 'editing':
      return shown.status.replaceChildren();
    case 'submitting':
      return shown.status.replaceChildren(
        h('p', { class: 'muted row' }, h('vscode-progress-ring'), 'Working…'),
      );
    case 'failed':
      return shown.status.replaceChildren(errorBox(message.error));
  }
}
