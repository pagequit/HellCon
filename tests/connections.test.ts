import test from 'node:test';
import assert from 'node:assert/strict';
import { emptyConnection, updateConnection } from '../src/lib/connections.ts';

test('renaming and pairing preserve a slot identity', () => {
  const initial = emptyConnection(2);
  const renamed = updateConnection(initial, { name: '  Work laptop  ' });
  const remembering = updateConnection(renamed, { rememberDevice: true });
  const paired = updateConnection(remembering, { peerKey: '04' + 'a'.repeat(128) });
  assert.equal(initial.name, 'Con 2');
  assert.equal(initial.rememberDevice, false);
  assert.equal(paired.rememberDevice, true);
  assert.equal(updateConnection(paired, { peerKey: '' }).rememberDevice, true, 'Forgetting a device keeps the opt-in');
  assert.equal(paired.id, initial.id);
  assert.equal(paired.name, 'Work laptop');
  assert.equal('history' in paired, false);
  assert.throws(() => updateConnection(paired, { name: ' ' }));
  assert.throws(() => updateConnection(paired, { name: 'a'.repeat(81) }));
  assert.throws(() => updateConnection(paired, { peerKey: 'invalid' }));
});
