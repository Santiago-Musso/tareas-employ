const $ = id => document.getElementById(id);
const root = document.documentElement;
const panel = $('panel');
const mobile = matchMedia('(max-width: 619px)');
let tab = localStorage.getItem('tool-tab') === 'web' ? 'web' : 'code';
let session, scope, api, signature;
let changes = [], patches = [], snippets = [], localFile;
let generation = 0;
let lastVisit;

for (const key of ['font', 'size']) {
  const picker = $(key);
  const value = localStorage.getItem(key);
  if ([...picker.options].some(opt => opt.value === value)) picker.value = value;
  picker.onchange = () => {
    localStorage.setItem(key, picker.value);
    root.dataset.font = $('font').value;
    root.style.setProperty('--reading-size', `${$('size').value}px`);
  };
  picker.onchange();
}

const widths = { left: Number(localStorage.getItem('left-width')) || 268, right: Number(localStorage.getItem('right-width')) || 420 };
export function fitPanels() {
  const split = !panel.hidden && !mobile.matches;
  const maxLeft = Math.min(520, innerWidth - (split ? 706 : 375));
  const left = resize('left', 200, Math.max(200, maxLeft));
  const available = innerWidth - (document.body.classList.contains('collapsed') || innerWidth < 930 ? 0 : left);
  resize('right', 260, Math.max(260, available - Math.min(406, Math.floor(available / 2))));
  $('right-grip').hidden = !split;
}

function resize(side, min, max) {
  const size = Math.round(Math.max(min, Math.min(max, widths[side])));
  const grip = $(`${side}-grip`);
  grip.setAttribute('aria-valuemin', min);
  grip.setAttribute('aria-valuemax', max);
  grip.setAttribute('aria-valuenow', size);
  root.style.setProperty(`--${side}`, `${size}px`);
  return size;
}

for (const side of ['left','right']) {
  const grip = $(`${side}-grip`);
  const sign = side === 'left' ? 1 : -1;
  function setWidth(value) {
    widths[side] = value;
    fitPanels();
    widths[side] = Number(grip.getAttribute('aria-valuenow'));
  }
  function save() { localStorage.setItem(`${side}-width`, widths[side]); }
  grip.onpointerdown = e => {
    if (e.button !== 0) return;
    grip.setPointerCapture(e.pointerId);
    document.body.classList.add('dragging');
    const initial = Number(grip.getAttribute('aria-valuenow'));
    grip.onpointermove = move => setWidth(initial + sign * (move.clientX - e.clientX));
  };
  grip.onlostpointercapture = () => {
    grip.onpointermove = null;
    document.body.classList.remove('dragging');
    save();
  };
  grip.onkeydown = e => {
    if (!['ArrowLeft','ArrowRight'].includes(e.key)) return;
    e.preventDefault();
    setWidth(Number(grip.getAttribute('aria-valuenow')) + sign * (e.key === 'ArrowLeft' ? -16 : 16));
    save();
  };
  grip.ondblclick = () => { setWidth(side === 'left' ? 268 : 420); save(); };
}
window.addEventListener('resize', fitPanels);

function display(open, next = tab) {
  tab = next;
  panel.hidden = !open;
  $('tools').setAttribute('aria-expanded', String(open));
  for (const name of ['code','web']) {
    $(`${name}-pane`).hidden = name !== tab;
    $(`${name}-tab`).setAttribute('aria-pressed', String(name === tab));
  }
  localStorage.setItem('tool-tab', tab);
  fitPanels();
  if (open && tab === 'code') void reload();
}
$('tools').onclick = () => {
  if (!panel.hidden) $('follow').checked = false;
  display(panel.hidden);
};
$('dismiss').onclick = () => { $('follow').checked = false; display(false); $('tools').focus(); };
$('code-tab').onclick = () => display(true, 'code');
$('web-tab').onclick = () => display(true, 'web');
document.addEventListener('keydown', e => {
  if (e.key === 'Escape' && !$('settings').open && !panel.hidden && mobile.matches) $('dismiss').click();
});
display(false);

