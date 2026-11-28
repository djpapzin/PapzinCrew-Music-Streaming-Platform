import { FormEvent, useEffect, useState } from 'react';
import { MessageSquare, Star } from 'lucide-react';
import { API_BASE } from '../lib/api';

interface Comment { id:string; name:string; comment:string; created_at:string }
interface Engagement { rating_count:number; average_rating:number|null; viewer_rating:number|null; comments:Comment[] }
const empty:Engagement={rating_count:0,average_rating:null,viewer_rating:null,comments:[]};

function visitorId() {
  const key='papzincrew-mix-engagement-id';
  try { const saved=localStorage.getItem(key); if(saved)return saved; const next=crypto.randomUUID();localStorage.setItem(key,next);return next; }
  catch { return crypto.randomUUID(); }
}

export default function MixEngagement({mixId}:{mixId:string}) {
  const [visitor]=useState(visitorId);
  const [data,setData]=useState<Engagement>(empty);
  const [rating,setRating]=useState(0);const [comment,setComment]=useState('');const [name,setName]=useState('');const [website,setWebsite]=useState('');
  const [loading,setLoading]=useState(true);const [busy,setBusy]=useState(false);const [error,setError]=useState('');const [notice,setNotice]=useState('');
  useEffect(()=>{const controller=new AbortController();setLoading(true);setError('');
    fetch(`${API_BASE}/mix-engagement/${encodeURIComponent(mixId)}?visitor_id=${encodeURIComponent(visitor)}`,{signal:controller.signal})
      .then(async response=>{if(!response.ok)throw new Error('Ratings are temporarily unavailable.');return response.json();})
      .then(value=>{if(!controller.signal.aborted){setData(value);setRating(value.viewer_rating||0);}})
      .catch(reason=>{if(!controller.signal.aborted&&reason.name!=='AbortError')setError(reason.message);})
      .finally(()=>{if(!controller.signal.aborted)setLoading(false);});return()=>controller.abort();},[mixId,visitor]);
  async function submit(event:FormEvent){event.preventDefault();if(busy||(!rating&&comment.trim().length<3))return;setBusy(true);setError('');setNotice('');
    try{const response=await fetch(`${API_BASE}/mix-engagement/${encodeURIComponent(mixId)}`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({visitor_id:visitor,rating:rating||null,comment,name,website})});
      if(!response.ok){const message=response.status===409?'This browser already has a published comment on this mix.':response.status===429?'Too many feedback attempts right now. Please try later.':'Could not save your feedback. It is still in the form; please retry.';throw new Error(message);}
      const value=await response.json();setData(value);setComment('');setName('');setNotice(value.comment_status==='pending'?'Thanks! Your rating is live and your comment is waiting for DJ Papzin’s approval.':'Thanks! Your rating was saved.');
    }catch(reason){setError(reason instanceof Error?reason.message:'Could not save your feedback.');}finally{setBusy(false);}}
  return <section className="rounded-2xl border border-purple-400/20 bg-white/5 p-5 sm:p-6 space-y-5">
    <div><h3 className="text-xl font-semibold flex items-center gap-2"><MessageSquare size={20}/> Rate and discuss this mix</h3><p className="mt-1 text-sm text-gray-400">No account needed. Ratings appear immediately; DJ Papzin approves comments before they become public.</p></div>
    <div aria-live="polite">{loading?'Loading ratings…':data.rating_count?<><span className="text-2xl font-bold">{data.average_rating}</span><span className="text-yellow-300"> ★</span><span className="text-gray-400"> from {data.rating_count} {data.rating_count===1?'rating':'ratings'}</span></>:<span className="text-gray-400">Be the first to rate this mix.</span>}</div>
    <form onSubmit={submit} className="space-y-4">
      <fieldset><legend className="text-sm mb-2">Your rating</legend><div className="flex gap-1">{[1,2,3,4,5].map(value=><button key={value} type="button" aria-label={`${value} star${value===1?'':'s'}`} aria-pressed={rating===value} onClick={()=>setRating(value)} className="min-h-11 min-w-11 rounded-lg hover:bg-white/10"><Star className={`mx-auto ${value<=rating?'fill-yellow-300 text-yellow-300':'text-gray-500'}`}/></button>)}</div></fieldset>
      <label className="block text-sm">Comment (optional)<textarea minLength={3} maxLength={600} value={comment} onChange={event=>setComment(event.target.value)} placeholder="What did you enjoy, or what could make the next mix even better?" className="mt-1 block min-h-24 w-full rounded-lg bg-black/30 p-3"/></label>
      {comment&&<label className="block text-sm">Display name (optional)<input maxLength={40} value={name} onChange={event=>setName(event.target.value)} placeholder="Anonymous" className="mt-1 block w-full rounded-lg bg-black/30 p-3"/></label>}
      <div hidden aria-hidden="true"><label>Website<input tabIndex={-1} value={website} onChange={event=>setWebsite(event.target.value)}/></label></div>
      {error&&<p role="alert" className="text-sm text-amber-200">{error}</p>}{notice&&<p role="status" className="text-sm text-green-200">{notice}</p>}
      <button disabled={busy||(!rating&&comment.trim().length<3)} className="min-h-11 rounded-lg bg-purple-600 px-5 font-semibold disabled:opacity-50">{busy?'Saving…':'Send feedback'}</button>
    </form>
    <div className="space-y-3"><h4 className="font-semibold">Listener comments</h4>{data.comments.length===0?<p className="text-sm text-gray-400">No approved comments yet.</p>:data.comments.map(item=><article key={item.id} className="rounded-xl bg-black/20 p-4"><p className="whitespace-pre-wrap break-words">{item.comment}</p><p className="mt-2 text-xs text-gray-400">{item.name||'Anonymous'} · {new Date(item.created_at).toLocaleDateString()}</p></article>)}</div>
  </section>;
}
