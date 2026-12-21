import { syncPanel, fitPanels, preview } from './panel.js';
import { commandPicker } from './commands.js';
import { pluginPanel } from './plugin-kit.js';
const $ = id => document.getElementById(id);
const statuses = { running: 'En curso', ready: 'Lista', blocked: 'Necesita respuesta', stopped: 'Detenida', done: 'Cerrada' };
const supportSlotID = 'slot-0';
const dateFormat = new Intl.DateTimeFormat('es-AR', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
let tasks = [];
let tasksNeedingAttention = [];
let boardStates = new Map();
let orchestratorID;
let view = currentView();
let detail;
let detailKey;
let refreshTimer;
let requestNumber = 0;
let actionable = false;
let historyQuery = '';
const olderMessages = new Map();
const drafts = new Map();
const sending = new Set();
const narrow = matchMedia('(max-width: 929px)');
const dark = matchMedia('(prefers-color-scheme: dark)');
const theme = $('theme');
$('settings-button').onclick = () => $('settings').showModal();
$('settings').addEventListener('click', event => {
  if (event.target !== $('settings')) return;
  const rect = event.target.getBoundingClientRect();
  if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) event.target.close();
});
theme.value = localStorage.getItem('theme') || 'system';
function applyTheme() {
  document.documentElement.dataset.theme = theme.value === 'system' ? (dark.matches ? 'dark' : 'light') : theme.value;
  document.querySelector('meta[name=theme-color]').content = getComputedStyle(document.documentElement).backgroundColor;
}
theme.addEventListener('change', () => {
  localStorage.setItem('theme', theme.value);
  applyTheme();
});
dark.addEventListener('change', applyTheme);
applyTheme();

function collapse(hidden) {
  document.body.classList.toggle('collapsed', hidden);
  $('toggle').setAttribute('aria-expanded', String(!hidden));
  fitPanels();
}
collapse(narrow.matches);
narrow.addEventListener('change', () => collapse(narrow.matches));
$('toggle').onclick = () => collapse(!document.body.classList.contains('collapsed'));
document.querySelector('main').addEventListener('click', event => {
  if (narrow.matches && !event.target.closest('#toggle') && !document.body.classList.contains('collapsed')) {
    event.stopPropagation();
    event.preventDefault();
    collapse(true);
  }
}, true);
document.addEventListener('keydown', event => {
  if (event.key === 'Escape' && narrow.matches && !document.querySelector('dialog[open]')) collapse(true);
});

function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function button(text, onClick, className) {
  const node = element('button', text, className);
  node.type = 'button';
  node.addEventListener('click', onClick);
  return node;
}

function linkedText(node, text) {
  for (const part of text.split(/(https?:\/\/[^\s<>)\]]+)/g)) {
    if (!/^https?:\/\//.test(part)) {
      node.append(document.createTextNode(part));
      continue;
    }
    const link = element('a', part);
    link.href = part;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    node.append(link);
  }
  return node;
}

const md = window.markdownit({html:false,linkify:true}).disable('image');
md.validateLink = href => /^https?:\/\//i.test(href);
// Markdown tables default to inline alignment styles, blocked by the local CSP.
md.renderer.rules.th_open = md.renderer.rules.td_open = (tokens, index) => {
  const token = tokens[index];
  const align = token.attrGet('style')?.match(/^text-align:(left|right|center)$/)?.[1] ?? 'left';
  return `<${token.tag} class="align-${align}">`;
};
function reply(text) {
  const body = element('div',undefined,'markdown');
  body.innerHTML = md.render(text);
  for (const a of body.querySelectorAll('a')) {
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
  }
  for (const table of body.querySelectorAll('table')) {
    const frame = element('div',undefined,'table-frame');
    table.replaceWith(frame);
    frame.append(table);
  }
  for (const code of body.querySelectorAll('pre > code')) {
    if (!/^language-(sql|postgresql|pgsql)$/i.test(code.className)) continue;
    const copy = button('Copiar SQL',async () => {
      try { await navigator.clipboard.writeText(code.textContent); copy.textContent = 'SQL copiado'; }
      catch { copy.textContent = 'Seleccioná el SQL para copiarlo'; }
    },'secondary');
    code.parentElement.before(copy);
  }
  return body;
}

async function api(path, payload) {
  const options = payload ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) } : {};
  const response = await fetch(`/api/${path}`, options);
  const result = await response.json();
  if (!response.ok) throw new Error(result.error);
  return result;
}

function feedback(id, text = '') {
  $(id).textContent = text;
  $(id).hidden = !text;
}

async function act(control, operation) {
  control.disabled = true;
  feedback('error');
  feedback('notice');
  try {
    await operation();
    await refresh();
  } catch (error) {
    feedback('error', error.message);
  } finally {
    control.disabled = false;
  }
}

function currentView() {
  const hash = location.hash.slice(1);
  return ['historial','tablero','usage','soporte'].includes(hash) || /^T-\d+$/.test(hash) ? hash : 'orquestador';
}

function go(next) {
  if (narrow.matches) collapse(true);
  if (next !== view) {
    location.hash = next;
    navigate();
  }
}

let activity = {};
const receipts = new Map();
const liveLabels = {running:'Trabajando',blocked:'Necesita respuesta',queued:'En cola',failed:'Falló el turno',interrupted:'Turno interrumpido'};
function sidebar() {
  const orchestrator = activity.orquestador?.state;
  $('open-chat').dataset.state = orchestrator || '';
  $('open-chat').title = liveLabels[orchestrator] ?? 'Orquestador';
  const open = tasks.filter(task => task.status !== 'done');
  $('task-count').textContent = open.length;
  for (const [id, target] of [['open-chat', 'orquestador'], ['open-history', 'historial'], ['open-board','tablero'], ['open-usage','usage'], ['open-support','soporte']]) {
    $(id).setAttribute('aria-current', String(view === target));
  }
  $('tasks').replaceChildren(...open.map(task => {
    const row = button('', () => go(task.id), 'task-row');
    row.setAttribute('aria-current', String(view === task.id));
    const meta = element('span', `${task.id} · ${task.slot}`, 'task-meta');
    const needsYou = tasksNeedingAttention.includes(task.id) ||
      (view === task.id && (detail?.permissions?.length || detail?.forms?.length));
    const live = activity[task.id]?.state;
    const state = needsYou ? 'blocked' : liveLabels[live] ? live : (view === 'tablero' && boardStates.get(task.id)) || (task.status==='blocked' ? 'blocked' : task.reason ? 'waiting' : task.status);
    const status = element('span', state==='waiting' ? 'En espera' : liveLabels[state] ?? statuses[state], `state ${state}`);
    row.append(meta, element('strong', task.title), status);
    return row;
  }));
  if (!open.length) $('tasks').append(element('p', 'No hay tareas abiertas.', 'quiet'));
}

