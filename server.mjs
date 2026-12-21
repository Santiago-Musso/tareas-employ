import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { watch } from 'node:fs';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { streamResources } from './resources.mjs';
import { catalog, compactSession, promptSkills, RequestError } from './commands.mjs';
import { pluginKit } from './plugin-kit.mjs';
import { connect, eventTypes, hasDispatch, pages, pending, sessionIdPattern, visibleMessages, imageTypes } from './opencode.mjs';

const port = Number(process.env.PORT ?? 4177);
const host = `127.0.0.1:${port}`;
const origin = `http://${host}`;
const appState = process.env.TAREAS_STATE_DIR ?? join(process.env.XDG_STATE_HOME ?? join(homedir(), '.local', 'state'), 'tareas-employ');
const workspaceRoot = process.env.TASK_WORKSPACES_DIR ?? join(appState, 'workspaces');
const orchestratorDirectory = process.env.ORCHESTRATOR_DIR ?? join(workspaceRoot, 'orchestrator');
const slotState = process.env.TASK_REGISTRY_DIR ?? join(appState, 'registry');
const archiveScript = process.env.CASE_ARCHIVE_SCRIPT;
const linksFile = join(appState, 'links.json');
const pinned = await jsonFile(join(appState,'orchestrator.json'), null);
const slotCommand = process.env.TASK_COMMAND;
const usageProvider = process.env.USAGE_PROVIDER;
const supportSlot = 'slot-0';
const exec = promisify(execFile);
const plugins = pluginKit(process.env.PLUGIN_KIT_BIN, process.env.PLUGIN_KIT_WRITES === '1');
const taskIdPattern = /^T-\d+$/;
const slotPattern = /^slot-\d+$/;
const clients = new Set();
const recentSearches = new Map();
const searching = new Map();
const closing = new Set();
let writes = Promise.resolve();

const assets = new Map(Object.entries({
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/markdown.js': ['../node_modules/markdown-it/dist/browser/markdown-it.umd.min.js', 'text/javascript; charset=utf-8'],
  '/panel.js': ['panel.js', 'text/javascript; charset=utf-8'],
  '/commands.js': ['commands.js', 'text/javascript; charset=utf-8'],
  '/plugin-kit.js': ['plugin-kit.js', 'text/javascript; charset=utf-8'],
  '/style.css': ['style.css', 'text/css; charset=utf-8'],
  '/manifest.webmanifest': ['manifest.webmanifest', 'application/manifest+json'],
  '/icon.svg': ['icon.svg', 'image/svg+xml'],
}));

