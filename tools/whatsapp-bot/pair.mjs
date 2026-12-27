import { privateAuth } from './auth.mjs';
// Pairing only: intentionally has no message handlers, sends or group actions.
import { mkdir, chmod } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import makeWASocket, { DisconnectReason } from '@whiskeysockets/baileys';
import pino from 'pino';

export const PRE_PING_DELAY_MS = 60_000;
export const PAIRING_WINDOW_MS = 5 * 60_000;

const FATAL_DISCONNECTS = new Set([
  DisconnectReason.loggedOut,
  DisconnectReason.forbidden,
  DisconnectReason.connectionReplaced,
  DisconnectReason.multideviceMismatch,
]);

export function disconnectStatus(error) {
  const status = error?.output?.statusCode ?? error?.statusCode;
  return Number.isInteger(status) ? status : undefined;
}

export function isPrivateTelegramChatId(value) {
  return /^[1-9]\d*$/.test(value ?? '');
}

export function reconnectDelay({status, codeIssued, deadlineAt, now, attempt, preCodeFailures}) {
  if (codeIssued && (!deadlineAt || now >= deadlineAt)) return false;
  if (status !== undefined && FATAL_DISCONNECTS.has(status)) return false;
  if (!codeIssued && preCodeFailures >= 2) return false;
  if (status === DisconnectReason.restartRequired) return 0;
  return Math.min(10_000, 1_000 * 2 ** Math.min(Math.max(attempt - 1, 0), 4));
}

export async function reconnectAfterFlush({flush, schedule, delay}) {
  await flush();
  schedule(delay);
}

export async function sendTelegramMessage({token, chatId, text, fetchImpl = fetch}) {
  const url = `https://api.telegram.org/bot${token}/sendMessage`;
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    try {
      const response = await fetchImpl(url, {
        method: 'POST',
        headers: {'content-type': 'application/json'},
        body: JSON.stringify({chat_id: chatId, text, disable_web_page_preview: true}),
        signal: AbortSignal.timeout(20_000),
      });
      const result = await response.json();
      const messageId = result?.result?.message_id;
      if (result?.ok === true && Number.isInteger(messageId)) return messageId;
    } catch {
      // The second bounded attempt is the only retry; never print request data.
    }
  }
  throw new Error('Telegram delivery failed after two attempts.');
}

