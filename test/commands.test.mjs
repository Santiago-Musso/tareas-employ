import { test } from 'node:test';
import assert from 'node:assert/strict';
import { catalog, promptSkills, compactSession } from '../commands.mjs';

const session = {id:'ses_example', agent:'build', location:{directory:'/demo'},time:{}};
const sessionID = session.id;
const client = {
  command:{list:async () => ({data:[{name:'team/check',description:'Check',template:'hidden'}]})},
  skill:{list:async ({location}) => {
    assert.deepEqual(location,session.location);
    return {data:[{id:'example',name:'Different name',description:'Demo',content:'hidden',path:'hidden'}]};
  }},
  permission:{list:async () => [], create:async () => ({effect:'allow'})},
};

test('discovery returns metadata; attachment rechecks ID, policy and recipient location',async () => {
  const menu = await catalog(client,session,{sessionID});
  assert.deepEqual(menu.commands,[{name:'team/check',description:'Check'}]);
  assert.deepEqual(menu.skills,[{id:'example',description:'Demo'}]);
  const body = {sessionID,binding:menu.binding,skills:['example']};
  assert.deepEqual(await promptSkills(client,session,body),{skills:[{id:'example'}]});
  await assert.rejects(promptSkills(client,session,{...body,skills:['missing']}),{status:409});
  await assert.rejects(promptSkills(client,{...session,location:{directory:'/changed'}},body),{status:409});
  const denied = {...client,permission:{...client.permission,create:async () => ({effect:'deny'})}};
  await assert.rejects(promptSkills(denied,session,body),{status:403});
});

test('a skill ask can only continue from the same draft and is reused on retry',async () => {
  const {binding} = await catalog(client,session,{sessionID});
  const body = {sessionID,binding,id:'msg_example',skills:['example']};
  const pending = [], replies = [];
  const sdk = {...client,permission:{list:async () => pending,reply:async input => replies.push(input),
    create:async request => {pending.push({...request,id:'per_example'});return {id:'per_example',effect:'ask'};}}};
  const {approval} = await promptSkills(sdk,session,body);
  assert.equal((await promptSkills(sdk,session,body)).approval,approval);
  assert.equal(pending.length,1);
  await assert.rejects(promptSkills(sdk,session,{...body,id:'msg_other',skillApproval:approval}));
  assert.equal(replies.length,0);
  assert.deepEqual(await promptSkills(sdk,session,{...body,skillApproval:approval}),{skills:[{id:'example'}]});
  assert.equal(replies[0].decision,'once');
});

test('compaction uses the typed operation with a stable message ID and rejects extra arguments',async () => {
  const {binding} = await catalog(client,session,{sessionID});
  const request = {sessionID,delivery:'queue',id:`msg_${crypto.randomUUID()}`};
  const calls = [];
  const sdk = {session:{compact:async input => calls.push(input)}};
  await compactSession(sdk,session,{...request,binding});
  await assert.rejects(compactSession(sdk,session,{...request,binding,text:'extra'}),{status:400});
  await assert.rejects(compactSession(sdk,{...session,parentID:'ses_parent'},{...request,binding}),{status:409});
  assert.deepEqual(calls,[request]);
});