const number = new Intl.NumberFormat('es-AR',{maximumFractionDigits:1});
function memoryLabel(bytes) {
  return bytes < 2**30 ? `${Math.round(bytes / 2**20)} MiB` : `${number.format(bytes / 2**30)} GiB`;
}
function metric(name, value, description) {
  const box = element('div',undefined,'metric');
  box.title = description;
  const valid = Number.isFinite(value?.used) && value.total > 0;
  const ratio = valid ? value.used / value.total : 0;
  const amount = valid ? value.label ?? `${value.used} / ${value.total}` : 'Sin datos';
  box.append(element('span',name),element('strong',amount));
  if (valid) {
    const bar = element('progress');
    bar.setAttribute('aria-label',name);
    bar.setAttribute('aria-valuetext',amount);
    bar.value = ratio;
    bar.className = ratio >= .9 ? 'busy' : ratio >= .75 ? 'warm' : '';
    box.append(bar);
  }
  return box;
}
function resourceGroup(title, stats, docker) {
  const group = element('section',undefined,'resource-group');
  const heading = element('h3',title);
  if (docker && stats) heading.append(element('small',`${stats.count} ${stats.count===1?'contenedor':'contenedores'}`));
  const memory = stats?.memory;
  group.append(heading,
    metric('CPU',{used:stats?.cpu,total:100,label:`${number.format(stats?.cpu)} %`},docker?'Uso de los contenedores sobre las CPU asignadas a Docker':'Uso total del Mac durante medio segundo'),
    metric('RAM',memory && {...memory,label:`${memoryLabel(memory.used)} / ${memoryLabel(memory.total)}`},docker?'Memoria de los contenedores sobre la memoria asignada a Docker':'Estimación: memoria activa, cableada y comprimida del Mac'),
    metric('Postgres',stats?.db,'Conexiones de clientes / máximo. Excluye esta consulta.'));
  return group;
}
let slotSamples;
function drawCardMetrics() {
  for (const footer of document.querySelectorAll('.card-metrics')) {
    const sample = slotSamples?.[footer.dataset.slot];
    footer.replaceChildren();
    if (sample) {
      const db = sample.mac == null ? '—' : sample.mac + sample.docker;
      for (const label of [`CPU ${number.format(sample.cpu)}%`, memoryLabel(sample.bytes), `DB ${db}`]) {
        footer.append(element('span',label));
      }
      footer.title = 'CPU del Mac y RAM residente del agente y sus procesos. No incluye el servicio compartido ni servidores independientes.';
      if (sample.mac != null) footer.title += ` Conexiones TCP directas: Mac ${sample.mac} · Docker ${sample.docker}.`;
    } else {
      footer.append(element('span',slotSamples === undefined ? 'Midiendo…' : 'Slot sin datos'));
    }
    if (footer.dataset.cost) {
      const cost = element('span',footer.dataset.cost);
      cost.title = 'Costo acumulado de la sesión de OpenCode en USD';
      footer.append(cost);
    }
  }
}
function gatewayPanel() {
  const section = element('section', undefined,'gateway');
  const period = element('select');
  period.id = 'gateway-period';
  period.setAttribute('aria-label','Período de consumo');
  period.append(new Option('Todo el historial','all'),new Option('Este mes','month'),new Option('Hoy','today'));
  period.value = localStorage.getItem('gateway-period') || 'all';
  period.onchange = () => {
    localStorage.setItem('gateway-period',period.value);
    $('gateway-total').textContent = '…';
    $('gateway-models').replaceChildren();
    void refreshGateway();
  };
  const total = element('strong','…');
  total.id = 'gateway-total';
  const details = element('details');
  const models = element('div');
  models.id = 'gateway-models';
  details.open = true;
  details.append(element('summary','Desglose por modelo'),models);
  section.append(element('h3','Proveedor de OpenCode'),element('small','Consumo local · USD'),period,total,details);
  return section;
}
async function refreshGateway() {
  const picker = $('gateway-period');
  if (!picker || document.hidden) return;
  const period = picker.value;
  try {
    const usage = await api(`gateway?period=${period}`);
    if (!picker.isConnected || picker.value !== period) return;
    $('gateway-total').textContent = usd.format(usage.total);
    const info = element('small',`Desde ${dateFormat.format(usage.from)} hasta ${dateFormat.format(usage.to)} · Todas las sesiones locales`);
    $('gateway-models').replaceChildren(info,...usage.models.map(([id,cost])=>{
      const row = element('div');
      row.append(element('span',id),element('strong',usd.format(cost)));
      return row;
    }));
    if (!usage.models.length) $('gateway-models').append(element('p','Sin consumo registrado en este período.'));
  } catch {
    if (!picker.isConnected || picker.value !== period) return;
    $('gateway-total').textContent = 'Sin datos';
    $('gateway-models').replaceChildren();
  }
}
function availabilityCard() {
  const card = element('section',undefined,'resource-group availability');
  card.append(element('h3','Slots libres'));
  const slots = Object.keys(slotSamples ?? {}).sort((a,b)=>a.localeCompare(b,'es',{numeric:true}));
  if (!slots.length || !boardStatesLoaded) {
    card.append(element('small',slotSamples === undefined || !boardStatesLoaded ? 'Consultando…' : 'Sin datos de Herdr'));
    return card;
  }
  const occupied = new Set(tasks.filter(t=>t.status!=='done').map(t=>t.slot));
  const free = slots.filter(slot=>slotSamples[slot].available && !occupied.has(slot));
  card.append(element('strong',`${free.length} de ${slots.length}`));
  const list = element('div');
  for (const slot of free) list.append(element('span',slot === supportSlotID ? `${slot} · soporte` : slot));
  if (!free.length) list.append(element('small','Todos ocupados'));
  card.append(list);
  return card;
}
let boardStatesLoaded = false;
let resourceStream;
function refreshResources() {
  const area = $('resources');
  resourceStream?.close();
  if (!area || document.hidden) return;
  resourceStream = new EventSource('/api/resources');
  resourceStream.onmessage = event => {
    const data = JSON.parse(event.data);
    slotSamples = data.slots;
    drawCardMetrics();
    const time = new Date(data.at).toLocaleTimeString('es-AR',{hour12:false});
    const docker = resourceGroup('Docker',data.docker,true);
    if (data.docker?.hasDB === false) docker.lastElementChild.querySelector('strong').textContent = 'Sin servicio';
    area.replaceChildren(resourceGroup('Mac',{...data.mac,db:data.db},false),docker,availabilityCard(),
      element('small',`En vivo · ${time} · Mac 1 s · Docker 2 s · Conexiones y tareas 5 s`));
  };
  resourceStream.onerror = () => {
    slotSamples = null;
    drawCardMetrics();
    area.textContent = 'Reconectando los recursos locales…';
  };
}
async function refreshSupportModel() {
  const target = $('support-model');
  if (!target || document.hidden) return;
  try {
    const info = await api('support-model');
    const source = {slot:'Slot en espera',session:'Sesión activa',default:'Modelo predeterminado'};
    if (!info.name) { target.textContent = 'Esperando la sesión de soporte…'; return; }
    const effort = info.effort ? info.effort[0].toUpperCase()+info.effort.slice(1) : 'Sin confirmar';
    target.replaceChildren(element('small',source[info.source]),element('strong',info.name),element('span',`Effort: ${effort}`));
    target.title = info.provider;
  } catch { target.textContent = 'Modelo de soporte no disponible.'; }
}
function waitPicker(task) {
  const picker = element('select',undefined,'wait-picker');
  picker.setAttribute('aria-label',`Espera de ${task.id}`);
  picker.title = 'Organizar en el tablero sin liberar el slot';
  picker.append(new Option(task.reason ? 'Retomar en el tablero' : 'Poner en espera…',''),new Option('Pospuesta','later'),new Option('Revisión ajena','review'));
  picker.value = task.reason ?? '';
  picker.onchange = () => act(picker,async () => {
    try { await api(`tasks/${task.id}/waiting`,{reason:picker.value || null}); }
    catch (error) { picker.value = task.reason ?? ''; throw error; }
  });
  return picker;
}
function drawBoard(rows) {
  const board = $('board');
  if (!board) return;
  boardStates = new Map(rows.map(row => [row.id,row.status]));
  boardStatesLoaded = true;
  $('resources').querySelector('.availability')?.replaceWith(availabilityCard());
  sidebar();
  const lanes = [['blocked','Necesita respuesta'], ['running','En curso'], ['ready','Para revisar'], ['waiting','En espera'], ['stopped','Detenidas']];
  board.replaceChildren();
  for (const [state,title] of lanes) {
    const items = rows.filter(row => row.status === state);
    if (state === 'stopped' && !items.length) continue;
    const lane = element('section',undefined,'lane');
    lane.append(element('h2',`${title} · ${items.length}`,`state ${state}`));
    for (const row of items.sort((a,b)=>b.updated-a.updated)) {
      const card = button('',()=>go(row.id),'board-card');
      const metrics = element('span',undefined,'card-metrics');
      metrics.dataset.slot = row.slot;
      if (Number.isFinite(row.cost)) metrics.dataset.cost = usd.format(row.cost);
      card.append(element('small',`${row.id} · ${row.slot}`),element('strong',row.title),element('span',row.next),element('small',dateFormat.format(row.updated)),metrics);
      const task = tasks.find(t=>t.id===row.id);
      const wrapper = element('div',undefined,'board-item');
      wrapper.append(card);
      if (task && !task.standing) wrapper.append(waitPicker(task));
      lane.append(wrapper);
    }
    if (!items.length) lane.append(element('small','Sin tareas'));
    board.append(lane);
  }
  drawCardMetrics();
}

