import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('local POST boundary runs before any integration or command', {timeout:10000}, async t => {
  const state = await mkdtemp(join(tmpdir(),'starter-'));
  const probe = createServer().listen(0,'127.0.0.1');
  await once(probe,'listening');
  const port = probe.address().port;
  await new Promise(resolve => probe.close(resolve));
  const child = spawn(process.execPath,['server.mjs'],{
    cwd:new URL('../',import.meta.url),env:{HOME:state,TAREAS_STATE_DIR:state,PORT:String(port)},
  });
  t.after(async () => {
    if (child.exitCode === null && child.kill()) await once(child,'exit');
    await rm(state,{recursive:true,force:true});
  });
  await once(child.stdout,'data',{signal:t.signal});
  const origin = `http://127.0.0.1:${port}`;
  const post = (path,payload,headers={}) => fetch(`${origin}/api/${path}`,{
    method:'POST',headers:{origin,'content-type':'application/json',...headers},body:JSON.stringify(payload),
  });
  for (const route of ['plugins/inventory','chat/ses_example/plugins/prepare','chat/ses_example/plugins/confirm','chat/ses_example/plugins/approve','chat/ses_example/compact']) {
    assert.equal((await post(route,{},{origin:'https://example.org'})).status,403);
    assert.equal((await post(route,{}, {'sec-fetch-site':'cross-site'})).status,403);
    assert.equal((await post(route,{}, {'content-type':'text/plain'})).status,403);
    assert.equal((await post(route,{})).status,503);
  }
  assert.equal((await post('plugins/inventory',{args:['other']})).status,400);
  for (const path of ['chat/ses_example/prompt',`tasks/T-${42}/prompt`]) {
    assert.equal((await post(path,{text:'  /review changes'})).status,400);
    assert.equal((await post(path,{text:'/plugin-kit plugin install sample@demo'})).status,400);
  }
});
