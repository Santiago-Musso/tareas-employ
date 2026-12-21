import { execFile } from 'node:child_process';
import { cpus, totalmem } from 'node:os';
import { promisify } from 'node:util';
import { get } from 'node:http';

const exec = promisify(execFile);
const localPostgresPort = Number(process.env.LOCAL_POSTGRES_PORT ?? 5432);
const dockerPostgresPort = Number(process.env.DOCKER_POSTGRES_PORT ?? 0);
async function run(command, args, timeout = 1800) {
  const { stdout } = await exec(command, args, { timeout, maxBuffer: 128 * 1024 });
  return stdout.trim();
}

function cpuTimes() {
  let total = 0, idle = 0;
  for (const { times } of cpus()) {
    total += Object.values(times).reduce((sum, n) => sum + n, 0);
    idle += times.idle;
  }
  return { total, idle };
}

let lastCPU = cpuTimes();
function macCPU() {
  const before = lastCPU;
  const after = cpuTimes();
  lastCPU = after;
  const elapsed = after.total - before.total;
  return elapsed > 0 ? 100 * (1 - (after.idle - before.idle) / elapsed) : null;
}

async function macMemory() {
  const stats = await run('/usr/bin/vm_stat', []);
  const bytes = Number(stats.match(/page size of (\d+)/)?.[1]);
  const pages = [...stats.matchAll(/^Pages (?:active|wired down|occupied by compressor):\s*(\d+)/gm)];
  if (!bytes || pages.length !== 3) return null;
  return { used: pages.reduce((n, match) => n + Number(match[1]), 0) * bytes, total: totalmem() };
}

const sql = `SELECT count(*) FILTER (WHERE pid <> pg_backend_pid()), current_setting('max_connections')
  FROM pg_stat_activity WHERE backend_type = 'client backend'`;
const pg = ['-X', '-w', '-d', 'postgres', '-Atc', sql];
function connections(line) {
  if (!/^\d+\|\d+$/.test(line)) return null;
  const [used, total] = line.split('|').map(Number);
  return { used, total };
}
async function macDB() {
  const psql = process.env.PSQL_PATH;
  if (!psql) return null;
  return connections(await run(psql, ['-h', '127.0.0.1', '-p', String(localPostgresPort), '-U', 'postgres', ...pg]));
}

const socketPath = process.env.DOCKER_SOCKET;
function dockerGet(path) {
  return new Promise((resolve,reject) => {
    get({ socketPath, path, signal:AbortSignal.timeout(1600) }, response => {
      if (response.statusCode !== 200) { response.resume(); reject(new Error('Docker no disponible')); return; }
      let text = '';
      response.setEncoding('utf8');
      response.on('data', chunk => { text += chunk; });
      response.on('error',reject);
      response.on('end', () => { try { resolve(JSON.parse(text)); } catch (error) { reject(error); } });
    }).on('error',reject);
  });
}

let previous = new Map(), memoryLimit, dbSample;
async function dockerMetrics() {
  if (!socketPath) return null;
  const containers = await dockerGet('/containers/json');
  const postgres = dockerPostgresPort && containers.find(c => c.Ports.some(p => p.PublicPort === dockerPostgresPort && p.PrivatePort === 5432));
  if (!postgres) dbSample = null;
  else if (dbSample?.id !== postgres.Id || Date.now() - dbSample.at > 4800) {
    dbSample = { id:postgres.Id, at:Date.now(), value:run('docker',['--host',`unix://${socketPath}`,'exec',postgres.Id,'sh','-c','exec psql -h /var/run/postgresql -U "${POSTGRES_USER:-postgres}" "$@"','sh',...pg]).then(connections).catch(()=>null) };
  }
  if (!memoryLimit || Date.now() - memoryLimit.at > 60_000) {
    memoryLimit = {at:Date.now(), total:(await dockerGet('/info')).MemTotal};
  }
  const current = new Map();
  let used = 0, cpu = 0, complete = true;
  await Promise.all(containers.map(async ({Id}) => {
    const stats = await dockerGet(`/containers/${Id}/stats?stream=false&one-shot=true`);
    const mem = stats.memory_stats;
    const cache = mem.stats?.total_inactive_file ?? mem.stats?.inactive_file ?? 0;
    used += mem.usage - (cache < mem.usage ? cache : 0);
    const {system_cpu_usage:system,cpu_usage:{total_usage:usage}} = stats.cpu_stats;
    const prior = previous.get(Id);
    current.set(Id,{system,usage});
    // Docker's system counter includes every CPU allocated to the VM.
    if (prior && system > prior.system && usage >= prior.usage) cpu += 100*(usage-prior.usage)/(system-prior.system);
    else complete = false;
  }));
  previous = current;
  return {count:containers.length,db:await dbSample?.value,hasDB:Boolean(postgres),cpu:complete?cpu:null,memory:{used,total:memoryLimit.total}};
}