let notes = [];
function drawNotes() {
  const results = $('case-list');
  if (!results) return;
  const terms = $('case-search').value.trim().toLowerCase().split(/\s+/);
  const cases = notes.filter(note => terms.every(term => [note.id,note.symptom,note.cause,note.solution].join(' ').toLowerCase().includes(term)));
  results.replaceChildren();
  for (const note of cases) {
    const item = element('details',undefined,'case');
    item.append(element('summary',`${note.id} · ${note.symptom}`),element('strong','Causa'),element('p',note.cause),element('strong','Solución'),element('p',note.solution));
    if (tasks.some(t=>t.id===note.id)) item.append(button('Ver tarea',()=>go(note.id),'secondary'));
    results.append(item);
  }
  if (!cases.length) results.append(element('p',notes.length ? 'Sin coincidencias.' : 'Todavía no hay resoluciones. Podés registrar un caso anterior desde Historial.', 'quiet'));
}
function support() {
  const controls = element('div');
  controls.id = 'support-slot';
  const search = element('input');
  search.type = 'search';
  search.id = 'case-search';
  search.placeholder = 'Buscar por error, causa, solución o T-n';
  search.setAttribute('aria-label','Buscar resoluciones');
  search.oninput = drawNotes;
  const results = element('div');
  results.id = 'case-list';
  $('content').append(controls,element('h2','Resoluciones verificadas'),
    element('p','Buscá resoluciones por síntoma, causa o solución si configuraste un archivo de soporte.', 'quiet archive-hint'),search,results);
  drawNotes();
}
function supportSlot() {
  const existing = tasks.find(t=>t.slot===supportSlotID && t.status!=='done');
  const slot = $('support-slot');
  slot.replaceChildren(element('h2',existing ? 'Caso en curso' : 'Nueva investigación'));
  const status = element('div','Consultando modelo…');
  status.id = 'support-model';
  slot.append(element('strong',`Agente de soporte · ${supportSlotID}`),status);
  void refreshSupportModel();
  if (existing) {
    slot.append(button(`Continuar ${existing.id} · ${existing.title}`,()=>go(existing.id),'secondary'));
    return;
  }
  slot.append(element('p','Describí el error y agregá el contexto en el chat.', 'quiet'));
  if (!orchestratorID) {
    slot.append(element('p','Conectando con el orquestador…','quiet connection-placeholder'));
    return;
  }
  if (orchestratorID) {
    $('composer').hidden = false;
    $('prompt').disabled = false;
    $('compose-label').textContent = `Para ${supportSlotID} vía orquestador`;
    $('prompt').placeholder = 'Describí el caso de soporte…';
    $('prompt').value = drafts.get(draftKey())?.text ?? '';
    showAttachments();
    updateSend();
  }
}
$('cancel-case').onclick = ()=>$('resolution').close();
$('case-note').onsubmit = async event => {
  event.preventDefault();
  const submit = event.submitter;
  submit.disabled = true;
  try {
    await api('cases',{id:$('case-id').textContent,...Object.fromEntries(new FormData(event.target))});
    $('resolution').close();
    go('soporte');
  } catch(error) { $('case-error').textContent = error.message; }
  finally { submit.disabled = false; }
};

function historyResults() {
  const query = historyQuery.toLocaleLowerCase('es-AR').trim();
  const exactTaskID = /^t-\d+$/.test(query);
  const closed = tasks.filter(task => task.status === 'done' && (exactTaskID
    ? task.id.toLowerCase() === query
    : [task.id, task.title, ...task.references].join(' ').toLocaleLowerCase('es-AR').includes(query)))
    .sort((a, b) => b.updated - a.updated);
  const results = $('history-results');
  results.replaceChildren(...closed.map(task => {
    const row = button('', () => go(task.id), 'history-row');
    row.append(element('strong', task.title), element('span', `${task.id} · ${dateFormat.format(task.updated * 1000)}`));
    return row;
  }));
  if (!closed.length) results.append(element('p', 'No hay tareas cerradas que coincidan.', 'quiet'));
}

function history() {
  const search = element('input');
  search.type = 'search';
  search.placeholder = 'Buscá por título, tarea o ticket';
  search.setAttribute('aria-label', 'Buscar tareas cerradas');
  search.value = historyQuery;
  const results = element('div', undefined, 'history-list');
  results.id = 'history-results';
  search.addEventListener('input', () => {
    historyQuery = search.value;
    historyResults();
  });
  $('content').append(search, results);
  historyResults();
}

function actionScope(taskID = view) {
  return /^T-/.test(taskID) ? `tasks/${taskID}` : `chat/${orchestratorID}`;
}

function fieldInput(field) {
  let input;
  if (field.options && !field.custom) {
    input = element('select');
    input.multiple = field.type === 'multiselect';
    if (!input.multiple) input.append(new Option('Elegí una opción…', ''));
    for (const option of field.options) input.append(new Option(option.label, option.value));
    if (Array.isArray(field.default)) {
      for (const option of input.options) option.selected = field.default.includes(option.value);
    } else if (field.default !== undefined) input.value = field.default;
  } else if (field.type === 'boolean') {
    input = element('select');
    input.append(new Option('Elegí…', ''), new Option('Sí', 'true'), new Option('No', 'false'));
    if (field.default !== undefined) input.value = String(field.default);
  } else {
    input = element('input');
    if (['integer', 'number'].includes(field.type)) {
      input.type = 'number';
      input.step = field.type === 'integer' ? '1' : 'any';
      if (Number.isFinite(field.minimum)) input.min = field.minimum;
      if (Number.isFinite(field.maximum)) input.max = field.maximum;
    } else if (field.format === 'email') input.type = 'email';
    else if (field.format === 'uri') input.type = 'url';
    else if (field.format === 'date') input.type = 'date';
    if (field.default !== undefined) input.value = field.default;
    if (field.placeholder) input.placeholder = field.placeholder;
  }
  input.name = field.key;
  input.required = Boolean(field.required);
  return input;
}

