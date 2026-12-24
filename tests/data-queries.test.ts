import assert from 'node:assert/strict';
import {test} from 'node:test';
import {FilterController, choice, customRange, dateRange, localDate, relativeRange, text, toggle} from '../packages/sdk/src/filters.ts';

const fields = {
  search: text({label: 'Search', maxLength: 25}),
  scope: choice({label: 'Scope', default: 'open', options: [{value: 'open', label: 'Open'}, {value: 'all', label: 'All'}]}),
  includeClosed: toggle({label: 'Include closed', default: false}),
  range: dateRange({label: 'Time range', defaultDays: 7}),
};
const debounceMs = 200;

// REQ-QL-011: draft updates are immediate; the full delay starts over on each edit.
test('only the latest text draft applies, and applying it resets pagination once', t => {
  t.mock.timers.enable({apis: ['setTimeout']});
  const filters = new FilterController(fields);
  filters.resume();
  filters.setPage(3);
  const applied = filters.getSnapshot().applied;
  const deliveries: Array<{search: string; page: number}> = [];
  const unsubscribe = filters.subscribe(() => {
    const next = filters.getSnapshot();
    if (next.applied !== applied) deliveries.push({search: next.applied.search, page: next.page});
  });
  t.after(() => {unsubscribe(); filters.suspend();});

  filters.set('search', 'n');
  assert.equal(filters.getSnapshot().draft.search, 'n');
  assert.equal(filters.getSnapshot().isDirty, true);
  assert.equal(filters.getSnapshot().isDebouncing, true);
  t.mock.timers.tick(150);
  filters.set('search', 'needle');
  assert.equal(filters.getSnapshot().draft.search, 'needle');
  t.mock.timers.tick(debounceMs - 1);
  assert.equal(filters.getSnapshot().applied.search, '');
  assert.equal(filters.getSnapshot().page, 3);
  assert.deepEqual(deliveries, []);

  t.mock.timers.tick(1);
  assert.equal(filters.getSnapshot().isDebouncing, false);
  t.mock.timers.tick(debounceMs * 2);
  assert.deepEqual(deliveries, [{search: 'needle', page: 0}]);
});

// REQ-QL-011/013: domain reductions and other drafts reach the applied selection together.
test('a discrete filter applies the whole reconciled draft atomically and cancels its timer', t => {
  t.mock.timers.enable({apis: ['setTimeout']});
  const filters = new FilterController(fields, (draft, change) =>
    change.key === 'scope' ? {...draft, includeClosed: change.value === 'all'} : draft);
  filters.resume();
  filters.setPage(4);
  filters.set('search', 'recent');
  const snapshots: Array<ReturnType<typeof filters.getSnapshot>> = [];
  const unsubscribe = filters.subscribe(() => snapshots.push(filters.getSnapshot()));
  t.after(() => {unsubscribe(); filters.suspend();});

  filters.set('scope', 'all');
  t.mock.timers.tick(debounceMs);
  assert.equal(snapshots.length, 1);
  assert.deepEqual(snapshots[0].applied, {
    search: 'recent', scope: 'all', includeClosed: true, range: snapshots[0].draft.range,
  });
  assert.deepEqual(snapshots[0].draft, snapshots[0].applied);
  assert.equal(snapshots[0].page, 0);
  assert.equal(snapshots[0].isDebouncing, false);
});

