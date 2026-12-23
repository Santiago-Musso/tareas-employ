import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dispatchMatches } from '../opencode.mjs';

const task = { id: 'T-101', slot: 'slot-1', created: 100, prompt: 'Example task' };
const dispatch = { text: '[T-101 task dispatch]\nExample task', time: { created: 99500 } };
const moved = { id: 'ses_moved', title: '[slot-2] New title', location: { directory: '/work/slot-2' }, time: { updated: 99500 } };
const original = { ...moved, id: 'ses_original', title: '[slot-1] Example', location: { directory: '/work/slot-1' } };

async function matches(entries, registryTask = task, simultaneous = false) {
  const client = {
    session: { list: async ({ cursor = 0, directory, search }) => {
      const [session] = entries[cursor];
      const include = (!directory || directory === session.location.directory) && (!search || session.title.includes(search));
      return { data: include ? [session] : [], cursor: { next: cursor + 1 < entries.length ? cursor + 1 : null } };
    } },
    message: { list: async ({ sessionID, type }) => {
      assert.equal(type, 'user');
      return { data: entries.find(([s]) => s.id === sessionID)[1], cursor: {} };
    } },
  };
  return [...(await dispatchMatches(client, registryTask, '/work', simultaneous)).keys()];
}

test('follows the dispatch across slots and pages, not a follow-up in the original slot', async () => {
  const followUp = { text: 'Continue T-101' };
  const entries = [[original, [followUp]], [moved, [dispatch, followUp]]];
  assert.deepEqual(await matches(entries), [moved.id]);
  assert.deepEqual(await matches(entries, task, true), [moved.id]);
});

test('an optional brief can be omitted in the original slot, but not for a move or collision', async () => {
  const noBrief = { ...task, prompt: undefined };
  const marker = { ...dispatch, text: '[T-101 task dispatch]' };
  assert.deepEqual(await matches([[original, [marker]]], noBrief), [original.id]);
  assert.deepEqual(await matches([[original, [marker]]], noBrief, true), []);
  assert.deepEqual(await matches([[moved, [marker]]], noBrief), []);
});

test('rejects conflicting, copied, stale and unrelated dispatches', async () => {
  const other = { ...dispatch, text: '[T-102 task dispatch]\nExample task' };
  for (const messages of [[other], [dispatch, other], [dispatch, dispatch],
    [{ ...dispatch, text: '[T-101 task dispatch]\nDifferent' }], [{ ...dispatch, time: { created: 1000 } }],
    [{ ...dispatch, metadata: { employDirect: task.id } }]]) {
    assert.deepEqual(await matches([[moved, messages]], task, true), []);
  }
  assert.deepEqual(await matches([[{ ...moved, parentID: original.id }, [dispatch]]]), []);
  assert.deepEqual(await matches([[{ ...original, location: { directory: '/other/slot-1' } }, [dispatch]]]), []);
});

test('keeps both candidates when the original and moved sessions have the same dispatch', async () => {
  assert.deepEqual(await matches([[original, [dispatch]], [moved, [dispatch]]]), [original.id, moved.id]);
});