function question(form, scope, sessionID) {
  const card = element('form', undefined, 'approval');
  card.append(element('h3', form.title));
  if (form.fields.some(field => field.when?.length || field.type === 'external' || field.custom)) {
    card.append(element('p', 'Completá este formulario en OpenCode Desktop.'));
    return card;
  }
  for (const field of form.fields.filter(field => !field.hidden)) {
    const label = element('label', field.title ?? field.key);
    label.append(fieldInput(field));
    if (field.description) label.append(element('small', field.description));
    card.append(label);
  }
  const submit = element('button', 'Responder', 'primary');
  card.append(submit);
  card.addEventListener('submit', event => {
    event.preventDefault();
    const fields = new FormData(card);
    const answer = Object.fromEntries(form.fields.flatMap(field => {
      const values = fields.getAll(field.key);
      if (!values.length || values[0] === '') return [];
      if (field.type === 'multiselect') return [[field.key, values]];
      const value = values[0];
      if (field.type === 'boolean') return [[field.key, value === 'true']];
      if (['integer', 'number'].includes(field.type)) return [[field.key, Number(value)]];
      return [[field.key, value]];
    }));
    void act(submit, () => api(`${scope}/form`, { sessionID, id: form.id, answer }));
  });
  return card;
}

function showAttention(scope, data) {
  const section = $('attention');
  for (const request of data.permissions ?? []) {
    const card = element('article', undefined, 'approval');
    card.append(element('h3', 'Permiso pendiente'), element('p', request.message ?? request.action));
    if (request.resources.length) card.append(element('pre', request.resources.join('\n')));
    for (const [label, decision, style] of [['Permitir una vez', 'once', 'primary'], ['Rechazar', 'reject', 'secondary']]) {
      if (request.composer && decision === 'once') continue;
      const control = button(label, () => act(control, () => api(`${scope}/permission`, {
        sessionID: data.id, id: request.id, decision,
      })), style);
      if (request.composer) control.textContent = 'Rechazar todos los permisos pendientes de la sesión';
      card.append(control);
    }
    section.append(card);
  }
  for (const form of data.forms ?? []) section.append(question(form, scope, data.id));
  section.hidden = !section.childElementCount;
}

const eventKinds = {
  '→':['Seguimiento','sent'], '●':['En curso','running'], '◆':['Resultado','ready'],
  '✓':['Cerrada','closed'], '▲':['Necesita respuesta','blocked'], '■':['Detenida','stopped'],
  '○':['Libre','ready'], '◇':['En espera','waiting'], '☀':['Resumen','ready'],
};
function eventMessage(text) {
  const lines = text.trim().split(/\n(?=[→●◆✓▲■○◇☀]\s*\d{1,2}:\d\d)/);
  const group = element('div',undefined,'timeline');
  for (const line of lines) {
    const parsed = /^([→●◆✓▲■○◇☀])\s*(\d{1,2}:\d\d)\s+(?:(slot-\d+)\s*(?:·\s*)?)?(?:(T-\d+)\b\s*)?(?:·\s*)?([\s\S]*)$/.exec(line);
    if (!parsed) return null;
    const [,symbol,time,slot,id,body] = parsed;
    const [label,state] = eventKinds[symbol];
    const item = element('div',undefined,`event-row ${state}`);
    const head = element('div',undefined,'event-meta');
    head.append(element('span',label,'event-label'));
    if (id) {
      const task = tasks.find(t=>t.id===id);
      const ref = task ? button(id,()=>go(id),'task-link') : element('strong',id);
      if (task) ref.title = task.title;
      head.append(ref);
    }
    if (slot) head.append(element('span',slot));
    head.append(element('time',time));
    item.append(head);
    const [summary,...action] = body.split(/\s+·\s+(?:you|vos|necesitás):\s*/i);
    if (summary) item.append(reply(summary));
    if (action.length) item.append(linkedText(element('p',undefined,'next-action'),`Para vos: ${action.join(' ')}`));
    group.append(item);
  }
  return group;
}

function transcript(scope, data, isTask) {
  const seen = olderMessages.get(scope);
  const combined = new Map([...(seen?.messages ?? []), ...data.messages].map(message => [message.id, message]));
  const log = element('div', undefined, 'transcript');
  const older = seen ? seen.older : data.older;
  const query = element('input');
  query.type = 'search';
  query.setAttribute('aria-label', 'Buscar en la conversación cargada');
  query.placeholder = 'Buscar en los mensajes cargados';
  const drawMessages = () => {
    const filter = query.value.trim().toLocaleLowerCase('es-AR');
    const messages = [...combined.values()].filter(message => message.text.toLocaleLowerCase('es-AR').includes(filter));
    log.replaceChildren(...messages.map(message => {
      if (!isTask && message.type === 'assistant' && !message.progress) {
        const event = eventMessage(message.text);
        if (event) return event;
      }
      const article = element('article', undefined, `message ${message.type}`);
      const who = message.type === 'assistant' ? (isTask ? 'Employ' : 'Orquestador') : (isTask && !message.direct ? 'Indicación' : 'Vos');
      if (message.progress) {
        const progress = element('details',undefined,'progress-note');
        progress.open = Boolean(filter) || message === messages.at(-1);
        progress.append(element('summary',`${who} · Avance`),reply(message.text));
        article.append(progress);
      } else {
        const header = element('h3', message.type === 'assistant' && isTask ? `${who} · Respuesta` : who);
        if (message.at) header.append(element('time',new Date(message.at).toLocaleTimeString('es-AR',{hour:'2-digit',minute:'2-digit',hour12:false})));
        article.append(header, message.type === 'assistant' ? reply(message.text) : linkedText(element('p'), message.text));
      }
      for (const image of message.images ?? []) {
        const link = element('a');
        link.href = `/api/${scope}/images/${message.id}/${image.index}`;
        link.target = '_blank';
        link.rel = 'noopener';
        const img = element('img');
        img.loading = 'lazy';
        img.alt = image.name;
        img.src = link.href;
        link.append(img);
        article.append(link);
      }
      return article;
    }));
    if (!messages.length) log.append(element('p', filter ? 'No hay coincidencias.' : 'Todavía no hay mensajes para mostrar.', 'quiet'));
  };
  if (isTask) {
    query.addEventListener('input', drawMessages);
    $('content').append(query);
  }
  if (older) {
    const previous = button('Cargar mensajes anteriores', () => act(previous, async () => {
      const page = await api(`${scope}?cursor=${encodeURIComponent(older)}`);
      olderMessages.set(scope, { older: page.older, messages: [...page.messages, ...combined.values()], edits: [...(seen?.edits ?? []), ...page.edits], visits: [...(seen?.visits ?? []), ...page.visits] });
      const scroll = $('scroll');
      const distance = scroll.scrollHeight - scroll.scrollTop;
      if (scope === actionScope()) {
        render();
        scroll.scrollTop = scroll.scrollHeight - distance;
      }
    }), 'secondary');
    $('content').append(previous);
  }
  drawMessages();
  $('content').append(log);
}

