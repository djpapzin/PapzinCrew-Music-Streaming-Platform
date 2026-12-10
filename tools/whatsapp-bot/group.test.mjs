import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createCrewGroupWorkflow } from './group.mjs';

const group = '120363000000000000@g.us', owner = '27820000000', tvirus = '27830000000';
const message = (remoteJid, participant, text, key = {}, timestamp = Date.now()) => ({
  key: { remoteJid, participant, id: Math.random().toString(), ...key },
  messageTimestamp: Math.floor(timestamp / 1000),
  message: { conversation: text },
});
const fresh = async options => createCrewGroupWorkflow(await mkdtemp(path.join(tmpdir(), 'crew-group-')), { groupId: group, ownerPhone: owner, tvirusPhone: tvirus, replyEnabled: true, ...options });

test('only the configured group accepts submissions and unset config blocks every group', async () => {
  const workflow = await fresh();
  assert.equal(await workflow.handle(message('999@g.us', owner+'@s.whatsapp.net', '!crew submit Mix | DJ | 2026-12-20')), null);
  assert.match((await workflow.handle(message(group, owner+'@s.whatsapp.net', '!crew submit Mix | DJ | 2026-12-20'))).text, /saved/);
  const disabled = createCrewGroupWorkflow(await mkdtemp(path.join(tmpdir(), 'crew-off-')), { ownerPhone: owner, tvirusPhone: tvirus, replyEnabled: true });
  assert.equal(disabled.enabled, false);
  assert.equal(await disabled.handle(message(group, owner+'@s.whatsapp.net', '!crew submit Mix | DJ | 2026-12-20')), null);
});

test('the explicit reply switch gates commands and scheduled sends', async () => {
  const workflow = createCrewGroupWorkflow(await mkdtemp(path.join(tmpdir(), 'crew-replies-off-')), {
    groupId: group, ownerPhone: owner, tvirusPhone: tvirus,
  });
  assert.equal(workflow.enabled, false);
  assert.equal(await workflow.handle(message(group, owner+'@s.whatsapp.net', '!crew submit Mix | DJ | 2026-12-20')), null);
  assert.deepEqual(await workflow.scheduled(Date.parse('2026-12-18T10:00:00+02:00')), []);
});

test('a due reminder is attempted once exactly two days ahead', async () => {
  const now = Date.parse('2026-12-18T10:00:00+02:00');
  const workflow = await fresh({ now: () => now });
  await workflow.handle(message(group, '27840000000@s.whatsapp.net', '!crew submit Mix | DJ | 2026-12-20', {}, now));
  const pending = await workflow.scheduled(now);
  assert.equal(pending.filter(row => row.jid === group).length, 1);
  assert.match(pending[0].text, /due in 2 days/);
  const sent = [];
  await workflow.deliverScheduled(async draft => sent.push(draft), now);
  assert.equal(sent.length, 1);
  assert.deepEqual(await workflow.scheduled(now), []);
});

test('only DJ or DJ T-Virus can approve and drafts stay private', async () => {
  const workflow = await fresh();
  await workflow.handle(message(group, '27840000000@s.whatsapp.net', '!crew submit Mix | DJ | 2026-12-20'));
  assert.equal(await workflow.handle(message('27840000000@s.whatsapp.net', undefined, '!crew approve pick M001')), null);
  for (const phone of [owner, tvirus]) {
    const approval = await workflow.handle(message(phone+'@s.whatsapp.net', undefined, '!crew approve release M001'));
    assert.equal(approval.jid, phone+'@s.whatsapp.net'); assert.match(approval.text, /Nothing was posted/);
    const draft = await workflow.handle(message(phone+'@s.whatsapp.net', undefined, '!crew draft M001'));
    assert.equal(draft.jid, phone+'@s.whatsapp.net'); assert.match(draft.text, /private draft only/);
  }
});

test('forwarded private commands never authorize approvals', async () => {
  const workflow = await fresh();
  await workflow.handle(message(group, '27840000000@s.whatsapp.net', '!crew submit Mix | DJ | 2026-12-20'));
  const forwarded = message(owner+'@s.whatsapp.net', undefined, '!crew approve release M001');
  forwarded.message = { extendedTextMessage: { text: '!crew approve release M001', contextInfo: { isForwarded: true } } };
  assert.equal(await workflow.handle(forwarded), null);
  const draft = await workflow.handle(message(owner+'@s.whatsapp.net', undefined, '!crew draft M001'));
  assert.match(draft.text, /No release or public post has been approved/);
});

test('submission message IDs are deduplicated durably across restarts', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'crew-dedup-'));
  const options = { groupId: group, ownerPhone: owner, tvirusPhone: tvirus, replyEnabled: true };
  const envelope = message(group, '27840000000@s.whatsapp.net', '!crew submit Mix | DJ | 2026-12-20', { id: 'same-envelope' });
  const first = createCrewGroupWorkflow(directory, options);
  assert.match((await first.handle(envelope)).text, /Mix M001 saved/);
  const restarted = createCrewGroupWorkflow(directory, options);
  assert.equal(await restarted.handle(envelope), null);
  assert.match((await restarted.handle(message(group, '27840000000@s.whatsapp.net', '!crew submit Another | DJ | 2026-12-21', { id: 'new-envelope' }))).text, /Mix M002 saved/);
});

