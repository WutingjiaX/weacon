import assert from 'node:assert/strict';
import test from 'node:test';
import { observePageRealtime, PAGE_REALTIME_IDLE_MS } from '../app/lib/pageRealtimeIdle.ts';

function fixture(t, visible = true) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  const page = Object.assign(new EventTarget(), {
    document: Object.assign(new EventTarget(), { visibilityState: visible ? 'visible' : 'hidden' }),
    setTimeout: (...args) => setTimeout(...args),
    clearTimeout: (timer) => clearTimeout(timer),
  });
  const modes = [];
  const watcher = observePageRealtime((next) => modes.push(next), page);
  t.after(watcher.dispose);
  return {
    modes, watcher,
    visibility(visible) {
      page.document.visibilityState = visible ? 'visible' : 'hidden';
      page.document.dispatchEvent(new Event('visibilitychange'));
    },
    pageEvent: (name) => page.dispatchEvent(new Event(name)),
  };
}

test('passive foreground reading stays connected; a short background interval resumes automatically', (t) => {
  const f = fixture(t);
  t.mock.timers.tick(PAGE_REALTIME_IDLE_MS * 2);
  assert.deepEqual(f.modes, []);
  f.visibility(false);
  assert.deepEqual(f.modes, ['background']);
  t.mock.timers.tick(PAGE_REALTIME_IDLE_MS - 1);
  f.visibility(true);
  t.mock.timers.tick(PAGE_REALTIME_IDLE_MS * 2);
  assert.deepEqual(f.modes, ['background', 'active']);
});

test('a tab opened in the background pauses on the deadline and resumes on becoming visible', (t) => {
  const f = fixture(t, false);
  t.mock.timers.tick(PAGE_REALTIME_IDLE_MS - 1);
  assert.deepEqual(f.modes, ['background']);
  t.mock.timers.tick(1);
  assert.deepEqual(f.modes, ['background', 'paused']);
  f.visibility(true);
  f.pageEvent('pageshow');
  assert.deepEqual(f.modes, ['background', 'paused', 'active']);
  f.visibility(false);
  t.mock.timers.tick(PAGE_REALTIME_IDLE_MS);
  assert.deepEqual(f.modes, ['background', 'paused', 'active', 'background', 'paused']);
});

test('returning from a frozen tab reports expiry before returning to active', (t) => {
  const f = fixture(t);
  f.visibility(false);
  // Advance the wall clock without running the background timer.
  t.mock.timers.setTime(Date.now() + PAGE_REALTIME_IDLE_MS + 1);
  f.visibility(true);
  assert.deepEqual(f.modes, ['background', 'paused', 'active']);
});

test('pagehide starts the idle window for BFCache and cleanup removes the timer and listeners', (t) => {
  const f = fixture(t);
  f.pageEvent('pagehide');
  f.pageEvent('pageshow');
  f.pageEvent('pagehide');
  f.watcher.dispose();
  t.mock.timers.tick(PAGE_REALTIME_IDLE_MS);
  f.pageEvent('pageshow');
  assert.deepEqual(f.modes, ['background', 'active', 'background']);
});
