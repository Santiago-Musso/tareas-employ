import { OpenCode } from '@opencode/client';
import { Service } from '@opencode/client/service';
import { permissionSource } from './commands.mjs';

export const sessionIdPattern = /^ses_[A-Za-z0-9_-]{1,100}$/;
export const eventTypes = [
  'command.updated', 'skill.updated', 'session.compaction.ended', 'session.compaction.failed',
  'session.created', 'session.archived', 'session.deleted', 'session.model.selected', 'session.tool.success', 'session.usage.updated',
  'session.inbox.enqueued', 'session.inbox.delivered', 'session.inbox.cancelled', 'session.execution.started', 'session.idle',
  'session.execution.succeeded', 'session.execution.failed', 'session.execution.interrupted',
  'permission.asked', 'permission.replied', 'form.created', 'form.replied', 'form.cancelled',
];

export async function connect() {
  if (process.env.OPENCODE_ENABLED !== '1') throw new Error('La conexión con OpenCode está desactivada.');
  const endpoint = await Service.discover();
  if (!endpoint) throw new Error('OpenCode no está disponible. Abrí OpenCode Desktop.');
  return OpenCode.make({ baseUrl: endpoint.url, headers: Service.headers(endpoint) });
}

export async function* pages(list, filters) {
  let cursor;
  do {
    const page = await list(cursor ? { cursor } : filters);
    if (!page.data.length) break;
    yield* page.data;
    if (page.cursor.next === cursor) break;
    cursor = page.cursor.next;
  } while (cursor);
}

const dispatchMarker = /^\[(T-\d+) task dispatch\]/;

export async function hasDispatch(client, session, task, simultaneous, directory) {
  const sessionID = session.id;
  const list = ({ cursor, ...firstPage }) => client.message.list({ sessionID, type: 'user', cursor, ...firstPage });
  let found = false;
  for await (const message of pages(list, { order: 'asc', limit: 50 })) {
    const dispatch = message.text?.match(dispatchMarker);
    if (!dispatch) continue;
    const [marker, taskID] = dispatch;
    if (simultaneous.length > 1) {
      // Two concurrent dispatches may use the same next_id before the registry is locked.
      if (session.location.directory !== directory || !simultaneous.some(other => other.id === taskID)) return false;
      if (Math.abs(message.time.created - task.created * 1000) > 31_000) return false;
      const brief = message.text.slice(marker.length);
      if (!task.prompt || brief.trim() !== task.prompt.trim()) return false;
    } else if (taskID !== task.id) return false;
    found = true;
  }
  return found;
}

export const imageTypes = ['image/png','image/jpeg','image/gif','image/webp'];
export function visibleMessages(page) {
  return {
    older: page.cursor.next,
    messages: page.data.flatMap(message => {
      if (message.type === 'user') {
        const images = (message.files ?? []).flatMap((file,index) => imageTypes.includes(file.mime) ? [{index,name:file.name || 'Imagen'}] : []);
        return [{id:message.id,type:'user',text:message.text ?? '',images,direct:Boolean(message.metadata?.employDirect),at:message.time.created}];
      }
      if (message.type !== 'assistant') return [];
      const parts = message.content.filter(p => p.type === 'text' && p.text.trim());
      return parts.map((part,index) => {
        const progress = part.native?.phase === 'commentary' || (!part.native?.phase && message.finish === 'tool-calls');
        return { id:`${message.id}:${index}`, type:'assistant', progress, at:message.time.created, text:progress ? part.text.replace(/^> ?/gm,'') : part.text };
      }).reverse();
    }).reverse(),
  };
}

export async function pending(client, sessionID) {
  const [permissions, forms] = await Promise.all([
    client.permission.list({ sessionID }),
    client.session.form.list({ sessionID }),
  ]);
  return {
    permissions: permissions.map(({ id, action, resources, message, metadata }) => metadata?.source === permissionSource
      ? {id,action,resources:[],composer:true,message:action === 'skill' ? 'Habilidades: confirmá con el mismo borrador o rechazá la solicitud.' : 'Plugin Kit: confirmá desde Plugins. Si cerraste el panel, rechazá la solicitud antes de volver a empezar.'}
      : { id, action, resources, message }),
    forms: forms.map(({ id, title, fields }) => ({ id, title, fields })),
  };
}