const files = $('files');
const code = $('code-view');
let entries = [];
function listFiles() {
  const selected = files.value;
  entries = [...(localFile ? [localFile] : []), ...changes, ...patches, ...snippets];
  files.replaceChildren(...entries.map(({file, kind}, index) => new Option(`${kind} · ${file.split('/').pop()}`, `${kind}:${file}:${index}`)));
  if ([...files.options].some(o => o.value === selected)) files.value = selected;
  files.disabled = !entries.length;
  showCode();
}
function showCode() {
  const item = entries[files.selectedIndex];
  $('copy').disabled = !item;
  $('copy').textContent = 'Copiar';
  $('source').textContent = item?.file ?? 'Sin cambios disponibles. Podés abrir un archivo local en modo lectura.';
  const top = code.scrollTop;
  code.replaceChildren();
  if (!item) return;
  const lines = item.patch.split('\n');
  for (const [i, line] of lines.entries()) {
    const span = document.createElement('span');
    if (item.diff) span.className = line.startsWith('+') ? 'added' : line.startsWith('-') ? 'removed' : line.startsWith('@@') ? 'hunk' : '';
    span.textContent = line + (i < lines.length - 1 ? '\n' : '');
    code.append(span);
  }
  code.scrollTop = top;
}
files.onchange = () => { showCode(); code.scrollTo(0,0); };
$('copy').onclick = async () => {
  try { await navigator.clipboard.writeText(code.textContent); $('copy').textContent = 'Copiado'; }
  catch { $('copy').textContent = 'No se pudo copiar'; }
};
$('choose').onclick = () => $('local-file').click();
$('local-file').onchange = async event => {
  const file = event.target.files[0];
  const current = scope;
  if (!file) return;
  event.target.value = '';
  if (file.size > 1_000_000) { $('source').textContent = 'Elegí un archivo de texto de hasta 1 MB.'; return; }
  const text = await file.text();
  if (scope !== current) return;
  if (text.includes('\0')) { $('source').textContent = 'Elegí un archivo de texto.'; return; }
  localFile = {file:file.name, patch:text, kind:'Local'};
  listFiles();
  files.selectedIndex = 0;
  files.onchange();
};
async function reload() {
  const token = ++generation;
  if (!session) return;
  try {
    const result = await api(`${scope}/changes`);
    if (token !== generation) return;
    changes = result.map(item => ({...item, kind:`+${item.additions} −${item.deletions}`, diff:true}));
    listFiles();
  } catch {
    if (token === generation) $('source').textContent = 'No se pudo actualizar el diff de OpenCode.';
  }
}
$('recheck').onclick = reload;

function address(value) {
  try {
    const url = new URL(value.replace(/^(localhost|127\.0\.0\.1)(?=[:/]|$)/, 'http://$1'));
    if (url.username || url.password || url.origin === location.origin) return;
    if (url.protocol === 'https:' || (url.protocol === 'http:' && ['localhost','127.0.0.1'].includes(url.hostname))) return url.href;
  } catch { /* Show invalid addresses in the toolbar. */ }
}
export function preview(value, external = false) {
  const url = address(value.trim());
  if (!url) return false;
  if (external) { window.open(url, '_blank', 'noopener,noreferrer'); return true; }
  display(true, 'web');
  $('url').value = url;
  $('preview').src = url;
  $('preview').hidden = false;
  $('web-status').textContent = 'Vista independiente. Si el sitio bloquea la vista previa, abrilo con ↗.';
  return true;
}
$('address').onsubmit = e => {
  e.preventDefault();
  if (!preview($('url').value)) $('web-status').textContent = 'Usá una dirección HTTPS o un servidor local distinto de esta app.';
};
$('external').onclick = () => {
  if (!preview($('url').value, true)) $('web-status').textContent = 'Ingresá una dirección válida.';
};

export function syncPanel(nextScope, data, older, request) {
  api = request;
  const changed = scope !== nextScope || session !== data?.id;
  scope = nextScope;
  session = data?.id;
  if (changed) {
    generation++;
    signature = undefined;
    changes = [];
    localFile = null;
    lastVisit = undefined;
    $('follow').checked = false;
    $('preview').removeAttribute('src');
    $('preview').hidden = true;
    $('url').value = '';
    $('web-status').textContent = 'Abrí un enlace del chat o ingresá una dirección.';
  }
  const messages = [...(older?.messages ?? []), ...(data?.messages ?? [])];
  const visits = [...new Set([...(data?.visits ?? []), ...(older?.visits ?? [])].map(address).filter(Boolean))];
  const nextVisit = data?.visits?.map(address).find(Boolean);
  if (nextVisit && nextVisit !== lastVisit && $('follow').checked) preview(nextVisit);
  if (nextVisit) lastVisit = nextVisit;
  const latest = JSON.stringify([data?.edits, visits, messages.map(m => [m.id,m.text.length])]);
  if (latest === signature) return;
  signature = latest;
  patches = [...(data?.edits ?? []), ...(older?.edits ?? [])].map(item => ({...item, kind:'Edición', diff:true}));
  snippets = messages.filter(m => m.type === 'assistant').reverse().flatMap(m =>
    [...m.text.matchAll(/^```([^\n]*)\n([\s\S]*?)^```\s*$/gm)].map(match => ({kind:'Chat', file:match[1] || 'Código', patch:match[2]})));
  listFiles();
  const links = new Set(visits);
  for (const message of messages.reverse()) {
    for (const [raw] of message.text.matchAll(/https?:\/\/[^\s<>)\]`]+/g)) {
      const url = address(raw);
      if (url) links.add(url);
    }
  }
  $('destinations').replaceChildren(...[...links].map(url => {
    const b = document.createElement('button');
    b.textContent = `${visits.includes(url) ? 'Agente' : 'Chat'} · ${url}`;
    b.title = url;
    b.onclick = () => preview(url);
    return b;
  }));
  $('web-tab').textContent = visits.length ? `Navegador (${visits.length})` : 'Navegador';
  $('tools').lastChild.textContent = visits.length ? `Panel · ${visits.length} web` : 'Panel';
  $('tools').title = `Código y navegador · ${patches.length} ediciones · ${visits.length} páginas del agente`;
  if (!panel.hidden && tab === 'code') void reload();
}
