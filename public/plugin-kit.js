const $ = id => document.getElementById(id);
const labels = {install:'Instalar',remove:'Quitar',update:'Actualizar marketplace'};

export function pluginPanel({api,recipient,element,button,refresh}) {
  const dialog = $('plugins');
  const reload = $('reload-plugins');
  const status = $('plugins-status');
  const results = $('plugins-results');
  let busy = false;

  async function request(action, message, render) {
    if (busy) return;
    busy = reload.disabled = true;
    results.replaceChildren();
    status.textContent = message;
    try {
      const result = await action();
      if (dialog.open) render(result);
    } catch (error) {
      status.textContent = error instanceof TypeError ? 'Conexión interrumpida. Volvé a consultar antes de repetir una operación.' : error.message;
    } finally { busy = reload.disabled = false; }
  }

  function step(target, name, body) {
    if (recipient()?.key !== target.key) {
      results.replaceChildren();
      status.textContent = 'La sesión cambió. Volvé a consultar.';
      return;
    }
    void request(() => api(`${target.path}/plugins/${name}`,{sessionID:target.sessionID,...body}),
      name === 'prepare' ? 'Verificando el catálogo…' : 'Verificando permisos y resultado…', result => {
        if (result.ok) {
          refresh();
          show(result.inventory,'Cambio verificado. Para activarlo en sesiones abiertas, usá /reload en OpenCode. ');
          return;
        }
        const {operation, target:object, affected, token, approval} = result;
        const label = `${labels[operation]} ${object}`;
        status.textContent = `${label} · Global para tu usuario · Se aplican los permisos de la sesión: ${target.label}`;
        const details = operation === 'update'
          ? `Se descargará el marketplace y se actualizarán TODOS sus plugins instalados al ejecutar. Puede haber cambios parciales. Instalados ahora: ${affected.join(', ') || 'ninguno'}.`
          : operation === 'install' ? 'Se instalará la versión guardada en el catálogo al ejecutar. Puede agregar código, herramientas y habilidades a tus sesiones.'
            : 'Se quitará la instalación global de este plugin.';
        results.append(element('p',details));
        if (approval) results.append(element('p',`OpenCode pide permiso (${approval}) para esta operación. Si cerrás el panel, rechazá el permiso pendiente en la sesión antes de volver a intentarlo.`));
        results.append(button(approval ? 'Permitir una vez y continuar' : `Confirmar: ${label}`,
          () => step(target,approval ? 'approve' : 'confirm',{token}),'primary'), button(approval ? 'Volver sin autorizar' : 'Cancelar',approval ? () => dialog.close() : load,'secondary'));
        dialog.scrollTop = 0;
        results.lastChild.focus();
      });
  }

  function show({version,plugins,marketplaces,revision,enabled},prefix = '') {
    const target = recipient();
    const installed = plugins.filter(p => p.installed);
    status.textContent = `${prefix}plugin-kit ${version} · Instalados: ${installed.length} · En el catálogo: ${plugins.length}`;
    const canChange = enabled && target?.directActions && $('connection').classList.contains('online');
    if (!canChange) results.append(element('p',enabled ? 'Solo lectura. Abrí una conversación directa conectada para hacer cambios.' : 'Solo lectura. Los cambios requieren plugin-kit 1.23.0, catálogo válido y autorización en el servidor.','quiet'));
    function entry(operation, object, warning = false) {
      const row = element('li',`${object}${warning ? ' · Revisá en la terminal' : ''}`);
      const change = button(operation === 'update' ? 'Actualizar todos sus plugins' : labels[operation], () => step(target,'prepare',{operation,target:object,revision}),'secondary');
      change.disabled = !canChange || (warning && operation === 'install');
      row.append(change);
      return row;
    }
    function list(rows) {
      const ul = element('ul');
      ul.append(...rows.map(p => entry(p.installed?'remove':'install',`${p.name}@${p.marketplace}`,p.warning)));
      return ul;
    }
    results.append(list(installed));
    const markets = element('ul');
    markets.append(...marketplaces.map(m => entry('update',m)));
    results.append(markets);
    const available = plugins.filter(p => !p.installed);
    if (available.length) {
      const catalog = element('details');
      catalog.append(element('summary',`Catálogo · ${available.length} sin instalar`),list(available));
      results.append(catalog);
    }
  }
  function load() { void request(() => api('plugins/inventory',{}),'Leyendo el catálogo local…',show); }
  function open() { dialog.showModal(); load(); }
  $('open-plugins').onclick = open;
  reload.onclick = load;
  dialog.addEventListener('close',() => results.replaceChildren());
  return open;
}
