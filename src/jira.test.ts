import { test } from 'node:test';
import assert from 'node:assert/strict';
import { byProgress, jiraSpeech, type Ticket } from './jira.ts';

const ticket = (key: string, category: string): Ticket => ({ key, title: key, status: '', category, priority: null, due: null, url: '' });
const board = (tickets: Ticket[], more = false) => ({ site: '', email: '', tickets, more });

test('tickets in progress come first, otherwise in the order Jira sent them', () => {
  const list = [ticket('A', 'new'), ticket('B', 'indeterminate'), ticket('C', 'new'), ticket('D', 'indeterminate')];
  assert.deepEqual(byProgress(list).map((t) => t.key), ['B', 'D', 'A', 'C']);
});

test('jiraSpeech counts them', () => {
  assert.equal(jiraSpeech(board([])), 'No open tickets. Nice!');
  assert.equal(jiraSpeech(board([ticket('A', 'new')])), '1 open ticket.');
  assert.equal(jiraSpeech(board([ticket('A', 'new'), ticket('B', 'indeterminate')])), '2 open tickets, 1 in progress.');
  assert.equal(jiraSpeech(board([ticket('A', 'new'), ticket('B', 'new')], true)), 'Your latest 2 open tickets.');
});
