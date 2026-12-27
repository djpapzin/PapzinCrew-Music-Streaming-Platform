import assert from 'node:assert/strict';
import test from 'node:test';
import { DisconnectReason } from '@whiskeysockets/baileys';
import {
  PAIRING_WINDOW_MS,
  disconnectStatus,
  isPrivateTelegramChatId,
  reconnectDelay,
  reconnectAfterFlush,
  sendTelegramMessage,
} from './pair.mjs';

test('pairing-code delivery accepts only positive private Telegram chat IDs', () => {
  assert.equal(isPrivateTelegramChatId('123'), true);
  assert.equal(isPrivateTelegramChatId('-123'), false);
  assert.equal(isPrivateTelegramChatId('0'), false);
  assert.equal(isPrivateTelegramChatId('group'), false);
});

test('pairing reconnects immediately after WhatsApp requests a restart', () => {
  assert.equal(reconnectDelay({
    status: DisconnectReason.restartRequired,
    codeIssued: true,
    deadlineAt: 10_000,
    now: 1_000,
    attempt: 4,
    preCodeFailures: 0,
  }), 0);
});

test('pairing flushes updated credentials before it schedules a reconnect', async () => {
  const events = [];
  await reconnectAfterFlush({
    flush: async () => {
      await Promise.resolve();
      events.push('flushed');
    },
    schedule: delay => events.push(`scheduled:${delay}`),
    delay: 0,
  });
  assert.deepEqual(events, ['flushed', 'scheduled:0']);
});

test('pairing reconnects transient closes with the same auth until code expiry', () => {
  for (const status of [
    DisconnectReason.connectionClosed,
    DisconnectReason.connectionLost,
    DisconnectReason.badSession,
    DisconnectReason.unavailableService,
    undefined,
  ]) {
    assert.equal(reconnectDelay({
      status,
      codeIssued: true,
      deadlineAt: PAIRING_WINDOW_MS,
      now: 1_000,
      attempt: 1,
      preCodeFailures: 0,
    }), 1_000);
  }
});

test('pairing stops at expiry and for terminal auth closes', () => {
  for (const status of [
    DisconnectReason.loggedOut,
    DisconnectReason.forbidden,
    DisconnectReason.connectionReplaced,
    DisconnectReason.multideviceMismatch,
  ]) {
    assert.equal(reconnectDelay({
      status,
      codeIssued: true,
      deadlineAt: 10_000,
      now: 1_000,
      attempt: 1,
      preCodeFailures: 0,
    }), false);
  }
  assert.equal(reconnectDelay({
    status: DisconnectReason.connectionClosed,
    codeIssued: true,
    deadlineAt: 10_000,
    now: 10_000,
    attempt: 1,
    preCodeFailures: 0,
  }), false);
});

test('pairing permits one transient pre-code reconnect and stops after the second close', () => {
  const common = {
    status: DisconnectReason.connectionClosed,
    codeIssued: false,
    deadlineAt: undefined,
    now: 1_000,
    attempt: 1,
  };
  assert.equal(reconnectDelay({...common, preCodeFailures: 1}), 1_000);
  assert.equal(reconnectDelay({...common, preCodeFailures: 2}), false);
});

test('disconnect status reads the Baileys Boom status without exposing error details', () => {
  assert.equal(disconnectStatus({output: {statusCode: DisconnectReason.restartRequired}}), DisconnectReason.restartRequired);
  assert.equal(disconnectStatus({statusCode: DisconnectReason.connectionClosed}), DisconnectReason.connectionClosed);
  assert.equal(disconnectStatus(new Error('opaque')), undefined);
});

test('Telegram delivery retries once and requires ok true with a message id', async () => {
  let attempts = 0;
  const fetchImpl = async () => {
    attempts += 1;
    if (attempts === 1) throw new Error('temporary network failure');
    return {json: async () => ({ok: true, result: {message_id: 42}})};
  };
  assert.equal(await sendTelegramMessage({
    token: 'test-token',
    chatId: '123',
    text: 'private message',
    fetchImpl,
  }), 42);
  assert.equal(attempts, 2);
});

test('Telegram delivery fails closed after two rejected responses', async () => {
  let attempts = 0;
  const fetchImpl = async () => {
    attempts += 1;
    return {json: async () => ({ok: false})};
  };
  await assert.rejects(sendTelegramMessage({
    token: 'test-token',
    chatId: '123',
    text: 'private message',
    fetchImpl,
  }), /Telegram delivery failed after two attempts/);
  assert.equal(attempts, 2);
});
