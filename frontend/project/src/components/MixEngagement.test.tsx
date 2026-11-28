import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import MixEngagement from './MixEngagement';

beforeEach(()=>{
 const values=new Map<string,string>();
 vi.stubGlobal('localStorage',{
  getItem:(key:string)=>values.get(key)??null,
  setItem:(key:string,value:string)=>values.set(key,value),
  removeItem:(key:string)=>values.delete(key),
  clear:()=>values.clear(),
 });
});
afterEach(()=>{cleanup();vi.unstubAllGlobals();});

describe('MixEngagement',()=>{
 it('shows the aggregate and sends a moderated listener comment',async()=>{
  const fetchMock=vi.fn()
   .mockResolvedValueOnce({ok:true,json:async()=>({rating_count:2,average_rating:4.5,viewer_rating:null,comments:[{id:'c1',name:'Thato',comment:'Great selection.',created_at:'2026-11-28T10:00:00Z'}]})})
   .mockResolvedValueOnce({ok:true,json:async()=>({rating_count:3,average_rating:4.7,viewer_rating:5,comments:[],comment_status:'pending'})});
  vi.stubGlobal('fetch',fetchMock);render(<MixEngagement mixId="237"/>);
  expect(await screen.findByText('4.5')).toBeInTheDocument();expect(screen.getByText('Great selection.')).toBeInTheDocument();
  await userEvent.click(screen.getByRole('button',{name:'5 stars'}));
  await userEvent.type(screen.getByLabelText('Comment (optional)'),'The last transition was perfect.');
  await userEvent.type(screen.getByLabelText('Display name (optional)'),'Neo');
  await userEvent.click(screen.getByRole('button',{name:'Send feedback'}));
  expect(await screen.findByRole('status')).toHaveTextContent('waiting for DJ Papzin’s approval');
  const request=JSON.parse(fetchMock.mock.calls[1][1].body);
  expect(request).toMatchObject({rating:5,comment:'The last transition was perfect.',name:'Neo'});
  expect(request.visitor_id).toMatch(/^[0-9a-f-]{36}$/);
 });

 it('keeps the form usable when loading or saving fails',async()=>{
  const fetchMock=vi.fn().mockResolvedValueOnce({ok:false}).mockResolvedValueOnce({ok:false,status:429});
  vi.stubGlobal('fetch',fetchMock);render(<MixEngagement mixId="237"/>);
  expect(await screen.findByRole('alert')).toHaveTextContent('temporarily unavailable');
  await userEvent.click(screen.getByRole('button',{name:'4 stars'}));
  await userEvent.click(screen.getByRole('button',{name:'Send feedback'}));
  await waitFor(()=>expect(screen.getByRole('alert')).toHaveTextContent('Too many feedback attempts'));
  expect(screen.getByRole('button',{name:'4 stars'})).toHaveAttribute('aria-pressed','true');
 });
});
