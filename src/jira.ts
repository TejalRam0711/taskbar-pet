// The open Jira tickets assigned to you, read-only. Rust fetches them and keeps the login (jira.rs).
export type Ticket = { key: string; title: string; status: string; category: string; priority: string | null; due: string | null; url: string };
export type Board = { site: string; email: string; tickets: Ticket[]; more: boolean };

const started = (t: Ticket) => t.category === 'indeterminate'; // Jira's name for the "in progress" kind of status

// What you're on first, then what's to do; within each, the latest changed first, as Jira sent them.
export const byProgress = (tickets: Ticket[]) => [...tickets.filter(started), ...tickets.filter((t) => !started(t))];

export function jiraSpeech({ tickets, more }: Board): string {
  if (!tickets.length) return 'No open tickets. Nice!';
  const n = tickets.length, on = tickets.filter(started).length;
  return `${more ? `Your latest ${n}` : n} open ticket${n === 1 ? '' : 's'}${on ? `, ${on} in progress` : ''}.`;
}

// One row per ticket: key, title and Jira's own status; click to open it in the browser.
export function renderTickets(ul: HTMLElement, tickets: Ticket[], onOpen: (t: Ticket) => void) {
  ul.replaceChildren(...byProgress(tickets).map((t) => {
    const li = document.createElement('li');
    const open = document.createElement('button');
    open.type = 'button';
    open.title = [t.title, t.priority && `Priority: ${t.priority}`, t.due && `Due: ${t.due}`].filter(Boolean).join('\n');
    const part = (cls: string, text: string) => Object.assign(document.createElement('span'), { className: cls, textContent: text });
    const status = part('status', t.status);
    status.dataset.category = t.category;
    open.append(part('when', t.key), part('title', t.title), status);
    open.onclick = () => onOpen(t);
    li.append(open);
    return li;
  }));
}