// Only count processes owned by the foreground agent and its descendants.
// OpenCode's shared service and detached servers cannot be assigned by slot.
async function slotMetrics() {
  if (process.env.HERDR_METRICS_ENABLED !== '1' || process.env.HERDR_ENV !== '1') return {};
  const {result} = JSON.parse(await run('herdr',['agent','list']));
  const agents = result.agents.filter(a => /^slot-\d+$/.test(a.name));
  const available = new Set(agents.filter(a => a.interactive_ready && ['idle','done'].includes(a.agent_status)).map(a => a.name));
  const roots = new Map();
  await Promise.all(agents.map(async agent => {
    const info = await run('herdr',['pane','process-info','--pane',agent.pane_id]).catch(()=>null);
    if (!info) return;
    const processes = JSON.parse(info).result.process_info.foreground_processes;
    for (const p of processes) if (p.name === agent.agent) roots.set(p.pid,agent.name);
  }));
  if (!roots.size) return {};
  const table = await run('/bin/ps',['-axo','pid=,ppid=,%cpu=,rss=']);
  const processes = new Map();
  for (const line of table.split('\n')) {
    const [pid,parent,cpu,rss] = line.trim().split(/\s+/).map(Number);
    if (pid && Number.isFinite(cpu) && Number.isFinite(rss)) processes.set(pid,{parent,cpu,rss});
  }
  const slots = {};
  const owners = new Map();
  const cores = cpus().length;
  for (const [pid,proc] of processes) {
    let ancestor = pid;
    const seen = new Set();
    while (ancestor && !roots.has(ancestor) && !seen.has(ancestor)) {
      seen.add(ancestor);
      ancestor = processes.get(ancestor)?.parent;
    }
    const name = roots.get(ancestor);
    if (!name) continue;
    owners.set(pid,name);
    const slot = slots[name] ??= {cpu:0,bytes:0,mac:0,docker:0,available:available.has(name)};
    slot.cpu += proc.cpu / cores;
    slot.bytes += proc.rss * 1024;
  }
  if (!owners.size) return slots;
  try {
    const sockets = await run('/usr/sbin/lsof',['-nP','-a','-p',[...owners.keys()].join(','),'-iTCP','-sTCP:ESTABLISHED','-Fpn']);
    let slot;
    for (const line of sockets.split('\n')) {
      if (line.startsWith('p')) slot = slots[owners.get(Number(line.slice(1)))];
      const match = line.match(/^n.*->(?:127\.0\.0\.1|\[::1\]):(\d+)$/);
      if (!slot || !match) continue;
      const port = Number(match[1]);
      if (port === localPostgresPort) slot.mac++;
      if (port === dockerPostgresPort) slot.docker++;
    }
  } catch (error) {
    // lsof exits 1 with empty output when no sockets match.
    if (error.code !== 1 || error.stderr || error.stdout) {
      for (const slot of Object.values(slots)) slot.mac = slot.docker = null;
    }
  }
  return slots;
}

const readers = new Set();
let latest = {}, timers = [];
function send(response) {
  if (!response.write(`data: ${JSON.stringify(latest)}\n\n`)) response.end();
}
function track(key, read, interval) {
  let busy = false;
  const snapshot = latest;
  async function tick() {
    if (busy) return;
    busy = true;
    try { snapshot[key] = await read(); } catch { snapshot[key] = null; }
    busy = false;
    if (snapshot !== latest) return;
    snapshot.at = Date.now();
    for (const reader of readers) send(reader);
  }
  void tick();
  timers.push(setInterval(tick,interval));
}
export function streamResources(response) {
  response.writeHead(200, {'Content-Type':'text/event-stream'});
  readers.add(response);
  response.on('close', () => {
    readers.delete(response);
    if (readers.size) return;
    timers.forEach(clearInterval);
    timers = [];
    latest = {};
    previous.clear();
    lastCPU = cpuTimes();
  });
  if (readers.size > 1) return send(response);
  track('mac',async () => ({cpu:macCPU(),memory:await macMemory().catch(()=>null)}),1000);
  track('docker',dockerMetrics,2000);
  track('db',macDB,5000);
  track('slots',slotMetrics,5000);
}
