import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createCrewGroupWorkflow } from './group.mjs';

const group = '120363000000000000@g.us', owner = '27820000000', tvirus = '27830000000';
const message = (remoteJid, participant, text) => ({ key: { remoteJid, participant, id: Math.random().toString() }, message: { conversation: text } });
const fresh = async options => createCrewGroupWorkflow(await mkdtemp(path.join(tmpdir(), 'crew-group-')), { groupId: group, ownerPhone: owner, tvirusPhone: tvirus, ...options });

test('only the configured group accepts submissions and unset config blocks every group', async () => {
  const workflow = await fresh();
  assert.equal(await workflow.handle(message('999@g.us', owner+'@s.whatsapp.net', '!crew submit Mix | DJ | 2026-12-20')), null);
  assert.match((await workflow.handle(message(group, owner+'@s.whatsapp.net', '!crew submit Mix | DJ | 2026-12-20'))).text, /saved/);
  const disabled = createCrewGroupWorkflow(await mkdtemp(path.join(tmpdir(), 'crew-off-')), { ownerPhone: owner, tvirusPhone: tvirus });
  assert.equal(disabled.enabled, false);
  assert.equal(await disabled.handle(message(group, owner+'@s.whatsapp.net', '!crew submit Mix | DJ | 2026-12-20')), null);
});

test('a due reminder is emitted once exactly two days ahead', async () => {
  const now = Date.parse('2026-12-18T10:00:00+02:00');
  const workflow = await fresh({ now: () => now });
  await workflow.handle(message(group, '27840000000@s.whatsapp.net', '!crew submit Mix | DJ | 2026-12-20'));
  const first = await workflow.scheduled(now), second = await workflow.scheduled(now);
  assert.equal(first.filter(row => row.jid === group).length, 1);
  assert.match(first[0].text, /due in 2 days/);
  assert.equal(second.length, 0);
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
