const test = require('node:test');
const assert = require('node:assert/strict');
const {deliverPending} = require('../src/pending.cjs');

test('Codex drains a backlog past an entire page of failed receipts and retries only pending rows', async t => {
  t.mock.method(console, 'error', () => {});
  const pending = new Set(Array.from({length: 83}, (_, i) => i));
  const db = {
    from() {return this;}, select() {return this;}, eq() {return this;},
    is() {return this;}, order() {return this;},
    range(start, end) {return {data:[...pending].slice(start, end + 1).map(id => ({id}))};}
  };
  const expected = [...pending];
  const seen = [];
  await deliverPending(db, 'fixture', () => false, async ({id}) => {
    seen.push(id);
    if (id < 25 || id % 8 === 0) throw Error('Retry later');
    pending.delete(id);
  });
  assert.deepEqual(seen, expected);
  const remaining = expected.filter(id => id < 25 || id % 8 === 0);
  assert.deepEqual([...pending], remaining);
  await deliverPending(db, 'fixture', () => false, async ({id}) => {
    seen.push(id);
    pending.delete(id);
  });
  assert.deepEqual(seen, [...expected, ...remaining]);
  assert.equal(pending.size, 0);
});
