import { chmod, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import path from 'node:path';

const GROUP = /^\d+(?:-\d+)?@g\.us$/;
const PHONE = /^\d{10,15}$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const REPLY_WINDOW = 30 * 60_000;
const MAX_REPLIES = 100;
const MAX_SENDER_REPLIES = 10;
const validDate = value => {
  const parsed = DATE.test(value) ? new Date(value + 'T00:00:00Z') : null;
  return parsed !== null && Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
};
const clean = (value, max) => typeof value === 'string' && value.trim() && value.trim().length <= max && !/[\r\n]/.test(value) ? value.trim() : null;
const saDate = now => new Date(now).toLocaleDateString('en-CA', { timeZone: 'Africa/Johannesburg' });
const day = value => Date.parse(value + 'T12:00:00+02:00');
const senderPhone = key => {
  const jids = GROUP.test(key?.remoteJid ?? '')
    ? [key?.participant, key?.participantAlt]
    : [key?.remoteJid, key?.remoteJidAlt];
  for (const jid of jids) {
    const phone = typeof jid === 'string' ? jid.match(/^(\d+)(?::\d+)?@s\.whatsapp\.net$/)?.[1] : null;
    if (phone) return phone;
  }
  return null;
};
const textOf = message => message?.message?.conversation ?? message?.message?.extendedTextMessage?.text ?? null;

export function createCrewGroupWorkflow(directory, { groupId, ownerPhone, tvirusPhone, replyEnabled = false, now = () => Date.now() } = {}) {
  if (!directory || !path.isAbsolute(directory)) throw new Error('Absolute crew group state directory required');
  const enabled = replyEnabled === true && GROUP.test(groupId ?? '');
  if (ownerPhone !== undefined && !PHONE.test(ownerPhone)) throw new Error('Invalid DJ approver number');
  if (tvirusPhone !== undefined && !PHONE.test(tvirusPhone)) throw new Error('Invalid DJ T-Virus approver number');
  const approvers = new Set([ownerPhone, tvirusPhone].filter(Boolean));
  const file = path.join(directory, 'crew-group.json');
  const started = now();
  let replyWindowStart = started, replyCount = 0;
  const senderReplies = new Map();

  function allowCrewReply(phone, at) {
    if (at < replyWindowStart || at - replyWindowStart >= REPLY_WINDOW) {
      replyWindowStart = at;
      replyCount = 0;
      senderReplies.clear();
    }
    const rate = senderReplies.get(phone);
    if (replyCount >= MAX_REPLIES || rate?.count >= MAX_SENDER_REPLIES) return false;
    senderReplies.set(phone, { count: (rate?.count ?? 0) + 1 });
    replyCount++;
    return true;
  }

  async function load() {
    await mkdir(directory, { recursive: true, mode: 0o700 }); await chmod(directory, 0o700);
    try { return JSON.parse(await readFile(file, 'utf8')); }
    catch (error) { if (error.code === 'ENOENT') return { next: 1, submissions: [], monday: null }; throw error; }
  }
  async function save(state) {
    const temporary = file + '.' + randomUUID() + '.tmp';
    await writeFile(temporary, JSON.stringify(state), { mode: 0o600, flag: 'wx' }); await rename(temporary, file);
  }
  function posterAndCaption(item) {
    return `Crew Helper · private draft only\n\nPoster copy\n${item.title}\nMixed by ${item.dj}\nDue ${item.due}\n\nCaption draft\n${item.title}, mixed by ${item.dj}, is under review for Papzin n Crew. No release or public post has been approved.`;
  }
  async function handle(message) {
    if (!replyEnabled) return null;
    const key = message?.key;
    if (key?.fromMe) return null;
    if (message?.message?.extendedTextMessage?.contextInfo?.isForwarded) return null;
    const current = now(), received = Number(message?.messageTimestamp) * 1000;
    if (!Number.isFinite(received) || received < Math.max(started - 10_000, current - 120_000) || received > current + 60_000) return null;
    const text = textOf(message);
    const phone = senderPhone(key);
    if (typeof text !== 'string' || !phone) return null;
    const isGroup = GROUP.test(key?.remoteJid ?? '');
    if (isGroup && (!enabled || key.remoteJid !== groupId)) return null;
    if (!isGroup && !approvers.has(phone)) return null;
    if (!/^!crew(?:\s|$)/i.test(text) || !allowCrewReply(phone, current)) return null;
    const state = await load();
    if (isGroup) {
      const match = text.match(/^!crew\s+submit\s+([^|]+)\|([^|]+)\|\s*(\d{4}-\d{2}-\d{2})\s*$/i);
      if (!match) return null;
      const messageId = clean(key?.id, 200);
      if (!messageId || state.submissions.some(item => item.messageId === messageId)) return null;
      const title = clean(match[1], 160), dj = clean(match[2], 100), due = match[3];
      if (!title || !dj || !validDate(due)) return { jid: groupId, text: 'Use: !crew submit Mix title | DJ name | YYYY-MM-DD. WhatsApp is the only submission route; no Google Form is used.' };
      if (state.submissions.length >= 200) return { jid: groupId, text: 'The mix tracker is full. An approver must review it before more submissions.' };
      const id = `M${String(state.next++).padStart(3, '0')}`;
      state.submissions.push({ id, messageId, title, dj, due, submittedBy: phone, submittedAt: now(), status: 'submitted', approvals: {}, reminder: null });
      await save(state);
      return { jid: groupId, text: `Mix ${id} saved in the Crew Helper tracker for ${due}. It is not approved or released.` };
    }
    let match = text.match(/^!crew\s+approve\s+(pick|release)\s+(M\d{3})\s*$/i);
    if (match) {
      const item = state.submissions.find(row => row.id === match[2].toUpperCase());
      if (!item) return { jid: phone + '@s.whatsapp.net', text: 'That tracker ID was not found.' };
      const approval = match[1].toLowerCase();
      item.approvals[approval] = { by: phone, at: now() };
      if (approval === 'release') item.status = 'release-approved';
      else if (item.status !== 'release-approved') item.status = 'pick-approved';
      await save(state);
      return { jid: phone + '@s.whatsapp.net', text: `${item.id} ${approval} approved by a configured approver. Nothing was posted or released automatically.` };
    }
    match = text.match(/^!crew\s+draft\s+(M\d{3})\s*$/i);
    if (match) {
      const item = state.submissions.find(row => row.id === match[1].toUpperCase());
      return { jid: phone + '@s.whatsapp.net', text: item ? posterAndCaption(item) : 'That tracker ID was not found.' };
    }
    if (/^!crew\s+shortlist\s*$/i.test(text)) {
      const rows = state.submissions.filter(row => row.status === 'submitted' || row.status === 'pick-approved').slice(0, 10);
      const body = rows.length ? rows.map(row => `${row.id} · ${row.title} · ${row.dj} · due ${row.due}`).join('\n') : 'No pending mixes.';
      return { jid: phone + '@s.whatsapp.net', text: `Crew Helper · private Monday shortlist draft\n\n${body}\n\nDraft only. An approver must approve each pick and release.` };
    }
    return null;
  }
  async function scheduled(at = now()) {
    if (!enabled) return [];
    const state = await load(), today = saDate(at), messages = [];
    for (const item of state.submissions) {
      const days = Math.round((day(item.due) - day(today)) / 86_400_000);
      if (days === 2 && item.reminder !== today) {
        messages.push({ deliveryId: `reminder:${item.id}:${today}`, jid: groupId, text: `Crew Helper reminder: ${item.id} · ${item.title} by ${item.dj} is due in 2 days (${item.due}).` });
      }
    }
    const weekday = new Intl.DateTimeFormat('en-US', { weekday: 'short', timeZone: 'Africa/Johannesburg' }).format(new Date(at));
    if (weekday === 'Mon') {
      const rows = state.submissions.filter(row => row.status === 'submitted' || row.status === 'pick-approved').slice(0, 10);
      const body = rows.length ? rows.map(row => `${row.id} · ${row.title} · ${row.dj} · due ${row.due}`).join('\n') : 'No pending mixes.';
      for (const phone of approvers) {
        const attempted = typeof state.monday === 'string' ? state.monday === today : state.monday?.[phone] === today;
        if (!attempted) messages.push({ deliveryId: `monday:${phone}:${today}`, jid: phone + '@s.whatsapp.net', text: `Crew Helper · private Monday shortlist draft\n\n${body}\n\nDraft only. Nothing public was posted.` });
      }
    }
    return messages;
  }
  async function recordScheduledAttempt(deliveryId) {
    if (!enabled) return false;
    const state = await load();
    let match = typeof deliveryId === 'string' && deliveryId.match(/^reminder:(M\d{3}):(\d{4}-\d{2}-\d{2})$/);
    if (match) {
      const item = state.submissions.find(row => row.id === match[1]);
      if (!item || item.reminder === match[2]) return false;
      item.reminder = match[2];
      await save(state);
      return true;
    }
    match = typeof deliveryId === 'string' && deliveryId.match(/^monday:(\d{10,15}):(\d{4}-\d{2}-\d{2})$/);
    if (!match || !approvers.has(match[1])) return false;
    const attempted = typeof state.monday === 'string' ? state.monday === match[2] : state.monday?.[match[1]] === match[2];
    if (attempted) return false;
    if (!state.monday || typeof state.monday !== 'object' || Array.isArray(state.monday)) state.monday = {};
    state.monday[match[1]] = match[2];
    await save(state);
    return true;
  }
  async function deliverScheduled(send, at = now()) {
    if (typeof send !== 'function') throw new Error('Scheduled send function required');
    for (const draft of await scheduled(at)) {
      if (!await recordScheduledAttempt(draft.deliveryId)) continue;
      await send({ jid: draft.jid, text: draft.text });
    }
  }
  return { enabled, groupId: enabled ? groupId : null, handle, scheduled, deliverScheduled };
}
