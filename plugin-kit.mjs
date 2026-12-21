import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';
import { binding, checkSession, permissionSource, RequestError } from './commands.mjs';

const exec = promisify(execFile);
const label = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/.test(value);
const sha = value => typeof value === 'string' && /^[a-f0-9]{40,64}$/.test(value);
const stale = () => new RequestError(409, 'Cambió el catálogo, la sesión o la confirmación. Volvé a consultar antes de continuar.');
const denied = () => new RequestError(403, 'OpenCode no autorizó la operación. Revisá los permisos de la sesión.');
const unknown = () => new RequestError(502, 'No se confirmó el resultado. Consultá el catálogo y la terminal antes de repetir la operación.');

// The server owns the executable and all arguments. Never use a shell, a version manager or a model tool.
export function pluginKit(binary, writable, run = exec) {
  const { HOME, XDG_CONFIG_HOME, XDG_DATA_HOME, XDG_CACHE_HOME, XDG_STATE_HOME } = process.env;
  const env = { HOME, XDG_CONFIG_HOME, XDG_DATA_HOME, XDG_CACHE_HOME, XDG_STATE_HOME, PATH:'/usr/bin:/bin' };
  const config = XDG_CONFIG_HOME || join(homedir(), '.config');
  const shim = join(config, 'opencode', 'plugins', 'plugin-kit.ts');
  const directories = [config, XDG_DATA_HOME || join(homedir(),'.local','share'), XDG_CACHE_HOME || join(homedir(),'.cache'),
    XDG_STATE_HOME || join(homedir(),'.local','state')];
  const boundaries = [join(homedir(),'*'),join(config,'opencode','*'),...directories.map(path => join(path,'plugin-kit','*'))];
  const options = { cwd:homedir(), timeout:4000, maxBuffer:2 * 1024 ** 2, env:{...env, PLUGIN_KIT_OFFLINE:'1'} };
  async function read(group, action) {
    const {stdout} = await run(binary, ['--json',group,action], options);
    return JSON.parse(stdout);
  }

  async function snapshot() {
    if (!binary || !isAbsolute(binary)) throw new RequestError(503, 'Configurá la ruta absoluta de plugin-kit en el servidor.');
    try {
      const [release, catalog, markets] = await Promise.all([
        read('self','version'), read('plugin','list'), read('marketplace','list').catch(() => null),
      ]);
      if (release?.program !== 'plugin-kit' || typeof release.version !== 'string' || !/^\d{1,8}\.\d{1,8}\.\d{1,8}$/.test(release.version) || !Array.isArray(catalog)) throw new Error();
      const plugins = catalog.filter(p => label(p?.name) && label(p.marketplace)).map(({name,marketplace,installed,invalid}) => ({
        name, marketplace, installed:Boolean(installed), warning:Boolean(invalid || installed?.lastError || markets?.[marketplace]?.lastError || !sha(markets?.[marketplace]?.lastSha)),
      }));
      const marketplaces = Object.keys(markets ?? {}).filter(label);
      const complete = markets && !Array.isArray(markets) && marketplaces.length === Object.keys(markets).length &&
        plugins.length === catalog.length && new Set(plugins.map(p => `${p.name}@${p.marketplace}`)).size === plugins.length &&
        catalog.every(p => marketplaces.includes(p.marketplace) && (p.installed === null || sha(p.installed?.activeSha)));
      const enabled = Boolean(writable && complete && directories.every(isAbsolute) && release.version === '1.23.0');
      const revision = createHash('sha256').update(JSON.stringify([release.version, catalog, markets])).digest('hex');
      return {inventory:{version:release.version, plugins, marketplaces, enabled, revision}, catalog, markets};
    } catch (error) {
      if (error.code === 'ENOENT') throw new RequestError(503, 'No se encontró plugin-kit. Revisá la instalación en la terminal.');
      throw new RequestError(503, 'No se pudo leer el catálogo local de plugin-kit. Volvé a intentar o revisalo en la terminal.');
    }
  }

  function plan(state, operation, target) {
    if (!state.inventory.enabled) throw denied();
    if (operation === 'update' && label(target) && state.inventory.marketplaces.includes(target)) {
      const affected = state.catalog.filter(p => p.marketplace === target && p.installed).map(p => p.name);
      return {args:['marketplace','update',target], affected};
    }
    const plugin = state.catalog.find(p => `${p.name}@${p.marketplace}` === target);
    if (!plugin || !['install','remove'].includes(operation) || Boolean(plugin.installed) !== (operation === 'remove')) throw stale();
    const market = state.markets[plugin.marketplace];
    if (operation === 'install' && (plugin.invalid || !sha(market?.lastSha) || market.lastError)) throw stale();
    return {args:['plugin',operation,target], affected:[]};
  }

  async function authorizeLocation(client, session) {
    if (!writable) throw denied();
    const query = {location:session.location};
    const [plugins, commands] = await Promise.all([client.plugin.list(query), client.command.list(query)]);
    if (!commands.data.some(c => c.name === 'plugin-kit') || !plugins.data.some(p => p.id === 'plugin-kit' &&
        p.source?.type === 'local' && p.source.path === shim && p.features?.server === true && p.state?.status === 'active')) throw denied();
  }

  // At most one pending change on this machine. A new preview invalidates any older preview.
  let pending, busy = false;
  function issue(change, permission) {
    const token = randomUUID();
    pending = {...change, token, permission};
    return {token, operation:change.operation, target:change.target, affected:change.affected, approval:permission?.action};
  }

  async function change(client, resolveSession, step, body) {
    if (busy) throw new RequestError(409, 'Ya hay una operación en curso.');
    busy = true;
    try {
      const session = await resolveSession();
      checkSession(session, body);
      const scope = binding(session);
      if (step === 'prepare') {
        const {operation,target,revision} = body;
        if (Object.keys(body).some(k => !['operation','target','revision','sessionID'].includes(k))) throw stale();
        await authorizeLocation(client, session);
        const requests = await client.permission.list({sessionID:session.id});
        if (requests.some(p => p.metadata?.source === permissionSource && p.action !== 'skill')) {
          throw new RequestError(409,'Revisá el permiso pendiente de Plugin Kit en la sesión antes de continuar.');
        }
        const state = await snapshot();
        if (state.inventory.revision !== revision) throw stale();
        const {args,affected} = plan(state,operation,target);
        return issue({operation,target,revision,args,affected,scope,expires:Date.now()+90000, index:0});
      }
      const ticket = pending;
      if (!ticket || ticket.token !== body.token || ticket.scope !== scope || ticket.expires <= Date.now() ||
          step !== (ticket.permission ? 'approve' : 'confirm') || Object.keys(body).some(k => !['token','sessionID'].includes(k))) throw stale();
      pending = undefined;
      const {operation,target,args,revision} = ticket;
      await authorizeLocation(client,session);
      const before = await snapshot();
      if (before.inventory.revision !== revision) throw stale();
      plan(before,operation,target);
      const checks = [
        ['plugin_kit', [args.join(' ')]],
        ['external_directory', boundaries],
        ['shell', [`plugin-kit ${args.join(' ')}`, `${binary} ${args.join(' ')}`]],
      ];
      const sessionID = session.id;
      for (;ticket.index < checks.length; ticket.index++) {
        const [action,resources] = checks[ticket.index];
        if (ticket.permission) {
          const requestID = ticket.permission.id;
          const req = await client.permission.get({sessionID,requestID}).catch(() => {throw stale();});
          if (req.id !== requestID || req.sessionID !== sessionID || req.action !== action || JSON.stringify(req.resources) !== JSON.stringify(resources)) throw denied();
          await client.permission.reply({sessionID,requestID,decision:'once'});
          ticket.permission = undefined;
        } else {
          const result = await client.permission.create({sessionID,agent:session.agent,action,resources,save:[],metadata:{source:permissionSource}});
          if (result.effect === 'ask' && result.id) return issue(ticket,{id:result.id,action});
          if (result.effect !== 'allow') throw denied();
        }
      }
      const current = await resolveSession();
      checkSession(current,{sessionID,binding:scope});
      if ((await snapshot()).inventory.revision !== revision || ticket.expires <= Date.now()) throw stale();
      try {
        const changeEnv = operation === 'update' ? {...env, SSH_AUTH_SOCK:process.env.SSH_AUTH_SOCK} : options.env;
        await run(binary,args,{...options, timeout:60000, env:{...changeEnv, GIT_TERMINAL_PROMPT:'0'}});
        const after = await snapshot();
        const plugin = after.catalog.find(p => `${p.name}@${p.marketplace}` === target);
        const market = after.markets?.[target];
        if (!after.inventory.enabled || (operation === 'install' && (!plugin?.installed || plugin.installed.lastError ||
            plugin.installed.activeSha !== before.markets[plugin.marketplace].lastSha)) ||
            (operation === 'remove' && plugin?.installed) ||
            (operation === 'update' && (!sha(market?.lastSha) || market.lastError || market.lastCheckedAt === before.markets[target].lastCheckedAt ||
              ticket.affected.some(name => !after.catalog.some(p => p.marketplace === target && p.name === name &&
                p.installed?.activeSha === market.lastSha && !p.installed.lastError))))) throw unknown();
        return {ok:true, inventory:after.inventory};
      } catch { throw unknown(); }
    } finally { busy = false; }
  }
  return {inventory:async () => (await snapshot()).inventory, change};
}
