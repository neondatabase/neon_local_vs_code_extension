import type { FromWebview, QueryError } from './protocol';

declare function acquireVsCodeApi(): { postMessage(message: FromWebview): void };
const vscode = acquireVsCodeApi();
export const send = (message: FromWebview) => vscode.postMessage(message);

export type Child = Node | string | false | null | undefined;
const present = (children: Child[]) => children.filter((c): c is Node | string => !!c);

export function h(tag: string, props: Record<string, unknown> = {}, ...children: Child[]) {
  const element = document.createElement(tag);
  for (const [name, value] of Object.entries(props)) {
    if (name.startsWith('on')) element.addEventListener(name.slice(2), value as EventListener);
    else if (name === 'class') element.className = String(value);
    else (element as unknown as Record<string, unknown>)[name] = value;
  }
  element.append(...present(children));
  return element;
}

export const render = (...children: Child[]) => document.body.replaceChildren(...present(children));

export const button = (icon: string, title: string, onclick: () => void, disabled = false) =>
  h('vscode-button', { icon, title, secondary: true, disabled, onclick }, title);

export function errorBox({ message, detail, hint }: QueryError) {
  return h(
    'div',
    { class: 'error' },
    h('strong', {}, message),
    detail && h('div', {}, detail),
    hint && h('div', {}, `Hint: ${hint}`),
  );
}