function linkTask(task, data) {
  const note = element('div', undefined, 'notice');
  const candidates = data.candidates ?? [];
  note.append(element('p', candidates.length ? 'Encontré más de una sesión. Elegí la que corresponde.' : 'Todavía no hay una sesión de OpenCode vinculada.'));
  const form = element('form', undefined, 'inline-form');
  const input = candidates.length ? element('select') : element('input');
  input.setAttribute('aria-label', 'ID de sesión de OpenCode');
  input.required = true;
  if (candidates.length) {
    input.append(new Option('Elegí una sesión…', ''));
    for (const candidate of candidates) input.append(new Option(`${candidate.title} · ${candidate.id}`, candidate.id));
  } else input.placeholder = 'ses_…';
  const confirm = element('button', 'Vincular', 'secondary');
  form.append(input, confirm);
  form.addEventListener('submit', event => {
    event.preventDefault();
    void act(confirm, () => api(`tasks/${task.id}/link`, { sessionID: input.value.trim() }));
  });
  note.append(form);
  $('content').append(note);
}

let catalogSession;
let catalog = [];
let switching = false;
const model = $('model');
const effort = $('effort');
const usd = new Intl.NumberFormat('en-US', {style:'currency', currency:'USD'});
const compact = new Intl.NumberFormat('en-US', {notation:'compact', maximumFractionDigits:1});
function showUsage(data) {
  const cost = data?.cost;
  const context = data?.context;
  $('usage').hidden = !data?.id || (!Number.isFinite(cost) && !context);
  $('cost').textContent = Number.isFinite(cost) ? usd.format(cost) : '';
  $('cost').title = `Gasto acumulado de esta sesión en USD, según OpenCode${Number.isFinite(cost) ? `: ${cost.toFixed(5)}` : ''}`;
  $('tokens').textContent = context ? compact.format(context.measured).toLowerCase() : '';
  $('tokens').title = context ? `Contexto: ${context.measured.toLocaleString('es-AR')} de ${context.limit.toLocaleString('es-AR')} tokens` : '';
}
async function showModels(scope, data) {
  model.hidden = false;
  model.title = scope.startsWith('tasks/') ? 'Modelo de la tarea' : 'Modelo del orquestador';
  if (catalogSession !== data.id) {
    effort.hidden = true;
    catalogSession = data.id;
    catalog = [];
    model.disabled = true;
    model.replaceChildren(new Option(data.model?.id ?? 'Cargando modelos…', ''));
    try {
      const options = await api(`${scope}/models`);
      if (catalogSession !== data.id) return;
      catalog = options.sort((a,b) => a.name.localeCompare(b.name));
      model.replaceChildren(...catalog.map((m,i) => new Option(`${m.name} · ${m.providerID}`, i)));
    } catch {
      if (catalogSession === data.id) {
        catalogSession = undefined;
        model.replaceChildren(new Option('Modelos no disponibles', ''));
      }
      return;
    }
  }
  if (!switching) {
    model.disabled = !catalog.length;
    const current = catalog.findIndex(m => m.id === data.model?.id && m.providerID === data.model?.providerID);
    model.querySelector('option[value=""]')?.remove();
    if (current < 0) {
      const label = data.model ? `${data.model.id} · ${data.model.providerID} (no disponible)` : 'Predeterminado de OpenCode';
      const inherited = new Option(label, '');
      inherited.disabled = true;
      model.prepend(inherited);
    }
    model.value = current < 0 ? '' : String(current);
    const variants = catalog[current]?.variants ?? [];
    effort.hidden = !variants.length;
    effort.disabled = false;
    effort.replaceChildren(new Option('Default', 'default'), ...variants.map(id => new Option(id[0].toUpperCase() + id.slice(1), id)));
    effort.value = variants.includes(data.model?.variant) ? data.model.variant : 'default';
  }
}
model.onchange = effort.onchange = async event => {
  const chosen = catalog[model.value];
  if (!chosen || switching || catalogSession !== detail?.id) return;
  const sessionID = detail.id;
  const selection = { id: chosen.id, providerID: chosen.providerID, variant: event.target === effort ? effort.value : 'default' };
  switching = model.disabled = effort.disabled = true;
  feedback('error');
  updateSend();
  try {
    await api(`${actionScope()}/models`, { ...selection, sessionID });
    if (detail?.id === sessionID) detail.model = selection;
  } catch (error) {
    if (detail?.id === sessionID) feedback('error', error.message);
  } finally {
    switching = false;
    if (detail?.id && !model.hidden) void showModels(actionScope(), detail);
    updateSend();
    void refresh();
  }
};

function taskActions(task, data) {
  const scope = actionScope(task.id);
  const sessionID = data.id;
  if (task.status === 'done') {
    if (!data.archived) {
      const retry = button('Archivar sesión', () => act(retry, () => api(`${scope}/archive`, { sessionID })), 'secondary');
      $('actions').append(retry);
    }
    return;
  }
  if (data.archived) return;
  if (data.canClose) {
    const close = button('Cerrar tarea', () => {
      if (!window.confirm(`¿Cerrar ${task.id}? Va a quedar en el historial.`)) return;
      void act(close, async () => {
        const result = await api(`${scope}/close`, { sessionID });
        tasks = tasks.map(candidate => candidate.id === task.id ? { ...candidate, status: 'done' } : candidate);
        sidebar();
        feedback('notice', result.warning ?? `${task.id} cerrada. La conversación quedó en el historial.`);
      });
    }, 'secondary');
    $('actions').append(close);
  }
}