async function jsonFile(path, fallback) {
  try {
    return JSON.parse(await readFile(path, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return fallback;
    throw error;
  }
}

async function tasks() {
  const registry = await jsonFile(join(slotState, 'tasks.json'), { tasks: [] });
  return registry.tasks.filter(task => taskIdPattern.test(task.id) && slotPattern.test(task.slot));
}

async function findTask(id) {
  const task = (await tasks()).find(candidate => candidate.id === id);
  if (!task) throw new RequestError(404, 'La tarea no existe.');
  return task;
}

const waitFile = id => join(appState,`wait-${id}.json`);
async function waitingReason(task) {
  if (task.status === 'done' || task.standing) return null;
  const entry = await jsonFile(waitFile(task.id),null);
  return entry?.created === task.created ? entry?.reason ?? null : null;
}

async function setWaiting(id,reason) {
  const task = await findTask(id);
  if (task.status === 'done' || task.standing || !['review','later',null].includes(reason)) {
    throw new RequestError(409,'No se puede cambiar la espera de esta tarea.');
  }
  await mkdir(appState,{recursive:true,mode:0o700});
  const tmp = join(appState,`${randomUUID()}.tmp`);
  await writeFile(tmp,JSON.stringify({created:task.created,reason}),{mode:0o600});
  await rename(tmp,waitFile(id));
  broadcast('tasks.changed');
  return {ok:true};
}

function saveLink(taskID, sessionID) {
  const write = writes.then(async () => {
    const links = await jsonFile(linksFile, {});
    if (Object.entries(links).some(([id, session]) => session === sessionID && id !== taskID)) {
      throw new RequestError(409, 'La sesión ya está vinculada a otra tarea.');
    }
    if (links[taskID] === sessionID) return;
    links[taskID] = sessionID;
    await mkdir(appState, { recursive: true, mode: 0o700 });
    const temporary = join(appState, `links-${randomUUID()}.tmp`);
    await writeFile(temporary, JSON.stringify(links), { mode: 0o600 });
    await rename(temporary, linksFile);
  });
  writes = write.catch(() => {});
  return write;
}

async function taskSession(client, task, force = false) {
  const saved = (await jsonFile(linksFile, {}))[task.id];
  if (saved && sessionIdPattern.test(saved)) {
    try {
      return { session: await client.session.get({ sessionID: saved }) };
    } catch (error) {
      if (error.status !== 404) throw error;
    }
  }
  const cached = recentSearches.get(task.id);
  if (!force && cached && Date.now() < cached.expires) return cached.result;

  if (searching.has(task.id)) return searching.get(task.id);
  const search = discoverTaskSession(client, task).finally(() => searching.delete(task.id));
  searching.set(task.id, search);
  return search;
}

function taskDirectory(task) {
  return join(workspaceRoot, task.slot);
}

async function discoverTaskSession(client, task) {
  const directory = taskDirectory(task);
  const simultaneous = (await tasks()).filter(other => other.created === task.created);
  const options = { parentID: 'null', limit: 40 };
  const matches = new Map();
  const examined = new Set();
  for (const filter of [{ directory }, { search: `[${task.slot}]` }]) {
    for await (const session of pages(client.session.list, { ...options, ...filter })) {
      if (examined.has(session.id)) continue;
      examined.add(session.id);
      if (session.time.updated < task.created * 1000) continue;
      if (await hasDispatch(client, session, task, simultaneous, directory)) matches.set(session.id, session);
    }
  }
  if (matches.size === 1) {
    const [session] = matches.values();
    await saveLink(task.id, session.id);
    return { session };
  }
  const result = { candidates: [...matches.values()].map(({ id, title }) => ({ id, title })) };
  recentSearches.set(task.id, { result, expires: Date.now() + 15_000 });
  return result;
}

async function lastCard(task) {
  const content = await readFile(join(slotState, 'feed', `${task.slot}.jsonl`), 'utf8').catch(error => {
    if (error.code === 'ENOENT') return '';
    throw error;
  });
  for (const line of content.trimEnd().split('\n').reverse()) {
    if (!line) continue;
    try {
      const card = JSON.parse(line);
      if (card.task === task.id && card.kind === 'update') return card.text;
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
    }
  }
}

async function uiClient() {
  if (process.env.OPENCODE_ENABLED !== '1') throw new RequestError(503, 'La conexión con OpenCode está desactivada.');
  try {
    return await connect();
  } catch {
    throw new RequestError(503, 'OpenCode no está disponible. Abrí OpenCode Desktop.');
  }
}

async function orchestratorSession(client, sessionID) {
  if (!sessionIdPattern.test(sessionID) || (pinned && sessionID !== pinned.sessionID)) throw new RequestError(409, 'La sesión no corresponde al orquestador configurado.');
  const session = await client.session.get({ sessionID });
  if (session.location.directory !== orchestratorDirectory || session.time.archived || session.parentID) {
    throw new RequestError(409, 'Esa sesión no es un orquestador abierto.');
  }
  return session;
}

// Keep tool payloads on the server. Only return the agent's completed edits and browser destinations.
function workFrom(page) {
  const edits = [];
  const visits = new Set();
  for (const message of page.data) {
    if (message.type !== 'assistant') continue;
    for (const part of message.content) {
      if (part.type !== 'tool' || part.state.status !== 'completed') continue;
      const { input, content } = part.state;
      if (part.name === 'patch' && typeof input.patchText === 'string') {
        for (const section of input.patchText.split(/^\*\*\* (?:Update|Add|Delete) File: /m).slice(1)) {
          const [file, ...lines] = section.trimEnd().split('\n');
          edits.push({file, patch:lines.filter(line => line !== '*** End Patch').join('\n') || 'Archivo eliminado'});
        }
      }
      if (part.name !== 'execute' || !/browser\.(tabs\.open|navigate)\s*\(/.test(input.code)) continue;
      for (const item of content) {
        if (item.type !== 'text') continue;
        try {
          const result = JSON.parse(item.text);
          const tab = result?.tab ?? result;
          if (tab?.id?.startsWith('tab_') && typeof tab.url === 'string') visits.add(tab.url);
        } catch { /* Not a browser tab result. */ }
      }
    }
  }
  return { edits, visits: [...visits] };
}

async function sessionChanges(client, sessionID) {
  const [start, end] = await Promise.all(['asc','desc'].map(order =>
    client.message.list({sessionID, type:'user', order, limit:1}).then(page => page.data[0]?.id)));
  if (!start || !end) return [];
  return client.session.diff({sessionID, from:start, to:end, context:4});
}

async function sessionModels(client, session, isRead, body) {
  const sessionID = session.id;
  const models = await client.model.list({ location: session.location, types: ['chat'] });
  const enabled = models.data.filter(model => model.enabled).map(({ id, providerID, name, variants }) => ({
    id, providerID, name, variants: variants.map(v => v.id).filter(id => id !== 'default'),
  }));
  if (isRead) return enabled;
  if (body.sessionID !== sessionID) throw new RequestError(409, 'La sesión cambió.');
  const match = enabled.find(model => model.id === body.id && model.providerID === body.providerID);
  if (!match) throw new RequestError(400, 'Ese modelo no está habilitado en esta sesión.');
  const variant = body.variant ?? 'default';
  if (variant !== 'default' && !match.variants.includes(variant)) {
    throw new RequestError(400, 'Ese nivel de esfuerzo no está disponible para el modelo.');
  }
  if ((await client.session.active())[sessionID]) throw new RequestError(409, 'Esperá a que termine el turno para cambiar de modelo.');
  await client.session.switchModel({ sessionID, model: { id: match.id, providerID: match.providerID, variant } });
  return { ok: true };
}

async function sessionView(client, session, cursor) {
  const sessionID = session.id;
  const page = await client.message.list({ sessionID, limit: 60, ...(cursor ? { cursor } : { order: 'desc' }) });
  const [requests, context] = cursor ? [{}, undefined] : await Promise.all([
    pending(client, sessionID),
    client.experimental.session.contextUsage({ sessionID }, { signal: AbortSignal.timeout(1200) })
      .then(({window}) => window && ({ measured: window.measured, limit: window.limit })).catch(() => undefined),
  ]);
  return { id: sessionID, model: session.model, cost: session.cost, context, archived: Boolean(session.time.archived), ...visibleMessages(page), ...requests, ...workFrom(page) };
}

async function answerRequest(client, sessionID, action, body) {
  const requests = await pending(client, sessionID);
  if (action === 'permission' && ['once', 'reject'].includes(body.decision)) {
    if (!requests.permissions.some(request => request.id === body.id && (!request.composer || body.decision === 'reject'))) {
      throw new RequestError(409, 'La aprobación ya no está pendiente.');
    }
    await client.permission.reply({ sessionID, requestID: body.id, decision: body.decision });
    return { ok: true };
  }
  if (action === 'form' && body.answer && typeof body.answer === 'object' && !Array.isArray(body.answer)) {
    if (!requests.forms.some(form => form.id === body.id)) throw new RequestError(409, 'La pregunta ya se resolvió.');
    await client.session.form.reply({ sessionID, formID: body.id, answer: body.answer });
    return { ok: true };
  }
  throw new RequestError(400, 'La respuesta no es válida.');
}

function canClose(task) {
  return Boolean(slotCommand) && !task.standing && ['ready', 'stopped'].includes(task.status);
}

async function archive(client, sessionID) {
  await client.session.update({ sessionID, archived: true });
  return { closed: true };
}

async function closeTask(client, task, sessionID) {
  if (closing.has(task.id)) throw new RequestError(409, 'La tarea ya se está cerrando.');
  closing.add(task.id);
  try {
    const [active, waiting] = await Promise.all([client.session.active(), pending(client, sessionID)]);
    if (!canClose(await findTask(task.id)) || active[sessionID] || waiting.forms.length || waiting.permissions.length) {
      throw new RequestError(409, 'La tarea no está lista para cerrar.');
    }
    let warning;
    try {
      await exec(slotCommand, ['done', task.id], { timeout: 45_000 });
    } catch {
      warning = 'La tarea se cerró, pero el adaptador no confirmó que el slot se haya reiniciado.';
    }
    if ((await findTask(task.id)).status !== 'done') throw new RequestError(502, 'El adaptador no cerró la tarea.');
    try {
      await archive(client, sessionID);
    } catch {
      return { closed: true, warning: `${warning ? `${warning} ` : ''}Podés reintentar el archivado desde el historial.` };
    }
    return { closed: true, warning };
  } finally {
    closing.delete(task.id);
  }
}

function imageFiles(files = []) {
  if (!Array.isArray(files) || files.length > 8) throw new RequestError(400,'Adjuntá hasta 8 imágenes.');
  let size = 0;
  return files.map(file => {
    const match = typeof file?.uri === 'string' && /^data:(image\/(?:png|jpeg|webp|gif));base64,([a-zA-Z0-9+/]+={0,2})$/.exec(file.uri);
    if (!match) throw new RequestError(400,'Formato de imagen no válido.');
    const bytes = Buffer.from(match[2],'base64');
    size += bytes.length;
    if (size > 20 * 1024 ** 2) throw new RequestError(413,'Las imágenes superan 20 MiB en total.');
    const signatures = {'image/png':'89504e470d0a1a0a','image/jpeg':'ffd8ff','image/gif':'47494638','image/webp':'52494646'};
    if (!bytes.subarray(0,8).toString('hex').startsWith(signatures[match[1]]) || (match[1]==='image/webp' && bytes.toString('ascii',8,12)!=='WEBP')) {
      throw new RequestError(400,'El contenido no coincide con el formato de imagen.');
    }
    return {uri:file.uri, name:String(file.name || 'imagen').replace(/[\\/\x00-\x1f]/g,'_').slice(0,180)};
  });
}

function promptInput(body) {
  const files = imageFiles(body.files);
  if (typeof body.text !== 'string' || (!body.text.trim() && !files.length) || body.text.length > 12_000 || !/^msg_[a-f0-9-]{36}$/.test(body.id)) {
    throw new RequestError(400, 'Escribí un mensaje válido.');
  }
  const delivery = body.delivery ?? 'queue';
  if (!['queue','steer'].includes(delivery)) throw new RequestError(400,'Modo de entrega no válido.');
  return {id:body.id,files,text:body.text.trim() || 'Revisá las imágenes adjuntas.',delivery};
}

async function input(request) {
  if (request.headers.origin !== origin || !/^application\/json(?:;|$)/i.test(request.headers['content-type'] ?? '') ||
      (request.headers['sec-fetch-site'] && request.headers['sec-fetch-site'] !== 'same-origin')) {
    throw new RequestError(403, 'Usá la interfaz local para hacer cambios.');
  }
  request.setEncoding('utf8');
  const limit = request.url.endsWith('/prompt') ? 28 * 1024 ** 2 : 65_536;
  let text = '';
  for await (const chunk of request) {
    text += chunk;
    if (text.length > limit) throw new RequestError(413, 'La solicitud es demasiado larga.');
  }
  try {
    const value = JSON.parse(text);
    if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  } catch {}
  throw new RequestError(400, 'La solicitud no es válida.');
}

async function caseNotes(body) {
  if (!archiveScript) {
    if (!body) return [];
    throw new RequestError(503, 'Configurá el adaptador de resoluciones.');
  }
  const args = ['search'];
  if (body) {
    const task = await findTask(body.id);
    const note = [body.symptom, body.cause, body.solution];
    if (note.some(text => typeof text !== 'string' || !text.trim() || text.length > 1200)) throw new RequestError(400, 'Completá los tres campos.');
    args.splice(0,1,'save','--',task.id,...note);
  }
  try {
    const {stdout} = await exec('python3', [archiveScript, ...args], {timeout:5000, maxBuffer:8*1024*1024});
    return JSON.parse(stdout);
  } catch (error) {
    if (error.stderr?.includes('FileExistsError')) throw new RequestError(409,'Esta tarea ya tiene una resolución guardada.');
    if (error.stderr?.includes('ValueError')) throw new RequestError(400,'Usá un resumen técnico sin URLs, correos ni identificadores de producción.');
    throw new RequestError(503,'No se pudo acceder al archivo de soporte.');
  }
}

async function supportModel() {
  const task = (await tasks()).find(t => t.slot === supportSlot && t.status !== 'done');
  const client = await uiClient();
  const location = {directory:join(workspaceRoot,supportSlot)};
  if (task) {
    const {session} = await taskSession(client,task);
    if (!session?.model) return {source:'pending'};
    const {id,providerID,variant} = session.model;
    const catalog = await client.model.list({location:session.location});
    const model = catalog.data.find(m => m.id === id && m.providerID === providerID);
    return {source:'session',name:model?.name ?? id,provider:providerID,effort:variant ?? 'default'};
  }
  const {data} = await client.model.default({location});
  // Before the first message, only the idle terminal knows the selected effort.
  if (process.env.HERDR_METRICS_ENABLED === '1' && process.env.HERDR_ENV === '1') {
    try {
      const inspect = (...args) => exec('herdr',['agent',...args],{timeout:1500,maxBuffer:16384});
      const {stdout} = await inspect('get',supportSlot);
      const agent = JSON.parse(stdout).result.agent;
      if (agent.agent === 'opencode' && agent.agent_status === 'idle') {
        const screen = await inspect('read',supportSlot,'--source','visible','--lines','15');
        const line = screen.stdout.split('\n').find(s => /Build · |Plan · /.test(s));
        const [,label,effort] = line?.match(/(?:Build|Plan) · (.+?) · ([\w-]+)\s*$/) ?? [];
        if (label && effort) {
          const catalog = await client.model.list({location});
          const model = catalog.data.find(m => label.startsWith(`${m.name} `) && (effort === 'default' || m.variants.some(v=>v.id===effort)));
          if (model) return {source:'slot',name:model.name,provider:model.providerID,effort};
        }
      }
    } catch { /* Outside Herdr, distinguish defaults from the live session. */ }
  }
  return {source:'default', name:data.name,provider:data.providerID};
}

async function gatewayUsage(period) {
  if (!usageProvider) throw new RequestError(503, 'Configurá el proveedor para ver el consumo.');
  const client = await uiClient();
  const now = new Date();
  const from = period === 'today' ? now.setHours(0,0,0,0)
    : period === 'month' ? new Date(now.getFullYear(),now.getMonth(),1).getTime() : undefined;
  const stats = await client.experimental.session.stats({from,tools:'none',timezone:Intl.DateTimeFormat().resolvedOptions().timeZone});
  const amounts = new Map();
  // The session cost can include other providers if the user switched models.
  for (const {model,cost} of stats.models) {
    if (model.providerID !== usageProvider) continue;
    amounts.set(model.id,(amounts.get(model.id) ?? 0) + cost);
  }
  const models = [...amounts].sort((a,b)=>b[1]-a[1]);
  return {from:stats.range.from,to:stats.range.to,models,total:models.reduce((sum,[,cost])=>sum+cost,0)};
}

async function board() {
  const open = (await tasks()).filter(t => t.status !== 'done');
  const client = await connect().catch(() => null);
  const active = client && await client.session.active().catch(() => null);
  const rows = await Promise.all(open.map(async task => {
    const card = await lastCard(task);
    const session = client && !task.standing ? (await taskSession(client, task).catch(() => ({}))).session : null;
    const requests = session && await pending(client,session.id).catch(() => null);
    const live = Boolean(active?.[session?.id]);
    const waiting = requests?.forms.length || requests?.permissions.length;
    const reason = await waitingReason(task);
    const status = waiting || task.status === 'blocked' ? 'blocked' : live ? 'running' : reason ? 'waiting' : task.status;
    const action = card?.split('\n').find(line => /(?:You|Vos|Necesitás):/i.test(line))?.replace(/^.*?(?:You|Vos|Necesitás):\**\s*/i,'');
    let next;
    if (requests?.permissions.length) next = 'Revisá el permiso pendiente.';
    else if (requests?.forms.length) next = requests.forms[0].title;
    else if (status === 'blocked') next = 'Respondé la consulta en el slot.';
    else if (status === 'waiting') next = reason === 'review' ? 'Esperando revisión ajena.' : 'Pospuesta hasta que decidas retomarla.';
    else if (status === 'stopped') next = 'Revisá si hay que retomar o cerrar.';
    else if (task.standing) next = 'Monitoreo periódico activo.';
    else if (status === 'ready') next = action || 'Revisá la respuesta y decidí si cerrar.';
    else next = 'Esperando el resultado del agente.';
    return {id:task.id,slot:task.slot,title:task.title,status,cost:session?.cost,next:next.slice(0,280),updated:Math.max(task.updated*1000,session?.time.updated || 0)};
  }));
  return {rows,online:Boolean(active)};
}

async function api(request, url) {
  const { pathname, searchParams } = url;
  const isRead = request.method === 'GET';
  const cursor = searchParams.get('cursor');
  if (isRead && pathname === '/api/tasks') {
    const links = await jsonFile(linksFile, {});
    return Promise.all((await tasks()).map(async task => {
      const { id, slot, status, title, updated, prompt, standing } = task;
      return {id,slot,status,title,updated,standing,reason:await waitingReason(task),sessionID:links[id],
        references:[...new Set(prompt?.match(/\b[A-Z]{2,}-\d+\b|!\d+/g) ?? [])]};
    }));
  }

  const body = isRead ? {} : await input(request);
  if (!isRead && pathname.endsWith('/prompt') && typeof body.text === 'string' && body.text.trimStart().startsWith('/')) {
    throw new RequestError(400,'Usá el menú de comandos. No se envió el mensaje.');
  }
  if (!isRead && pathname === '/api/plugins/inventory') {
    if (Object.keys(body).length) throw new RequestError(400,'La consulta no recibe argumentos.');
    return plugins.inventory();
  }
  const waitRoute = /^\/api\/tasks\/(T-\d+)\/waiting$/.exec(pathname);
  if (!isRead && waitRoute) return setWaiting(waitRoute[1],body.reason);
  if (isRead && pathname === '/api/board') return board();
  if (isRead && pathname === '/api/gateway') return gatewayUsage(searchParams.get('period'));
  if (isRead && pathname === '/api/support-model') return supportModel();
  if (pathname === '/api/cases') return caseNotes(isRead ? null : body);
  const taskView = isRead && !cursor && /^\/api\/tasks\/(T-\d+)$/.exec(pathname);
  if (taskView) {
    const task = await findTask(taskView[1]);
    const card = await lastCard(task);
    try {
      const client = await uiClient();
      const {session,candidates} = await taskSession(client,task,searchParams.has('retry'));
      if (!session) return {candidates,card,brief:task.prompt,runtime:candidates?.length ? undefined : task.runtime};
      return {...await sessionView(client,session),card,brief:task.prompt,canClose:canClose(task) && !session.time.archived};
    } catch {
      return {offline:true,card,brief:task.prompt};
    }
  }
  const client = await uiClient();
  const tools = /^\/api\/(chat|tasks)\/(ses_[\w-]+|T-\d+)\/(catalog|compact|plugins\/(?:prepare|confirm|approve))$/.exec(pathname);
  if (tools && !isRead) {
    const [,kind,id,action] = tools;
    const resolveSession = async () => {
      if (kind === 'chat') return orchestratorSession(client,id);
      const task = await findTask(id);
      const links = await jsonFile(linksFile,{});
      if (!sessionIdPattern.test(body.sessionID) || links[id] !== body.sessionID || task.standing || task.status === 'done' ||
          closing.has(id) || body.sessionID === pinned?.sessionID) throw new RequestError(409,'La tarea no tiene una sesión abierta verificada.');
      return client.session.get({sessionID:body.sessionID});
    };
    if (action === 'catalog') return catalog(client,await resolveSession(),body);
    if (action === 'compact') return compactSession(client,await resolveSession(),body);
    return plugins.change(client,resolveSession,action.split('/')[1],body);
  }
  const image = /^\/api\/(tasks|chat)\/(T-\d+|ses_[\w-]+)\/images\/(msg_[\w-]+)\/(\d+)$/.exec(pathname);
  if (isRead && image) {
    const [,kind,id,messageID,index] = image;
    const session = kind === 'chat' ? await orchestratorSession(client,id) : (await taskSession(client,await findTask(id))).session;
    if (!session) throw new RequestError(404,'Sesión no disponible.');
    const message = await client.session.message.get({sessionID:session.id,messageID});
    const file = message.type === 'user' && message.files?.[index];
    if (!file || !imageTypes.includes(file.mime)) throw new RequestError(404,'Imagen no disponible.');
    return {imageBytes:Buffer.from(file.data,'base64'),mime:file.mime};
  }
  if (isRead && pathname === '/api/activity') {
    const active = await client.session.active();
    const open = (await tasks()).filter(t => t.status !== 'done' && !t.standing);
    const sessions = open.map(async task => [task.id,(await taskSession(client,task)).session]);
    if (pinned) sessions.push(orchestratorSession(client,pinned.sessionID).then(session=>['orquestador',session]));
    const states = await Promise.allSettled(sessions.map(async entry => {
      const [key,session] = await entry;
      if (!session || session.time.archived) return null;
      const sessionID = session.id;
      const [requests,inbox] = await Promise.all([pending(client,sessionID),client.session.inbox.list({sessionID})]);
      const queued = inbox.filter(m => m.type === 'user').length;
      const state = requests.permissions.length || requests.forms.length ? 'blocked'
        : active[sessionID] ? 'running' : queued ? 'queued' : session.outcome ?? 'idle';
      return [key,{state,queued,since:session.time.busy}];
    }));
    return Object.fromEntries(states.flatMap(s=>s.status==='fulfilled' && s.value ? [s.value] : []));
  }
  if (isRead && pathname === '/api/attention') {
    const open = (await tasks()).filter(task => task.status !== 'done' && !task.standing);
    const check = await Promise.allSettled(open.map(async task => {
      const { session } = await taskSession(client, task);
      if (!session || session.time.archived) return null;
      const requests = await pending(client, session.id);
      return requests.permissions.length || requests.forms.length ? task.id : null;
    }));
    return check.flatMap(result => result.status === 'fulfilled' && result.value ? [result.value] : []);
  }
  if (isRead && pathname === '/api/orchestrators') {
    if (pinned) {
      const session = await orchestratorSession(client, pinned.sessionID);
      return [{id:session.id}];
    }
    const result = [];
    for await (const session of pages(client.session.list, { directory: orchestratorDirectory, parentID: 'null', archived: false })) {
      result.push({ id: session.id, title: session.title || 'Sin título', updated: session.time.updated });
    }
    return result;
  }

  const chat = /^\/api\/chat\/(ses_[\w-]+)(?:\/(prompt|permission|form|models|changes))?$/.exec(pathname);
  if (chat) {
    const [, sessionID, action] = chat;
    const session = await orchestratorSession(client, sessionID);
    if (action === 'models') return sessionModels(client, session, isRead, body);
    if (isRead && action === 'changes') return sessionChanges(client, sessionID);
    if (isRead && !action) return sessionView(client, session, cursor);
    if (!isRead && action === 'prompt') {
      let {files,text,delivery} = promptInput(body);
      if (files.length && (body.taskID || body.support)) text += '\n\nIncluí en el brief los detalles relevantes de las imágenes adjuntas.';
      if (body.support === true) {
        if (body.taskID || (await tasks()).some(t => t.slot === supportSlot && t.status !== 'done')) {
          throw new RequestError(409,`Hay un caso abierto en ${supportSlot}. Continuá o cerrá ese caso primero.`);
        }
        text = `[Soporte] Abrí una investigación en ${supportSlot} con el adaptador configurado. Verificá que el slot esté libre.\n\n${text}`;
      }
      if (body.taskID) {
        const task = await findTask(body.taskID);
        if (task.status === 'done') throw new RequestError(409, 'La tarea ya se cerró.');
        const { session: linked } = await taskSession(client, task);
        if (!linked || linked.time.archived || (body.linkedID && body.linkedID !== linked.id)) throw new RequestError(409, 'La tarea no tiene una sesión abierta verificada.');
        text = `Seguimiento para ${task.id} (${task.slot}, sesión ${linked.id}). Usá el adaptador para enviar el seguimiento a esa sesión. Si el vínculo cambió, avisame antes de enviar.\n\n${text}`;
      }
      const skills = await promptSkills(client,session,body);
      if (skills.approval) return skills;
      await client.session.prompt({ sessionID, id: body.id, text, files, delivery, ...skills });
      return { ok: true };
    }
    if (!isRead) return answerRequest(client, sessionID, action, body);
  }

  const taskRoute = /^\/api\/tasks\/(T-\d+)(?:\/(link|close|archive|permission|form|models|changes|prompt))?$/.exec(pathname);
  if (!taskRoute) throw new RequestError(404, 'Acción desconocida.');
  const [, id, action] = taskRoute;
  const task = await findTask(id);
  if (!isRead && action === 'link') {
    if (!sessionIdPattern.test(body.sessionID)) throw new RequestError(400, 'Ingresá un ID de sesión válido.');
    const candidate = await client.session.get({ sessionID: body.sessionID });
    const simultaneous = (await tasks()).filter(other => other.created === task.created);
    if (candidate.parentID || !(await hasDispatch(client, candidate, task, simultaneous, taskDirectory(task)))) {
      throw new RequestError(409, `La sesión no tiene un despacho exclusivo para ${id}.`);
    }
    await saveLink(id, candidate.id);
    return { ok: true };
  }
  const { session } = await taskSession(client, task);
  if (!session) throw new RequestError(409, 'La tarea no tiene una sesión vinculada.');
  if (isRead && !action) return sessionView(client,session,cursor);
  const sessionID = session.id;
  if (isRead && action === 'changes') return sessionChanges(client, sessionID);
  if (!isRead && body.sessionID !== sessionID) throw new RequestError(409, 'El vínculo cambió. Volvé a abrir la tarea.');
  if (!isRead && action === 'archive' && task.status === 'done') return archive(client, sessionID);
  if (task.status === 'done' || session.time.archived) throw new RequestError(409, 'La tarea ya está cerrada o archivada.');
  if (!isRead && action === 'prompt') {
    if (task.standing || closing.has(id) || session.parentID || sessionID === pinned?.sessionID) {
      throw new RequestError(409,'Esta tarea no admite mensajes directos.');
    }
    const prompt = promptInput(body);
    const skills = await promptSkills(client,session,body);
    if (skills.approval) return skills;
    await client.session.prompt({sessionID,...prompt,...skills,metadata:{employDirect:id}});
    return {ok:true};
  }
  if (!isRead && action === 'close') return closeTask(client, task, sessionID);
  if (action === 'models') return sessionModels(client, session, isRead, body);
  if (!isRead) return answerRequest(client, sessionID, action, body);
  throw new RequestError(404, 'Acción desconocida.');
}

async function relayEvents() {
  while (clients.size > 0) {
    const controller = new AbortController();
    stopEvents = () => controller.abort();
    try {
      const client = await connect();
      broadcast('server.connected');
      for await (const event of client.event.subscribe({ types: eventTypes, signal: controller.signal })) {
        broadcast(event.type, event.data?.sessionID);
      }
    } catch {
      // The browser refreshes snapshots while the OpenCode service reconnects.
    } finally {
      stopEvents = undefined;
    }
    if (clients.size) await new Promise(resolve => setTimeout(resolve, 3000));
  }
}

function broadcast(type, sessionID) {
  const message = `data: ${JSON.stringify({ type, sessionID })}\n\n`;
  for (const response of clients) if (!response.write(message)) response.end();
}

try {
  const watcher = watch(slotState, { persistent: false }, (_event, file) => {
    // The registry adapter can replace the file atomically, so watch its parent directory.
    if (!file || file === 'tasks.json') broadcast('tasks.changed');
  });
  watcher.on('error', () => watcher.close());
} catch (error) {
  if (error.code !== 'ENOENT') throw error;
}

let stopEvents;
let eventsRunning = false;
function stream(response) {
  response.writeHead(200, { 'Content-Type': 'text/event-stream', 'Connection': 'keep-alive' });
  response.write(': connected\n\n');
  clients.add(response);
  response.on('close', () => {
    clients.delete(response);
    if (!clients.size) stopEvents?.();
  });
  if (!eventsRunning) {
    eventsRunning = true;
    void relayEvents().finally(() => { eventsRunning = false; });
  }
}

const server = createServer(async (request, response) => {
  response.setHeader('Cache-Control', 'no-store');
  response.setHeader('Content-Security-Policy', "default-src 'self'; img-src 'self' blob:; frame-src https: http://localhost:* http://127.0.0.1:*; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
  response.setHeader('X-Content-Type-Options', 'nosniff');
  response.setHeader('Referrer-Policy', 'no-referrer');
  try {
    if (request.headers.host !== host) throw new RequestError(403, 'Abrí la dirección local indicada por el servidor.');
    const url = new URL(request.url, origin);
    if (url.origin !== origin || !['GET', 'POST'].includes(request.method)) throw new RequestError(405, 'Solicitud no admitida.');
    if (url.pathname.startsWith('/api/') && request.headers['sec-fetch-site'] === 'cross-site') {
      throw new RequestError(403, 'Usá la interfaz local para acceder a las tareas.');
    }
    if (request.method === 'GET' && url.pathname === '/api/events') return stream(response);
    if (request.method === 'GET' && url.pathname === '/api/resources') return streamResources(response);
    const asset = request.method === 'GET' && assets.get(url.pathname);
    if (asset) {
      const content = await readFile(new URL(`./public/${asset[0]}`, import.meta.url));
      response.writeHead(200, { 'Content-Type': asset[1] });
      response.end(content);
      return;
    }
    const result = await api(request, url);
    if (Buffer.isBuffer(result.imageBytes)) {
      response.writeHead(200, {'Content-Type':result.mime,'Cross-Origin-Resource-Policy':'same-origin'});
      response.end(result.imageBytes);
      return;
    }
    response.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    response.end(JSON.stringify(result));
  } catch (error) {
    const status = error instanceof RequestError ? error.status
      : Number.isInteger(error.status) && error.status >= 400 && error.status <= 599 ? error.status : 500;
    const message = error instanceof RequestError ? error.message : 'No se pudo completar la acción. Revisá la conexión con OpenCode o volvé a intentar.';
    if (status >= 500) console.error(`${request.method} ${request.url.split('?')[0]} → ${status} (${error.name})`);
    response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
    response.end(JSON.stringify({ error: message }));
  }
});
server.listen(port, '127.0.0.1', () => console.log(`Tareas Employ · ${origin}`));