// REQ-QL-011: an unfinished composition is not a submission, including on cover/reveal.
test('composition blocks application; cover suspends a finished draft and reveal resumes it', t => {
  t.mock.timers.enable({apis: ['setTimeout']});
  const filters = new FilterController(fields, undefined, {search: 'initial'});
  filters.resume();
  t.after(filters.suspend);
  filters.setPage(2);
  filters.set('search', '未', true);
  filters.set('includeClosed', true);
  filters.flush();
  filters.setPage(9);
  filters.suspend();
  filters.resume();
  t.mock.timers.tick(debounceMs * 2);
  assert.equal(filters.getSnapshot().draft.search, '未');
  assert.equal(filters.getSnapshot().draft.includeClosed, true);
  assert.equal(filters.getSnapshot().applied.search, 'initial');
  assert.equal(filters.getSnapshot().applied.includeClosed, false);
  assert.equal(filters.getSnapshot().page, 2);

  filters.set('search', '未来');
  filters.suspend();
  t.mock.timers.tick(debounceMs * 2);
  assert.equal(filters.getSnapshot().applied.search, 'initial');
  assert.equal(filters.getSnapshot().page, 2);
  filters.resume();
  t.mock.timers.tick(debounceMs);
  assert.equal(filters.getSnapshot().applied.search, '未来');
  assert.equal(filters.getSnapshot().applied.includeClosed, true);
  assert.equal(filters.getSnapshot().page, 0);

  filters.setPage(5);
  filters.set('search', 'submitted');
  filters.flush();
  assert.equal(filters.getSnapshot().applied.search, 'submitted');
  assert.equal(filters.getSnapshot().page, 0);
  assert.equal(filters.getSnapshot().isDebouncing, false);
});

// REQ-QL-011: cover or blur can lose compositionend. A discarded IME buffer is not a filter edit.
test('abandoning composition retains only complete drafts and never sends incomplete text to the reducer', t => {
  t.mock.timers.enable({apis: ['setTimeout']});
  const reducedText: string[] = [];
  const filters = new FilterController(fields, (draft, change) => {
    if (change.key === 'search') reducedText.push(change.value);
    return draft;
  });
  filters.resume();
  t.after(filters.suspend);
  filters.set('search', 'complete draft');
  filters.set('search', '未', true);
  assert.equal(filters.getSnapshot().draft.search, '未');
  assert.deepEqual(reducedText, ['complete draft']);

  filters.suspend();
  filters.cancelComposition();
  t.mock.timers.tick(debounceMs * 2);
  assert.equal(filters.getSnapshot().draft.search, 'complete draft');
  assert.equal(filters.getSnapshot().applied.search, '');
  filters.resume();
  t.mock.timers.tick(debounceMs);
  assert.equal(filters.getSnapshot().applied.search, 'complete draft');
  assert.deepEqual(reducedText, ['complete draft']);
});

// REQ-QL-011/013: Reset uses declared defaults, not initial overrides or another invocation's state.
test('reset discards unapplied filters and reanchors relative dates without affecting a fresh invocation', t => {
  const now = Date.UTC(2026, 10, 6, 12);
  const day = 86_400_000;
  t.mock.timers.enable({apis: ['Date', 'setTimeout'], now});
  const filters = new FilterController(fields, undefined, {search: 'entry input', scope: 'all'});
  filters.resume();
  t.after(filters.suspend);
  const first = filters.getSnapshot();
  assert.equal(first.applied.search, 'entry input');
  assert.equal(first.applied.scope, 'all');
  assert.equal(first.applied.range.since, new Date(now - 7 * day).toISOString());
  assert.equal(first.isDirty, true);

  t.mock.timers.tick(day);
  assert.equal(filters.getSnapshot(), first);
  const fresh = new FilterController(fields);
  assert.equal(fresh.getSnapshot().applied.search, '');
  assert.equal(fresh.getSnapshot().applied.scope, 'open');
  assert.equal(fresh.getSnapshot().isDirty, false);
  filters.setPage(8);
  filters.set('search', 'unapplied');
  filters.reset();
  const reset = filters.getSnapshot();
  assert.deepEqual(reset, fresh.getSnapshot());
  assert.equal(reset.applied.range.since, new Date(now - 6 * day).toISOString());
  t.mock.timers.tick(debounceMs * 2);
  assert.equal(filters.getSnapshot(), reset);
  assert.equal(first.applied.search, 'entry input');
});