let displayedScope;
function render() {
  const scroll = $('scroll');
  const scope = actionScope();
  const changed = displayedScope !== scope;
  const atEnd = scroll.scrollHeight - scroll.clientHeight - scroll.scrollTop < 70;
  const previousTop = scroll.scrollTop;
  displayedScope = scope;
  if (changed) scroll.scrollTop = 0;
  sidebar();
  $('actions').replaceChildren();
  $('attention').replaceChildren();
  $('attention').hidden = true;
  $('content').replaceChildren();
  $('composer').hidden = true;
  $('activity').hidden = true;
  const task = tasks.find(candidate => candidate.id === view);
  model.hidden = effort.hidden = $('destination').hidden = true;
  $('compose-label').hidden = false;
  showUsage(detail);
  syncPanel(scope, detail, olderMessages.get(scope), api);
  $('eyebrow').textContent = task ? `${task.id} · ${task.slot}` : '';
  $('heading').textContent = task?.title ?? (view === 'historial' ? 'Historial' : 'Orquestador');
  $('subtitle').textContent = task ? (task.reason && task.status !== 'blocked' && !tasksNeedingAttention.includes(task.id) ? 'En espera' : statuses[task.status]) : view === 'historial' ? 'Tareas cerradas' : '';
  if (task && !task.standing && task.status !== 'done') $('actions').append(waitPicker(task));
  $('scroll').classList.toggle('wide',view==='tablero');
  if (view === 'usage') {
    $('heading').textContent = 'Usage';
    $('content').append(gatewayPanel());
    void refreshGateway();
    return;
  }
  if (view === 'tablero') {
    boardStatesLoaded = false;
    slotSamples = undefined;
    $('heading').textContent = 'Tablero';
    const board = element('div');
    board.id = 'board';
    const resources = element('div','Midiendo recursos locales…');
    resources.id = 'resources';
    $('content').append(resources,board);
    void refreshResources();
    return;
  }
  if (view === 'soporte') {
    $('heading').textContent = 'Soporte';
    support();
    supportSlot();
    return;
  }
  if (view === 'historial') return history();
  if (view === 'orquestador' && !orchestratorID) {
    $('content').append(element('p','Conectando con el orquestador…','quiet connection-placeholder'));
    return;
  }
  if (view === 'orquestador' || (task?.status !== 'done' && detail?.id && !detail.archived)) {
    $('composer').hidden = false;
    if (task && !task.standing) {
      $('destination').hidden = false;
      $('compose-label').hidden = true;
      $('destination').options[0].textContent = `Directo · ${task.slot}`;
      $('destination').value = localStorage.getItem(`route:${task.id}`) === 'relay' ? 'relay' : 'direct';
    }
    if (detail?.id) void showModels(scope, detail);
    $('compose-label').textContent = task ? `${task.id} vía orquestador` : 'Orquestador';
    updateDestination();
    const saved = drafts.get(draftKey())?.text ?? '';
    if ($('prompt').value !== saved) $('prompt').value = saved;
    showAttachments();
    updateSend();
  }
  if (!detail) {
    $('content').append(element('p','Buscando la conversación…','quiet connection-placeholder'));
    return;
  }
  if (task && !detail.id) {
    if (detail.offline) {
      $('content').append(element('p','Conversación no disponible. Mostramos la información local mientras reconectamos.','notice'));
    } else if (detail.runtime && detail.runtime !== 'opencode') {
      $('content').append(element('p', 'Esta tarea usa otro agente. Continuá en su cliente o consultá al orquestador.', 'notice'));
    } else linkTask(task, detail);
  }
  if (task && (task.status === 'done' || task.slot === supportSlotID)) {
    $('actions').append(button('Guardar resolución',()=>{
      $('case-note').reset();
      $('case-error').textContent = '';
      $('case-id').textContent = task.id;
      $('resolution').showModal();
    },'secondary'));
  }
  if (task && detail.id) taskActions(task, detail);
  if (task && detail.id) {
    const session = element('details');
    session.append(element('summary', 'Sesión de OpenCode'), element('code', detail.id));
    $('content').append(session);
  }
  if (task && detail.brief) {
    const brief = element('details');
    brief.append(element('summary', 'Brief original'), linkedText(element('p'), detail.brief));
    $('content').append(brief);
  }
  if (detail.card && (!detail.id || /(?:\*\*)?\b(?:You|Vos|Necesitás):/i.test(detail.card))) {
    const card = reply(detail.card);
    card.classList.add('notice');
    $('attention').append(card);
  }
  if (!detail.id) {
    $('attention').hidden = !$('attention').childElementCount;
    return;
  }
  showAttention(scope, detail);
  transcript(scope, detail, Boolean(task));
  if (!$('attention').hidden && (detail.permissions?.length || detail.forms?.length)) scroll.scrollTop = 0;
  else scroll.scrollTop = changed || atEnd ? scroll.scrollHeight : previousTop;
}

async function refresh() {
  const index = ++requestNumber;
  const requestedView = view;
  try {
    const registry = await api('tasks');
    if (index !== requestNumber) return;
    const registryChanged = JSON.stringify(registry) !== JSON.stringify(tasks);
    tasks = registry;
    if (registryChanged) {
      sidebar();
      if (requestedView === 'historial') historyResults();
    }
    if (requestedView === 'tablero') {
      const board = await api('board');
      if (index !== requestNumber) return;
      const key = JSON.stringify(board.rows);
      if (key !== detailKey || registryChanged) drawBoard(board.rows);
      detailKey = key;
      $('connection').textContent = board.online ? 'OpenCode conectado' : 'Solo registro local';
      $('connection').classList.toggle('online',board.online);
      return;
    }
    if (requestedView === 'soporte') {
      const saved = await api('cases');
      if (index !== requestNumber) return;
      if (JSON.stringify(saved) !== JSON.stringify(notes)) {notes = saved; drawNotes();}
    }
    const sessions = await api('orchestrators').catch(error => {
      if (/^T-/.test(requestedView)) return [];
      throw error;
    });
    if (index !== requestNumber) return;
    if (sessions.length !== 1 && !/^T-/.test(requestedView)) throw new Error('No se pudo identificar una única sesión del orquestador.');
    const nextID = sessions.length === 1 ? sessions[0].id : null;
    const sessionsChanged = orchestratorID !== nextID;
    orchestratorID = nextID;
    const scope = requestedView === 'orquestador' && orchestratorID ? `chat/${orchestratorID}` : /^T-/.test(requestedView) ? `tasks/${requestedView}` : undefined;
    const data = scope ? await api(scope) : undefined;
    if (index !== requestNumber) return;
    $('connection').textContent = data?.offline ? 'Solo registro local' : 'OpenCode conectado';
    $('connection').classList.toggle('online',!data?.offline);
    feedback('error', $('error').textContent === 'OpenCode no está disponible. Abrí OpenCode Desktop.' ? '' : $('error').textContent);
    if (requestedView === 'historial' || requestedView === 'usage') return;
    if (requestedView === 'soporte') {
      const key = JSON.stringify([orchestratorID, tasks.filter(t=>t.slot===supportSlotID && t.status!=='done')]);
      if (detailKey !== key) {
        detailKey = key;
        $('composer').hidden = true;
        supportSlot();
      }
      return;
    }
    showUsage(data);
    // Cost and context can change on every step. Keep the composer and open forms intact.
    const key = data && JSON.stringify({...data, cost: undefined, context: undefined});
    if (detail?.id && detail.id === data?.id) {
      detail.cost = data.cost;
      detail.context = data.context;
    }
    if (key !== detailKey || registryChanged || sessionsChanged) {
      detail = data;
      detailKey = key;
      const activeControl = document.activeElement;
      const editing = activeControl?.matches('#content input, #content select, #attention input, #attention select, #actions select');
      // Keep form fields and history search stable while the person is using them.
      if (!editing || actionable) render();
      else detailKey = undefined;
    }
  } catch (error) {
    if (index !== requestNumber) return;
    const localOnly = error.message === 'La conexión con OpenCode está desactivada.';
    $('connection').textContent = localOnly ? 'Solo registro local' : 'Conexión interrumpida';
    $('connection').classList.remove('online');
    $('content').querySelector('.connection-placeholder')?.remove();
    if (!detail) feedback('error', localOnly && ['historial','usage'].includes(requestedView) ? '' : error.message);
  }
}

let activitySerial = 0;
async function refreshAttention() {
  const serial = ++activitySerial;
  try {
    const next = await api('activity');
    if (serial !== activitySerial) return;
    if (JSON.stringify(next) !== JSON.stringify(activity)) {
      activity = next;
      tasksNeedingAttention = Object.keys(next).filter(key=>next[key].state==='blocked');
      sidebar();
    }
  } catch {
    if (serial !== activitySerial) return;
    activity = {};
    sidebar();
  }
  showActivity();
}

