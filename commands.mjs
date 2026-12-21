import { createHash } from 'node:crypto';

export class RequestError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export function binding(session) {
  return createHash('sha256').update(JSON.stringify([session.id, session.location, session.agent, session.permissions])).digest('hex');
}

export function checkSession(session, body) {
  if (!session?.location?.directory || session.time.archived || session.parentID || session.id !== body.sessionID ||
      (body.binding !== undefined && binding(session) !== body.binding)) {
    throw new RequestError(409, 'Cambió la sesión o su ubicación. Volvé a abrir el menú.');
  }
}

const identifier = value => typeof value === 'string' && /^[\p{L}\p{N}_.:@/+~-]{1,128}$/u.test(value);
const caption = text => typeof text === 'string' ? text.replace(/\s+/g,' ').slice(0,180) : '';

export async function catalog(client, session, body) {
  checkSession(session, body);
  const location = session.location;
  const [commands, skills] = await Promise.allSettled([client.command.list({location}), client.skill.list({location})]);
  // V2 exposes no executor identity. Never use a command's name or description as authorization.
  return {
    binding: binding(session),
    commands: commands.value?.data.filter(c => identifier(c.name)).map(c => ({ name:c.name, description:caption(c.description) })) ?? null,
    skills: skills.value?.data.filter(s => identifier(s.id)).map(s => ({ id:s.id, description:caption(s.description) })) ?? null,
  };
}

export const permissionSource = 'tareas-composer';

export async function promptSkills(client, session, body) {
  if (body.skills === undefined) return {};
  checkSession(session, body);
  const ids = body.skills;
  if (!body.binding || !Array.isArray(ids) || !ids.length || ids.length > 12 || new Set(ids).size !== ids.length || !ids.every(identifier)) {
    throw new RequestError(400, 'Selección de habilidades no válida.');
  }
  const {data} = await client.skill.list({location:session.location});
  if (!ids.every(id => data.some(s => s.id === id))) throw new RequestError(409, 'Volvé a elegir las habilidades disponibles en esta sesión.');
  const sessionID = session.id;
  const pending = (await client.permission.list({sessionID})).find(p => p.metadata?.source === permissionSource && p.action === 'skill');
  if (pending) {
    if (pending.metadata.messageID !== body.id || pending.metadata.binding !== body.binding || JSON.stringify(ids) !== JSON.stringify(pending.resources)) {
      throw new RequestError(409,'Hay una solicitud de habilidades pendiente. Revisala antes de continuar.');
    }
    if (!body.skillApproval) return {approval:pending.id};
    if (body.skillApproval !== pending.id) throw new RequestError(409,'El permiso de habilidades cambió.');
    await client.permission.reply({sessionID,requestID:pending.id,decision:'once'});
    return {skills:ids.map(id => ({id}))};
  }
  if (body.skillApproval) throw new RequestError(409,'El permiso de habilidades ya no está pendiente.');
  const {effect,id} = await client.permission.create({sessionID,agent:session.agent,action:'skill',resources:ids,save:[],
    metadata:{source:permissionSource,messageID:body.id,binding:body.binding}});
  if (effect === 'ask' && id) return {approval:id};
  if (effect !== 'allow') throw new RequestError(403, 'OpenCode no autorizó las habilidades. Revisá los permisos en la sesión.');
  return { skills:ids.map(id => ({id})) };
}

export async function compactSession(client, session, body) {
  checkSession(session, body);
  const { id, delivery } = body;
  if (!body.binding || !/^msg_[a-f0-9-]{36}$/.test(id) || !['queue','steer'].includes(delivery) ||
      Object.keys(body).some(key => !['id','sessionID','binding','delivery'].includes(key))) {
    throw new RequestError(400, 'La compactación no admite argumentos ni adjuntos.');
  }
  await client.session.compact({sessionID:session.id, id, delivery});
  return {ok:true};
}
