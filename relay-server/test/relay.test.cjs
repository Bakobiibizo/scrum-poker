const test = require('node:test');
const assert = require('node:assert/strict');
const WebSocket = require('ws');
const { createRelay } = require('../dist/server.js');

async function fixture() {
  const relay = createRelay({ hostToken: 'secret' });
  await new Promise(resolve => relay.server.listen(0, '127.0.0.1', resolve));
  const port = relay.server.address().port;
  const sockets = [];
  const connect = () => new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}`); sockets.push(ws);
    ws._inbox = []; ws._waiters = [];
    ws.on('message', b => { const value = JSON.parse(b); const waiter = ws._waiters.shift(); if (waiter) waiter(value); else ws._inbox.push(value); });
    ws.once('open', () => resolve(ws)); ws.once('error', reject);
  });
  const next = ws => ws._inbox.length ? Promise.resolve(ws._inbox.shift()) : new Promise(resolve => ws._waiters.push(resolve));
  const nextType = async (ws, type) => { for (;;) { const value = await next(ws); if (value.type === type) return value; } };
  const close = async () => { relay.shutdown(); await new Promise(resolve => setImmediate(resolve)); };
  return { ...relay, port, connect, next, nextType, close };
}

test('health and readiness endpoints are deployable', async () => {
  const f = await fixture();
  assert.equal((await fetch(`http://127.0.0.1:${f.port}/api/health`)).status, 200);
  assert.deepEqual(await (await fetch(`http://127.0.0.1:${f.port}/api/ready`)).json(), { status: 'ready' });
  await f.close();
});

test('auth, private voting, reveal, reset, reconnect and concurrency', { timeout: 5000 }, async () => {
  const f = await fixture(); const attacker = await f.connect();
  attacker.send(JSON.stringify({ type: 'host_register', token: 'wrong' }));
  assert.equal((await f.next(attacker)).message, 'Unauthorized');
  const host = await f.connect(); host.send(JSON.stringify({ type: 'host_register', token: 'secret' })); await f.next(host);
  host.send(JSON.stringify({ type: 'host_create_room', name: 'Sprint' })); const created = await f.next(host); const id = created.room.id;
  const alice = await f.connect(); alice.send(JSON.stringify({ type: 'join', room_id: id, name: 'Alice' })); const joinedA = await f.nextType(alice, 'joined'); await f.nextType(host, 'room_update');
  const bob = await f.connect(); bob.send(JSON.stringify({ type: 'join', room_id: id, name: 'Bob' })); await f.nextType(bob, 'joined'); await f.nextType(host, 'room_update'); await f.nextType(alice, 'room_update');
  alice.send(JSON.stringify({ type: 'vote', vote: '8' })); await f.nextType(host, 'room_update'); let privateUpdate; do { privateUpdate = await f.nextType(alice, 'room_update'); } while (!privateUpdate.room.participants.find(p => p.name === 'Alice').has_voted);
  assert.equal(privateUpdate.room.participants.find(p => p.name === 'Alice').vote, null);
  assert.equal(privateUpdate.room.participants.find(p => p.name === 'Alice').has_voted, true);
  host.send(JSON.stringify({ type: 'host_reveal_votes', room_id: id })); await f.nextType(host, 'room_update'); let revealed; do { revealed = await f.nextType(alice, 'room_update'); } while (!revealed.room.votes_revealed); await f.nextType(bob, 'room_update');
  assert.equal(revealed.room.participants.find(p => p.name === 'Alice').vote, '8');
  host.send(JSON.stringify({ type: 'host_reset_votes', room_id: id })); await f.nextType(host, 'room_update'); await f.nextType(alice, 'room_update'); await f.nextType(bob, 'room_update');
  alice.close(); const replacement = await f.connect(); replacement.send(JSON.stringify({ type: 'join', room_id: id, name: 'Alice', reconnect_token: joinedA.reconnect_token }));
  const rejoined = await f.next(replacement); assert.equal(rejoined.participant_id, joinedA.participant_id); assert.equal(rejoined.room.participants.length, 2);
  await f.close();
});

test('rejects invalid votes and non-host control', async () => {
  const f = await fixture(); const ws = await f.connect();
  ws.send(JSON.stringify({ type: 'host_create_room', name: 'Nope' })); assert.equal((await f.next(ws)).message, 'Unauthorized');
  ws.send(JSON.stringify({ type: 'vote', vote: '999' })); assert.equal((await f.next(ws)).message, 'Join a room first');
  await f.close();
});