$('open-chat').addEventListener('click', () => go('orquestador'));
$('open-history').addEventListener('click', () => go('historial'));
$('open-board').onclick = () => go('tablero');
$('open-usage').onclick = () => go('usage');
$('open-support').onclick = () => go('soporte');
window.addEventListener('hashchange', navigate);
function navigate() {
  if (view === currentView()) return;
  picker.close();
  resourceStream?.close();
  view = currentView();
  detail = undefined;
  detailKey = undefined;
  feedback('error');
  feedback('notice');
  render();
  $('heading').focus();
  void refresh();
}

const direct = () => !$('destination').hidden && $('destination').value === 'direct';
const draftKey = () => /^T-/.test(view) ? `${detail?.id}:${view}` : `${orchestratorID}:${view}`;
function recipient() {
  if ($('composer').hidden) return;
  const sessionID = direct() ? detail?.id : orchestratorID;
  if (!sessionID) return;
  const path = direct() ? `tasks/${view}` : `chat/${sessionID}`;
  return {sessionID, path, key:`${path}:${draftKey()}:${sessionID}`, directActions:direct() || view==='orquestador',
    label:direct() ? `Directo · ${view}` : view==='orquestador' ? 'Orquestador' : 'Orquestador (no el agente de la tarea)'};
}
const picker = commandPicker({api,recipient,button,element,feedback,submit:() => $('composer').requestSubmit($('send')),
  attach(id,binding,key) {
    const previous = drafts.get(draftKey());
    const ids = new Set(previous?.binding === binding ? previous.skills : []);
    ids.add(id);
    if (ids.size > 12) return feedback('error','Podés elegir hasta 12 habilidades.');
    saveDraft(draftFiles(),{skills:[...ids],binding,recipient:key});
  },
});
const openPlugins = pluginPanel({api,recipient,element,button,refresh:picker.refresh});

