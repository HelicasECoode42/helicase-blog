import test from 'node:test';
import assert from 'node:assert/strict';
import { snapshot } from './github-snapshot.mjs';

test('public only, hidden names, pagination, author, SHA deduplication and dates', async () => {
  const repo = {full_name:'me/A',private:false,visibility:'public'};
  const entry = {sha:'one',commit:{committer:{date:'2026-12-10T00:00:00Z'}}};
  const request = async url => {
    const {pathname, searchParams} = new URL(url);
    if (pathname === '/users/me/repos') return Response.json([repo,{...repo,private:true,full_name:'me/B'},{...repo,full_name:'me/C'}]);
    assert.equal(pathname,'/repos/me/A/commits');
    assert.equal(searchParams.get('author'),'me');
    return Response.json(searchParams.get('page') === '1' ? Array(100).fill(entry) :
      [{...entry,sha:'two'},{sha:'old',commit:{committer:{date:'2025-01-01'}}}]);
  };
  assert.deepEqual(await snapshot('me',['me/c'],request,new Date('2026-12-17')), [{name:'me/A',dates:Array(2).fill(entry.commit.committer.date)}]);
});
test('API errors abort snapshot', async () => {
  await assert.rejects(snapshot('me',[],async () => new Response('',{status:403})), /403/);
});