// REQ-QL-013: invalid date or reducer output cannot replace a valid selection.
test('invalid changes preserve the snapshot; valid custom dates round trip as local dates', () => {
  for (const invalid of ['', '2026-02-29', '2026-02-30', '2026-13-01', '2026-2-01']) {
    assert.equal(customRange(invalid), null, invalid);
  }
  const custom = customRange('2024-02-29');
  assert.ok(custom);
  assert.equal(custom.days, null);
  assert.equal(localDate(custom.since), '2024-02-29');

  const filters = new FilterController(fields, draft =>
    draft.scope === 'all' ? {...draft, range: {days: 7, since: 'invalid'}} : draft);
  filters.set('range', custom);
  const applied = filters.getSnapshot();
  assert.deepEqual(applied.applied.range, custom);
  assert.equal(applied.isDirty, true);
  assert.ok(Object.isFrozen(applied.applied.range));
  assert.throws(() => filters.set('scope', 'all'), /range/i);
  assert.throws(() => filters.set('search', 'x'.repeat(26)), /search/i);
  assert.throws(() => filters.setPage(-1), /page/i);
  assert.equal(filters.getSnapshot(), applied);
});

// REQ-QL-011/013: a cleared custom date must block the whole draft, not reuse the previous date.
test('cleared Since blocks the draft and pagination across cover; correcting it applies once', t => {
  t.mock.timers.enable({apis: ['setTimeout']});
  const original = customRange('2024-02-29')!;
  const corrected = customRange('2024-03-01')!;
  const filters = new FilterController(fields, undefined, {range: original});
  filters.resume();
  filters.setPage(3);
  let current = filters.getSnapshot();
  const deliveries: Array<{applied: typeof current.applied; page: number}> = [];
  const unsubscribe = filters.subscribe(() => {
    const next = filters.getSnapshot();
    if (next.applied !== current.applied || next.page !== current.page) deliveries.push({applied: next.applied, page: next.page});
    current = next;
  });
  t.after(() => {unsubscribe(); filters.suspend();});

  filters.set('search', 'before clearing');
  filters.setDateDraft('range', '');
  filters.set('scope', 'all');
  filters.set('includeClosed', true);
  filters.set('search', 'needle');
  filters.flush();
  filters.setPage(9);
  filters.suspend();
  filters.cancelComposition();
  filters.resume();
  t.mock.timers.tick(debounceMs * 2);
  assert.equal(current.invalidDates.get('range'), '');
  assert.equal(current.isDebouncing, false);
  assert.deepEqual(current.draft, {search: 'needle', scope: 'all', includeClosed: true, range: original});
  assert.deepEqual(current.applied, {search: '', scope: 'open', includeClosed: false, range: original});
  assert.equal(current.page, 3);
  assert.deepEqual(deliveries, []);

  filters.setDateDraft('range', '2024-03-01');
  t.mock.timers.tick(debounceMs * 2);
  assert.equal(current.invalidDates.size, 0);
  assert.deepEqual(deliveries, [{applied: {search: 'needle', scope: 'all', includeClosed: true, range: corrected}, page: 0}]);
});

test('a preset clears only its own invalid date; Reset discards the whole blocked draft', t => {
  t.mock.timers.enable({apis: ['Date', 'setTimeout'], now: Date.UTC(2026, 10, 6, 12)});
  const custom = customRange('2024-02-29')!;
  const allFields = {...fields, otherRange: dateRange({label: 'Other range', defaultDays: 30})};
  const filters = new FilterController(allFields, undefined, {range: custom, otherRange: custom});
  filters.resume();
  t.after(filters.suspend);
  const applied = filters.getSnapshot().applied;
  filters.setDateDraft('range', '');
  filters.setDateDraft('otherRange', '2024-04-31');
  filters.set('range', relativeRange(1));
  filters.set('search', 'discard me');
  filters.flush();
  assert.deepEqual([...filters.getSnapshot().invalidDates], [['otherRange', '2024-04-31']]);
  assert.equal(filters.getSnapshot().applied, applied);

  filters.reset();
  const defaults = new FilterController(allFields).getSnapshot();
  assert.deepEqual(filters.getSnapshot(), defaults);
  t.mock.timers.tick(debounceMs * 2);
  assert.deepEqual(filters.getSnapshot(), defaults);
});