function localCommand(text, target) {
  if (/^\/plugin-kit(?:\s+(?:status|self\s+version|plugin\s+list|marketplace\s+list))?$/.test(text)) return openPlugins;
  if (text === '/skills') return () => picker.open('@');
  if (text === '/help') return () => feedback('notice','/ abre comandos y @ adjunta habilidades al destinatario. Usá ↑ ↓ y Enter para elegir, Esc para cerrar. Las plantillas solo se ejecutan en OpenCode.');
  if (target.directActions && text === '/diff') return () => $('code-tab').click();
  if (target.directActions && text === '/models' && !model.hidden && !model.disabled) return () => model.focus();
}
function showActivity() {
  const bar = $('activity');
  if ($('composer').hidden) { bar.hidden = true; return; }
  const key = draftKey();
  const receipt = receipts.get(key);
  const task = tasks.find(t=>t.id===view);
  const target = direct() ? view : 'orquestador';
  const current = activity[target];
  const name = direct() ? task?.slot : 'Orquestador';
  const live = activity[view]?.state;
  if (task) $('subtitle').textContent = liveLabels[live] ?? (task.reason ? 'En espera' : statuses[task.status]);
  let state = current?.state;
  let text = liveLabels[state] ? `${name} · ${liveLabels[state]}` : '';
  if (state==='running' && current.queued) text += ` · ${current.queued} en cola`;
  if (!direct() && task && liveLabels[live]) text = [`${task.slot} · ${liveLabels[live]}`,text].filter(Boolean).join(' / ');
  if (sending.has(key)) {state='sending'; text=`Enviando a ${name}…`;}
  else if (receipt?.error) {state='failed'; text=receipt.error;}
  else if (receipt?.target===target && Date.now()-receipt.at<3500 && !liveLabels[state]) {
    state='received'; text=`${name} · Mensaje recibido`;
  }
  if (!text && !current && !$('connection').classList.contains('online')) text='Sin conexión · Reconectando…';
  bar.hidden = !text;
  bar.dataset.state = state ?? '';
  if ($('activity-text').textContent!==text) $('activity-text').textContent=text;
  const seconds = state==='running' && current?.since ? Math.max(0,Math.floor((Date.now()-current.since)/1000)) : 0;
  $('elapsed').textContent = seconds ? `${Math.floor(seconds/60)}:${String(seconds%60).padStart(2,'0')}` : '';
}
setInterval(()=>{if(!document.hidden) showActivity();},1000);
function updateDestination() {
  const slot = tasks.find(t=>t.id===view)?.slot;
  $('prompt').disabled = !direct() && !orchestratorID;
  $('prompt').placeholder = direct() ? `Escribile directamente a ${slot}…` : slot ? `Seguimiento para ${view} vía orquestador…` : 'Escribile al orquestador…';
  $('prompt').setAttribute('aria-label',$('prompt').placeholder);
}
$('destination').onchange = () => {
  picker.close();
  localStorage.setItem(`route:${view}`,$('destination').value);
  updateDestination();
  const hadSkills = drafts.get(draftKey())?.skills?.length;
  saveDraft(draftFiles(),{});
  updateSend();
  feedback('notice',hadSkills ? 'Cambió el destinatario. Elegí las habilidades de esa sesión.' : '');
  $('prompt').focus();
};
function draftFiles() { return drafts.get(draftKey())?.files ?? []; }
let previewURLs = [];
function showAttachments() {
  for (const url of previewURLs) URL.revokeObjectURL(url);
  previewURLs = [];
  $('attachments').replaceChildren(...draftFiles().map((file,index) => {
    const thumb = element('div');
    const img = element('img');
    img.alt = img.title = file.name;
    img.src = URL.createObjectURL(file);
    previewURLs.push(img.src);
    const remove = button('×', () => saveDraft(draftFiles().filter((_,i) => i !== index)));
    remove.setAttribute('aria-label',`Quitar ${file.name}`);
    thumb.append(img,remove);
    return thumb;
  }));
}
function saveDraft(files, selection = drafts.get(draftKey())) {
  const {skills,binding,recipient} = selection ?? {};
  drafts.set(draftKey(), { text:$('prompt').value, files, skills, binding, recipient, id:`msg_${crypto.randomUUID()}` });
  showAttachments();
  updateSend();
}
function attachFiles(incoming) {
  if (!incoming.length || $('composer').hidden || $('prompt').disabled || sending.has(draftKey())) return;
  const files = [...draftFiles(),...incoming];
  if (files.some(f=>!['image/png','image/jpeg','image/webp','image/gif'].includes(f.type))) return feedback('error','Elegí imágenes PNG, JPEG, GIF o WebP.');
  if (files.length > 8 || files.reduce((total,file)=>total+file.size,0) > 20 * 1024 ** 2) return feedback('error','Podés adjuntar hasta 8 imágenes y 20 MiB en total.');
  feedback('error');
  saveDraft(files);
  $('prompt').focus();
}
function inlineImage(file) {
  return new Promise((resolve,reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve({name:file.name,uri:reader.result});
    reader.onerror = () => reject(new Error('No se pudo leer la imagen.'));
    reader.readAsDataURL(file);
  });
}
$('attach').onclick = () => $('images').click();
$('images').onchange = event => { attachFiles(event.target.files); event.target.value = ''; };
$('prompt').addEventListener('paste', event => {
  if (event.clipboardData.files.length) { event.preventDefault(); attachFiles(event.clipboardData.files); }
});
window.addEventListener('dragover',event => {
  if (!event.dataTransfer.types.includes('Files')) return;
  event.preventDefault();
  if (!$('composer').hidden && !$('attach').disabled) $('composer').classList.add('dropping');
});
window.addEventListener('dragleave',event => { if (!event.relatedTarget) $('composer').classList.remove('dropping'); });
window.addEventListener('drop',event => {
  $('composer').classList.remove('dropping');
  if (!event.dataTransfer.types.includes('Files')) return;
  event.preventDefault();
  if (event.target.closest('main')) attachFiles(event.dataTransfer.files);
});
function updateSend() {
  showActivity();
  picker.sync();
  const busy = sending.has(draftKey());
  const draft = drafts.get(draftKey());
  $('selected-skills').replaceChildren(...(draft?.skills ?? []).map(id => {
    const chip = button(`@${id} ×`,() => {
      const skills = draft.skills.filter(value => value !== id);
      saveDraft(draftFiles(),skills.length ? {...draft,skills} : {});
    },'secondary');
    chip.disabled = busy;
    chip.setAttribute('aria-label',`Quitar habilidad ${id}`);
    return chip;
  }));
  $('commands').disabled = $('skills').disabled = busy || $('prompt').disabled;
  $('destination').disabled = busy;
  $('attach').disabled = $('prompt').disabled || busy;
  $('prompt').readOnly = busy;
  for (const b of $('attachments').querySelectorAll('button')) b.disabled = busy;
  $('send').disabled = switching || $('prompt').disabled || busy || (!$('prompt').value.trim() && !draftFiles().length && !draft?.skills?.length);
}
$('prompt').addEventListener('input', () => {
  drafts.set(draftKey(), { ...drafts.get(draftKey()), text: $('prompt').value, files:draftFiles(), id: `msg_${crypto.randomUUID()}` });
  updateSend();
});
$('prompt').addEventListener('keydown', event => {
  if (picker.keydown(event)) return;
  if (event.key !== 'Enter' || event.isComposing || event.keyCode === 229 || event.shiftKey || event.altKey || event.ctrlKey) return;
  event.preventDefault();
  if (!event.repeat && !$('send').disabled) $('composer').requestSubmit($(event.metaKey ? 'queue' : 'send'));
});
$('composer').addEventListener('submit', async event => {
  event.preventDefault();
  const key = draftKey();
  const draft = drafts.get(key);
  if (switching || (!draft?.text.trim() && !draftFiles().length && !draft?.skills?.length) || $('prompt').disabled || sending.has(key) || $('composer').hidden) return;
  const route = recipient();
  if (!route) return;
  picker.close();
  const text = draft.text.trim();
  const compacting = text === '/compact' && route.directActions;
  if (text.startsWith('/')) {
    if (draft.files.length || draft.skills?.length) return feedback('error','Los comandos no admiten adjuntos. Conservamos tu borrador.');
    if (!compacting) {
      const run = localCommand(text,route);
      if (!run) return feedback('error','Comando no disponible para este destino. Usá OpenCode Desktop/TUI o administrá plugins desde Plugins.');
      drafts.delete(key);
      $('prompt').value = '';
      feedback('error');
      feedback('notice');
      updateSend();
      return run();
    }
  }
  if (draft.skills?.length && draft.recipient !== route.key) return feedback('error','Cambió el destinatario. Volvé a elegir las habilidades.');
  const isDirect = direct();
  const delivery = event.submitter === $('queue') ? 'queue' : 'steer';
  const target = isDirect ? detail?.id : orchestratorID;
  if (!target) return;
  const taskID = /^T-/.test(view) ? view : undefined;
  sending.add(key);
  receipts.delete(key);
  updateSend();
  feedback('error');
  feedback('notice');
  $('prompt').focus();
  try {
    const support = view === 'soporte';
    const linkedID = taskID && !isDirect ? detail?.id : undefined;
    const base = {id:draft.id, sessionID:target, delivery};
    if (compacting) {
      const {binding} = await picker.load(route);
      await api(`${route.path}/compact`,{...base,binding,delivery:'queue'});
      if (key === draftKey()) feedback('notice',`Compactación en cola · ${route.label}`);
    } else {
      const files = await Promise.all(draft.files.map(inlineImage));
      const message = text || (draft.skills ?? []).map(id => `@${id}`).join(' ');
      const payload = {...base,text:message,taskID,linkedID,support,files,skills:draft.skills,binding:draft.binding};
      const {approval} = await api(`${route.path}/prompt`,payload);
      if (approval) {
        if (route.key !== recipient()?.key || !confirm(`OpenCode pide permiso para adjuntar ${draft.skills.join(', ')} a ${route.label}. ¿Permitir una vez y enviar?`)) {
          return feedback('notice','No se envió el mensaje. Podés volver a enviarlo o rechazar la solicitud en la sesión de destino.');
        }
        await api(`${route.path}/prompt`,{...payload,skillApproval:approval});
      }
      receipts.set(key,{at:Date.now(),target:isDirect?taskID:'orquestador',delivery});
    }
    void refreshAttention();
    if (drafts.get(key) === draft) {
      drafts.delete(key);
      if (key === draftKey()) { $('prompt').value = ''; showAttachments(); }
    }
    if (key === draftKey()) {
      $('scroll').scrollTop = $('scroll').scrollHeight;
      void refresh();
    }
  } catch (error) {
    receipts.set(key,{error:`No se confirmó el envío. ${error.message} Tu borrador sigue disponible.`});
  } finally {
    sending.delete(key);
    updateSend();
  }
});

$('content').addEventListener('click', event => {
  const link = event.target.closest('a');
  if (link && !link.querySelector('img') && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey && preview(link.href)) event.preventDefault();
});
const events = new EventSource('/api/events');
events.onopen = () => { picker.refresh(); refreshVisible(); };
events.onmessage = ({ data }) => {
  const update = JSON.parse(data);
  if (['server.connected','skill.updated','command.updated'].includes(update.type)) picker.refresh();
  if (update.sessionID && update.sessionID === recipient()?.sessionID && update.type.startsWith('session.compaction.')) {
    feedback('notice',update.type === 'session.compaction.ended' ? 'Compactación completada.' : 'No se pudo compactar la sesión.');
  }
  if (/^(permission|form|session\.execution|session\.inbox)\./.test(update.type) || ['server.connected', 'tasks.changed','session.idle'].includes(update.type)) void refreshAttention();
  if (update.sessionID && update.sessionID !== detail?.id && update.sessionID !== orchestratorID) return;
  clearTimeout(refreshTimer);
  refreshTimer = setTimeout(async () => {
    actionable = /^(permission|form)\./.test(update.type);
    await refresh();
    actionable = false;
  }, 250);
};
function refreshVisible() {
  if (document.hidden) return;
  void refresh();
  void refreshAttention();
}
setInterval(refreshVisible, 5000);
function refreshIndicators() {
  if (view === 'usage') void refreshGateway();
  if (view === 'soporte') void refreshSupportModel();
}
document.addEventListener('visibilitychange', refreshResources);
setInterval(refreshIndicators, 12000);
document.addEventListener('visibilitychange',refreshIndicators);
document.addEventListener('visibilitychange', refreshVisible);
render();
refreshVisible();
