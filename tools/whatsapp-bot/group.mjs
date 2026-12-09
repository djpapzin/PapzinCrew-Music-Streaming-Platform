import { chmod, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import path from 'node:path';

const GROUP = /^\d+(?:-\d+)?@g\.us$/;
const PHONE = /^\d{10,15}$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const clean = (value, max) => typeof value === 'string' && value.trim() && value.trim().length <= max && !/[\r\n]/.test(value) ? value.trim() : null;
const saDate = now => new Date(now).toLocaleDateString('en-CA', { timeZone: 'Africa/Johannesburg' });
const day = value => Date.parse(value + 'T12:00:00+02:00');
const senderPhone = key => {
  const jid = key?.participantAlt ?? key?.participant ?? key?.remoteJidAlt ?? key?.remoteJid;
  return typeof jid === 'string' ? jid.match(/^(\d+)(?::\d+)?@(?:s\.whatsapp\.net|lid)$/)?.[1] ?? null : null;
};
const textOf = message => message?.message?.conversation ?? message?.message?.extendedTextMessage?.text ?? null;

export function createCrewGroupWorkflow(directory, { groupId, ownerPhone, tvirusPhone, now = () => Date.now() } = {}) {
  if (!directory || !path.isAbsolute(directory)) throw new Error('Absolute crew group state directory required');
  const enabled = GROUP.test(groupId ?? '');
  if (ownerPhone !== undefined && !PHONE.test(ownerPhone)) throw new Error('Invalid DJ approver number');
  if (tvirusPhone !== undefined && !PHONE.test(tvirusPhone)) throw new Error('Invalid DJ T-Virus approver number');
  const approvers = new Set([ownerPhone, tvirusPhone].filter(Boolean));
  const file = path.join(directory, 'crew-group.json');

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
    const key = message?.key;
    if (key?.fromMe) return null;
    const text = textOf(message);
    const phone = senderPhone(key);
    if (typeof text !== 'string' || !phone) return null;
    const isGroup = GROUP.test(key?.remoteJid ?? '');
    if (isGroup && (!enabled || key.remoteJid !== groupId)) return null;
    if (!isGroup && !approvers.has(phone)) return null;
    const state = await load();
    if (isGroup) {
      const match = text.match(/^!crew\s+submit\s+([^|]+)\|([^|]+)\|\s*(\d{4}-\d{2}-\d{2})\s*$/i);
      if (!match) return null;
      const title = clean(match[1], 160), dj = clean(match[2], 100), due = match[3];
      if (!title || !dj || !DATE.test(due) || !Number.isFinite(day(due))) return { jid: groupId, text: 'Use: !crew submit Mix title | DJ name | YYYY-MM-DD. WhatsApp is the only submission route; no Google Form is used.' };
      if (state.submissions.length >= 200) return { jid: groupId, text: 'The mix tracker is full. An approver must review it before more submissions.' };
      const id = `M${String(state.next++).padStart(3, '0')}`;
      state.submissions.push({ id, title, dj, due, submittedBy: phone, submittedAt: now(), status: 'submitted', approvals: {}, reminder: null });
      await save(state);
      return { jid: groupId, text: `Mix ${id} saved in the Crew Helper tracker for ${due}. It is not approved or released.` };
    }
    let match = text.match(/^!crew\s+approve\s+(pick|release)\s+(M\d{3})\s*$/i);
    if (match) {
      const item = state.submissions.find(row => row.id === match[2].toUpperCase());
      if (!item) return { jid: phone + '@s.whatsapp.net', text: 'That tracker ID was not found.' };
      item.approvals[match[1].toLowerCase()] = { by: phone, at: now() };
      item.status = match[1].toLowerCase() === 'release' ? 'release-approved' : 'pick-approved';
      await save(state);
      return { jid: phone + '@s.whatsapp.net', text: `${item.id} ${match[1].toLowerCase()} approved by a configured approver. Nothing was posted or released automatically.` };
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
        item.reminder = today;
        messages.push({ jid: groupId, text: `Crew Helper reminder: ${item.id} · ${item.title} by ${item.dj} is due in 2 days (${item.due}).` });
      }
    }
    const weekday = new Intl.DateTimeFormat('en-US', { weekday: 'short', timeZone: 'Africa/Johannesburg' }).format(new Date(at));
    if (weekday === 'Mon' && state.monday !== today) {
      state.monday = today;
      const rows = state.submissions.filter(row => row.status === 'submitted' || row.status === 'pick-approved').slice(0, 10);
      const body = rows.length ? rows.map(row => `${row.id} · ${row.title} · ${row.dj} · due ${row.due}`).join('\n') : 'No pending mixes.';
      for (const phone of approvers) messages.push({ jid: phone + '@s.whatsapp.net', text: `Crew Helper · private Monday shortlist draft\n\n${body}\n\nDraft only. Nothing public was posted.` });
    }
    if (messages.length) await save(state);
    return messages;
  }
  return { enabled, groupId: enabled ? groupId : null, handle, scheduled };
}
