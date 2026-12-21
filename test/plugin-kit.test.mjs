import { test } from 'node:test';
import assert from 'node:assert/strict';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { pluginKit } from '../plugin-kit.mjs';
import { pending } from '../opencode.mjs';

function fixture({effect='allow',writable=true,partial=false} = {}) {
  const sessionID = 'ses_test';
  const session = {id:sessionID,agent:'build',location:{directory:'/demo'},time:{}};
  const writes = [], approvals = [];
  const sha = 'a'.repeat(40);
  const markets = {demo:{lastSha:sha,lastCheckedAt:'before',url:'hidden'},other:{lastSha:sha}};
  const plugins = [{name:'sample',marketplace:'demo',installed:null},{name:'sample',marketplace:'other',installed:{activeSha:sha}}];
  const shim = join(process.env.XDG_CONFIG_HOME ?? join(homedir(),'.config'),'opencode','plugins','plugin-kit.ts');
  let permission;
  const sdk = {
    plugin:{list:async () => ({data:[{id:'plugin-kit',features:{server:true},state:{status:'active'},source:{type:'local',path:shim}}]})},
    command:{list:async () => ({data:[{name:'plugin-kit'}]})},
    permission:{
      list:async () => permission?.action === 'shell' && effect === 'ask' ? [permission] : [],
      create:async request => {
        permission = {...request,id:'per_test'};
        return {effect:request.action === 'shell' ? effect : 'allow',id:permission.id};
      },
      get:async () => permission,
      reply:async input => approvals.push(input),
    },
  };
  const kit = pluginKit('/bin/mock',writable,async (_,args,options) => {
    const commands = {'--json plugin list':plugins,'--json marketplace list':markets,'--json self version':{program:'plugin-kit',version:'1.23.0'}};
    if (args[0] === '--json') return {stdout:JSON.stringify(commands[args.join(' ')])};
    assert.equal(options.shell,undefined);
    writes.push(args);
    if (partial) throw new Error('hidden diagnostic');
    if (args[1] === 'update') markets.demo.lastCheckedAt = 'after';
    else plugins[0].installed = args[1] === 'remove' ? null : {activeSha:sha};
    return {stdout:'hidden output'};
  });
  const send = (step,body) => kit.change(sdk,async () => session,step,{sessionID,...body});
  const prepare = async (operation='install',target='sample@demo') => send('prepare',{operation,target,revision:(await kit.inventory()).revision});
  const confirm = ({token}) => send('confirm',{token});
  return {kit,session,markets,sdk,send,prepare,confirm,writes,approvals};
}

test('qualified names, named marketplace only, sanitized read-back, no double application', async () => {
  const f = fixture();
  const preview = await f.prepare();
  assert.equal(f.writes.length,0);
  const results = await Promise.allSettled([f.confirm(preview),f.confirm(preview)]);
  assert.equal(results.filter(r => r.status === 'fulfilled').length,1);
  assert.doesNotMatch(JSON.stringify(results),/hidden/);
  await assert.rejects(f.confirm(preview),{status:409});
  const update = await f.prepare('update','demo');
  assert.deepEqual(update.affected,['sample']);
  await f.confirm(update);
  await f.confirm(await f.prepare('remove'));
  assert.deepEqual(f.writes,[['plugin','install','sample@demo'],['marketplace','update','demo'],['plugin','remove','sample@demo']]);
});

test('permission denial, unavailable service, disabled integration or inactive shim cannot write',async () => {
  for (const mode of ['deny','offline','disabled','inactive']) {
    const f = fixture({effect:mode === 'deny' ? mode : 'allow',writable:mode !== 'disabled'});
    if (mode === 'offline') f.sdk.permission.create = async () => {throw new Error()};
    if (mode === 'inactive') f.sdk.plugin.list = async () => ({data:[]});
    await assert.rejects(async () => f.confirm(await f.prepare()));
    assert.deepEqual(f.writes,[]);
  }
});

test('ask needs a separate, single-use user decision bound to the pending request',async () => {
  const f = fixture({effect:'ask'});
  const approval = await f.confirm(await f.prepare());
  assert.equal(approval.approval,'shell');
  assert.deepEqual(f.approvals,[]);
  assert.deepEqual(f.writes,[]);
  const allow = () => f.send('approve',{token:approval.token});
  await allow();
  await assert.rejects(allow(),{status:409});
  assert.equal(f.approvals[0].decision,'once');
  assert.equal(f.writes.length,1);
});

test('pending approval does not expose paths and cannot outlive a changed policy',async () => {
  const f = fixture({effect:'ask'});
  const approval = await f.confirm(await f.prepare());
  const panel = await pending({...f.sdk,session:{form:{list:async () => []}}},f.session.id);
  assert.deepEqual(panel.permissions[0].resources,[]);
  assert.doesNotMatch(JSON.stringify([panel,approval]),/\/bin\/mock/);
  await assert.rejects(f.prepare(),{status:409});
  f.session.permissions = [{action:'plugin_kit',resource:'*',effect:'deny'}];
  await assert.rejects(f.send('approve',{token:approval.token}),{status:409});
  assert.deepEqual(f.approvals,[]);
  assert.deepEqual(f.writes,[]);
});

test('reject unknown inputs, changed location, changed marketplace and expired tickets',async t => {
  t.mock.method(Date,'now',() => 1000);
  const f = fixture();
  for (const target of ['--all','sample','sample@other','sample@demo extra']) await assert.rejects(f.prepare('install',target));
  const first = await f.prepare();
  f.session.location.directory = '/other';
  await assert.rejects(f.confirm(first),{status:409});
  const second = await f.prepare();
  f.markets.demo.lastSha = 'b'.repeat(40);
  await assert.rejects(f.confirm(second),{status:409});
  const third = await f.prepare();
  Date.now.mock.mockImplementation(() => 1000000);
  await assert.rejects(f.confirm(third),{status:409});
  assert.deepEqual(f.writes,[]);
});

test('indeterminate CLI failure is redacted and never automatically retried',async () => {
  const f = fixture({partial:true});
  const ticket = await f.prepare('update','demo');
  await assert.rejects(f.confirm(ticket),e => e.status === 502 && !e.message.includes('hidden'));
  await assert.rejects(f.confirm(ticket),{status:409});
  assert.equal(f.writes.length,1);
});