test('phone-number JIDs take precedence over alternate LID identifiers', async () => {
  const workflow = await fresh();
  await workflow.handle(message(group, '27840000000@s.whatsapp.net', '!crew submit Mix | DJ | 2026-12-20'));
  const approval = message(owner+'@s.whatsapp.net', undefined, '!crew approve release M001', { remoteJidAlt: '555@lid' });
  assert.match((await workflow.handle(approval)).text, /release approved/);
});

test('a later pick approval cannot reopen a release-approved mix', async () => {
  const workflow = await fresh();
  await workflow.handle(message(group, '27840000000@s.whatsapp.net', '!crew submit Mix | DJ | 2026-12-20'));
  await workflow.handle(message(owner+'@s.whatsapp.net', undefined, '!crew approve release M001'));
  await workflow.handle(message(tvirus+'@s.whatsapp.net', undefined, '!crew approve pick M001'));
  const shortlist = await workflow.handle(message(owner+'@s.whatsapp.net', undefined, '!crew shortlist'));
  assert.match(shortlist.text, /No pending mixes/);
});

test('stale queued commands cannot mutate the tracker after startup', async () => {
  const now = Date.parse('2026-12-10T08:00:00+02:00');
  const workflow = await fresh({ now: () => now });
  await workflow.handle(message(group, '27840000000@s.whatsapp.net', '!crew submit Mix | DJ | 2026-12-20', {}, now));
  assert.equal(await workflow.handle(message(owner+'@s.whatsapp.net', undefined, '!crew approve release M001', {}, 1_000)), null);
  const shortlist = await workflow.handle(message(owner+'@s.whatsapp.net', undefined, '!crew shortlist', {}, now));
  assert.match(shortlist.text, /M001/);
});

test('nonexistent calendar dates are rejected without consuming a tracker ID', async () => {
  const workflow = await fresh();
  for (const date of ['2027-02-30', '2027-13-01']) {
    const invalid = await workflow.handle(message(group, '27840000000@s.whatsapp.net', `!crew submit Impossible | DJ | ${date}`));
    assert.match(invalid.text, /Use:/);
  }
  const valid = await workflow.handle(message(group, '27840000000@s.whatsapp.net', '!crew submit Real | DJ | 2027-02-28'));
  assert.match(valid.text, /Mix M001 saved/);
});

test('crew replies have per-sender and overall abuse limits', async () => {
  const start = Date.parse('2026-12-10T08:00:00+02:00');
  const oneSender = await fresh({ now: () => start });
  const rapid = [];
  for (let index = 0; index < 100; index++) {
    rapid.push(await oneSender.handle(message(group, '27840000000@s.whatsapp.net', '!crew submit Impossible | DJ | 2027-02-30', {}, start)));
  }
  assert.equal(rapid.filter(Boolean).length, 10);

  let current = start;
  const wholeGroup = await fresh({ now: () => current });
  const replies = [];
  for (let index = 0; index < 101; index++) {
    replies.push(await wholeGroup.handle(message(group, `${27840000000 + index}@s.whatsapp.net`, '!crew submit Impossible | DJ | 2027-02-30', {}, current)));
    current += 1_001;
  }
  assert.equal(replies.filter(Boolean).length, 100);
  assert.equal(replies.at(-1), null);
});

test('pending scheduled work can be delivered immediately after restart', async () => {
  const now = Date.parse('2026-12-18T10:00:00+02:00');
  const directory = await mkdtemp(path.join(tmpdir(), 'crew-restart-'));
  const options = { groupId: group, ownerPhone: owner, tvirusPhone: tvirus, replyEnabled: true, now: () => now };
  const initial = createCrewGroupWorkflow(directory, options);
  await initial.handle(message(group, '27840000000@s.whatsapp.net', '!crew submit Mix | DJ | 2026-12-20', {}, now));
  const restarted = createCrewGroupWorkflow(directory, options), sent = [];
  await restarted.deliverScheduled(async draft => sent.push(draft), now);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].jid, group);
});

test('a failed scheduled send leaves later recipients pending', async () => {
  const monday = Date.parse('2026-12-14T10:00:00+02:00');
  const workflow = await fresh({ now: () => monday });
  await workflow.handle(message(group, '27840000000@s.whatsapp.net', '!crew submit Mix | DJ | 2026-12-20', {}, monday));
  let attempts = 0;
  await assert.rejects(workflow.deliverScheduled(async () => {
    attempts++;
    throw new Error('network');
  }, monday), /network/);
  assert.equal(attempts, 1);
  const pending = await workflow.scheduled(monday);
  assert.equal(pending.length, 1);
  assert.equal(pending[0].jid, tvirus+'@s.whatsapp.net');
});