function sastTime(timestamp) {
  return new Intl.DateTimeFormat('en-ZA', {
    timeZone: 'Africa/Johannesburg',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(new Date(timestamp));
}

function wait(milliseconds) {
  return new Promise(resolve => setTimeout(resolve, milliseconds));
}

export async function main() {
  process.umask(0o077);
  const phone = process.env.WA_BOT_PHONE;
  const directory = process.env.WA_AUTH_DIR;
  const telegramToken = process.env.TELEGRAM_BOT_TOKEN;
  const telegramChatId = process.env.TELEGRAM_CHAT_ID;
  if (!/^\d{10,15}$/.test(phone ?? '') || !directory || !path.isAbsolute(directory)) {
    throw new Error('Set WA_BOT_PHONE in international digits and an absolute private WA_AUTH_DIR.');
  }
  if (!telegramToken || !isPrivateTelegramChatId(telegramChatId)) {
    throw new Error('Set the private Telegram bot token and positive private-user chat ID.');
  }
  await mkdir(directory, {recursive: true, mode: 0o700});
  await chmod(directory, 0o700);

  const prePingMessageId = await sendTelegramMessage({
    token: telegramToken,
    chatId: telegramChatId,
    text: 'Crew Helper code coming in 1 minute — have WhatsApp > Linked devices > Link with phone number ready',
  });
  console.log(`PAIR_PREPING_DELIVERED=yes message_id=${prePingMessageId}`);
  await wait(PRE_PING_DELAY_MS);

  let currentSocket;
  let deadlineTimer;
  let reconnectTimer;
  let finished = false;
  let pairingRequested = false;
  let codeIssued = false;
  let codeDeadlineAt;
  let reconnectAttempt = 0;
  let preCodeFailures = 0;

  const clearTimers = () => {
    clearTimeout(deadlineTimer);
    clearTimeout(reconnectTimer);
  };

  const finish = (message, exitCode, endSocket = false) => {
    if (finished) return;
    finished = true;
    clearTimers();
    console.log(message);
    if (endSocket) currentSocket?.end();
    setTimeout(() => process.exit(exitCode), 100);
  };

  const startCodeDeadline = () => {
    codeDeadlineAt = Date.now() + PAIRING_WINDOW_MS;
    deadlineTimer = setTimeout(() => {
      finish('Pairing window ended; the delivered code expired. No messages sent.', 0, true);
    }, PAIRING_WINDOW_MS);
  };

  const scheduleConnect = (delay) => {
    console.log(`PAIR_RECONNECT=scheduled delay_ms=${delay}`);
    reconnectTimer = setTimeout(() => {
      connect().catch(() => finish('Pairing reconnect failed safely. No messages sent.', 1));
    }, delay);
  };

  async function connect() {
    if (finished) return;
    const {state, saveCreds, flush} = await privateAuth(directory);
    const sock = makeWASocket({
      auth: state,
      logger: pino({level: 'silent'}),
      markOnlineOnConnect: false,
      syncFullHistory: false,
      shouldSyncHistoryMessage: () => false,
      shouldIgnoreJid: () => true,
      generateHighQualityLinkPreview: false,
    });
    currentSocket = sock;
    sock.ev.on('creds.update', saveCreds);
    sock.ev.on('connection.update', async ({connection, qr, lastDisconnect}) => {
      if (finished || sock !== currentSocket) return;

      if (qr && !state.creds.registered && !pairingRequested) {
        pairingRequested = true;
        try {
          const code = await sock.requestPairingCode(phone);
          codeIssued = true;
          reconnectAttempt = 0;
          startCodeDeadline();
          const expires = sastTime(codeDeadlineAt);
          const messageId = await sendTelegramMessage({
            token: telegramToken,
            chatId: telegramChatId,
            text: `Crew Helper WhatsApp link code: ${code} — expires ${expires} SAST. WhatsApp > Linked devices > Link a device > Link with phone number instead.`,
          });
          console.log(`PAIR_CODE_DELIVERED=yes message_id=${messageId}`);
        } catch {
          finish('Could not request or privately deliver the pairing code. No messages sent.', 1, true);
        }
      }

      if (connection === 'open' && state.creds.registered === true) {
        finished = true;
        clearTimers();
        await flush();
        console.log('PAIR_CONNECTION=open registered=true');
        try {
          const groups = await sock.groupFetchAllParticipating();
          const visible = Object.values(groups).some(group => group?.subject === 'Papzin n Crew');
          console.log(`PAIR_GROUP_VISIBLE=${visible ? 'yes' : 'no'} replies=off`);
        } catch {
          console.log('PAIR_GROUP_VISIBLE=unknown replies=off');
        }
        console.log('Bot number linked. Pairing-only session; no messages sent.');
        setTimeout(() => sock.end(), 30_000);
        setTimeout(() => process.exit(0), 31_000);
        return;
      }

      if (connection === 'close') {
        const status = disconnectStatus(lastDisconnect?.error);
        const reason = status === undefined ? 'unknown' : (DisconnectReason[status] ?? 'unmapped');
        console.log(`PAIR_CONNECTION=close status=${status ?? 'unknown'} reason=${reason}`);
        if (!codeIssued) preCodeFailures += 1;
        reconnectAttempt += 1;
        const delay = reconnectDelay({
          status,
          codeIssued,
          deadlineAt: codeDeadlineAt,
          now: Date.now(),
          attempt: reconnectAttempt,
          preCodeFailures,
        });
        if (delay === false) {
          const expired = codeIssued && codeDeadlineAt && Date.now() >= codeDeadlineAt;
          finish(
            expired
              ? 'Pairing window ended; the delivered code expired. No messages sent.'
              : 'Pairing stopped after a terminal close or two pre-code closes. No messages sent.',
            expired ? 0 : 1,
          );
          return;
        }
        await reconnectAfterFlush({flush, schedule: scheduleConnect, delay});
      }
    });
  }

  await connect();
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  main().catch(() => {
    console.error('Pairing failed safely. No credentials or codes were logged.');
    process.exitCode = 1;
  });
}
