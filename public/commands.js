const $ = id => document.getElementById(id);
const input = $('prompt');
const menu = $('suggestions');
const local = [
  ['plugin-kit','Ver catálogo y administrar plugins globales'],
  ['skills','Elegir una habilidad para el próximo mensaje'],
  ['compact','Poner un resumen de la sesión en cola'],
  ['models','Elegir modelo de la sesión'],
  ['diff','Ver cambios de la sesión'],
  ['help','Cómo usar comandos y habilidades'],
];

export function commandPicker({api, recipient, button, element, attach, submit, feedback}) {
  let generation = 0, current, choices = [], selected = -1, cache;
  function close() {
    generation++;
    current = undefined;
    choices = [];
    selected = -1;
    menu.hidden = true;
    menu.replaceChildren();
    $('commands').setAttribute('aria-expanded','false');
    $('skills').setAttribute('aria-expanded','false');
  }
  function token() {
    if (input.selectionStart !== input.selectionEnd) return;
    const text = input.value.slice(0,input.selectionStart);
    const match = /^\s*(\/[^\s]*)$/.exec(text) ?? /(?:^|\s)(@[^\s@]*)$/.exec(text);
    if (match && !/^\S/.test(input.value.slice(input.selectionStart))) return match[1];
  }
  async function load(target) {
    if (!cache || cache.key !== target.key || Date.now() > cache.until) {
      const value = api(`${target.path}/catalog`,{sessionID:target.sessionID});
      cache = {key:target.key, until:Date.now()+15000, value};
      value.catch(() => { if (cache?.value === value) cache = undefined; });
    }
    return cache.value;
  }
  function highlight(i) {
    choices[selected]?.removeAttribute('aria-current');
    selected = i;
    choices[i]?.setAttribute('aria-current','true');
    choices[i]?.scrollIntoView({block:'nearest'});
  }
  async function open(query = token()) {
    close();
    const target = recipient();
    if (!query || !target || input.readOnly || input.disabled) return;
    const seq = generation;
    const skills = query.startsWith('@');
    const filter = query.slice(1).toLowerCase();
    const end = input.selectionStart;
    const start = token()?.startsWith(query[0]) ? end-token().length : end;
    current = {query,key:target.key};
    menu.hidden = false;
    $(skills?'skills':'commands').setAttribute('aria-expanded','true');
    menu.append(element('small','Consultando la sesión…'));
    const result = await load(target).catch(() => ({}));
    if (seq !== generation || target.key !== recipient()?.key) return;
    const items = skills ? result.skills : result.commands;
    menu.replaceChildren(element('small',`${skills?'Habilidades':'Comandos'} · ${target.label} · ↑ ↓ elegir · Esc cerrar`));
    if (!items) menu.append(element('small','Catálogo no disponible. Volvé a abrir el menú para reintentar.'));
    function row(name, description, enabled, native = false) {
      if (!name.toLowerCase().includes(filter)) return;
      const label = `${query[0]}${name}`;
      const entry = button(label, () => {
        if (seq !== generation || target.key !== recipient()?.key || input.readOnly) return;
        close();
        input.focus();
        if (skills) {
          if (start !== end) input.setRangeText('',start,end,'end');
          attach(name,result.binding,target.key);
        } else {
          if (input.value.trim() && (!input.value.trim().startsWith('/') || /\s/.test(input.value.trim()))) {
            return feedback('notice','Conservamos tu borrador. Usá el comando en un mensaje aparte.');
          }
          input.value = label;
          input.dispatchEvent(new Event('input'));
          close();
          if (name !== 'compact') submit();
          else feedback('notice',`Enter para compactar · ${target.label}`);
        }
      });
      entry.disabled = !enabled;
      entry.append(element('small',description));
      menu.append(entry);
      if (enabled) choices.push(entry);
      if (native) entry.title = 'OpenCode no informa qué ejecuta este comando.';
    }
    if (skills) {
      for (const skill of items ?? []) row(skill.id,skill.description,true);
    } else {
      for (const [name,description] of local) {
        const blocked = ['compact','models','diff'].includes(name) && !target.directActions;
        row(name, blocked ? 'Abrí la sesión directa para usar esta acción.' : `PWA · ${description}`, !blocked);
      }
      for (const command of items ?? []) {
        if (command.name !== 'plugin-kit') row(command.name,`Solo en OpenCode · ${command.description || 'Ejecución no verificable'}`,false,true);
      }
      for (const name of ['connect','reload','new']) {
        if (!items?.some(c => c.name === name)) row(name,'Solo Desktop / TUI',false);
      }
    }
    if (!menu.querySelector('button')) menu.append(element('small','Sin coincidencias'));
    menu.scrollTop = 0;
  }
  function keydown(event) {
    if (!current || event.isComposing || event.shiftKey || event.metaKey || event.ctrlKey || event.altKey) return false;
    if (event.key === 'Escape') close();
    else if (choices.length && ['ArrowUp','ArrowDown'].includes(event.key)) {
      const delta = event.key === 'ArrowUp' ? -1 : 1;
      highlight(selected < 0 ? (delta < 0 ? choices.length-1 : 0) : (selected+delta+choices.length)%choices.length);
    } else if (choices.length && (event.key === 'Tab' || (selected >= 0 && event.key === 'Enter'))) {
      if (!event.repeat) choices[Math.max(selected,0)].click();
    } else return false;
    event.preventDefault();
    return true;
  }
  $('commands').onclick = () => {input.focus(); void open('/');};
  $('skills').onclick = () => {input.focus(); void open('@');};
  input.addEventListener('input', () => void open());
  input.addEventListener('click', () => void open());
  document.addEventListener('pointerdown',e => {if (!e.target.closest('#composer')) close();});
  return {close, keydown, open, load, sync() {if (current && current.key !== recipient()?.key) close();},
    refresh() {cache = undefined; if (current) void open(current.query);}};
}
