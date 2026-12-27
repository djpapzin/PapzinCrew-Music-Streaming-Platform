import test from 'node:test';
import assert from 'node:assert/strict';
import { createPolicy, publicCatalogSnapshot, renderReply } from './policy.mjs';
const started = 1700000000000;
const tester = '27730000000';
const message = (changes = {}) => ({ key: { remoteJid: tester+'@s.whatsapp.net', id: 'a' }, messageTimestamp: started/1000, message: { conversation: '!crew downloads' }, ...changes });
const policy = (changes = {}) => { const decide = createPolicy({ tester, started, enabled: true, ...changes }); return (type, msg, now = started) => decide(type, msg, now); };
test('only explicit commands from tester direct chat', () => {
  assert.equal(policy()('notify', message()).question, 'downloads');
  for (const remoteJid of ['123@g.us','status@broadcast','27840000000@s.whatsapp.net']) {
    assert.equal(policy()('notify', message({ key: { remoteJid, id:'a' } })), null);
  }
  assert.equal(policy()('notify', message({message:{conversation:'hi'}})), null);
  assert.equal(policy()('notify', message({key:{remoteJid:tester+'@s.whatsapp.net', id:'a',fromMe:true}})),null);
});
test('verified LID alternate is accepted; arbitrary alternate cannot open groups', () => {
  assert.ok(policy()('notify',message({key:{remoteJid:'123@lid',remoteJidAlt:tester+'@s.whatsapp.net',id:'a'}})));
  assert.equal(policy()('notify',message({key:{remoteJid:'123@g.us',remoteJidAlt:tester+'@s.whatsapp.net',id:'a'}})),null);
});
test('default off, history, stale events, expired session', () => {
  assert.equal(policy({enabled:false})('notify',message()),null);
  assert.equal(policy()('append',message()),null);
  assert.equal(policy()('notify',message({messageTimestamp:started/1000-60})),null);
  assert.equal(policy()('notify',message(),started+31*60_000),null);
});
test('duplicates, rate and reply budget are bounded', () => {
  const decide=policy({maxReplies:2});
  assert.ok(decide('notify',message(),started));
  assert.equal(decide('notify',message(),started+6000),null);
  const second=message({key:{remoteJid:tester+'@s.whatsapp.net',id:'b'}});
  assert.equal(decide('notify',second,started+1000),null);
  assert.ok(decide('notify',second,started+6000));
  assert.equal(decide('notify',message({key:{remoteJid:tester+'@s.whatsapp.net',id:'c'}}),started+12000),null);
});
test('retains nested artists without copying storage fields into help snapshots', () => {
  const [row]=publicCatalogSnapshot([{id:12,title:'TPW 12',availability:'public',
    artist:{name:'Example DJ'},genre:'House',file_path:'private-path',cached_audio_url:'private-url'}]);
  assert.equal(row.artist_name,'Example DJ');
  assert.equal(row.genre,'House');
  assert.equal(row.file_path,undefined);
  assert.equal(row.cached_audio_url,undefined);
});
test('release checks and listener snapshots accept only public and legacy null visibility', () => {
  const rows=['public',null,'private','unlisted','unknown',undefined].map((availability,i)=>({id:i+1,availability}));
  const result=publicCatalogSnapshot([...rows,null,{id:0,availability:'public'},{id:8}]);
  assert.deepEqual(result.map(row=>[row.id,row.availability]),[[1,'public'],[2,'public']]);
  assert.deepEqual(publicCatalogSnapshot(null),[]);
});
test('renders public help-engine URLs without exposing development, private or storage URLs', () => {
  const site='https://mixes.djpapzin.com';
  const allowed=['/track/237','/search','/upload','/install','/'].map(path=>site+path);
  const rejected=['https://crew.djpapzin.com/track/237','https://storage.example/private?secret=1',
    site+'/track/0',site+'/admin',site+'/track/237?secret=1',site+'.example/track/237'];
  const text=renderReply({answer:'Hello',links:[...allowed,...rejected].map(url=>({url}))});
  assert.deepEqual(text.split('\n').filter(line=>line.startsWith('https:')),allowed);
});


test('persistent mode requires owner; budget rolls over while old messages stay ignored',()=>{
 assert.throws(()=>policy({persistent:true}),/owner-only/);
 const decide=policy({persistent:true,owner:tester,maxReplies:1});
 assert.ok(decide('notify',message(),started));
 assert.equal(decide('notify',message({key:{remoteJid:tester+'@s.whatsapp.net',id:'b'}}),started+6000),null);
 const later=started+31*60_000;
 assert.equal(decide('notify',message(),later),null);
 assert.ok(decide('notify',message({key:{remoteJid:tester+'@s.whatsapp.net',id:'new'},messageTimestamp:later/1000}),later));
});

test('release media is accepted only from the envelope-verified owner with an explicit caption',()=>{
 const media={videoMessage:{caption:'!crew release guest48 teaser',mimetype:'video/mp4',fileLength:100}};
 assert.ok(policy({owner:tester})('notify',message({message:media})).attachment);
 assert.equal(policy()('notify',message({message:media})),null);
 assert.equal(policy({owner:tester})('notify',message({message:{videoMessage:{...media.videoMessage,caption:'hi'}}})),null);
 assert.equal(policy({owner:tester})('notify',message({key:{remoteJid:'123@g.us',id:'a'},message:media})),null);
});

test('linked-device addresses normalize without expanding owner or listener access',()=>{
 const decide=policy({owner:tester});
 const result=decide('notify',message({key:{remoteJid:'123456:9@lid',remoteJidAlt:tester+':4@s.whatsapp.net',id:'device-test'}}));
 assert.equal(result.role,'owner');assert.equal(result.jid,'123456@lid');
 assert.equal(policy({owner:tester})('notify',message({key:{remoteJid:'123456:9@lid',remoteJidAlt:'27840000000:4@s.whatsapp.net',id:'other'}})),null);
 assert.equal(policy({owner:tester})('notify',message({key:{remoteJid:'123456:9@g.us',remoteJidAlt:tester+':4@s.whatsapp.net',id:'group'}})),null);
});
