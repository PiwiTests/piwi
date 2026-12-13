// What each worker costs the machine, sampled once a second: the CPU and memory of the worker's Node process and of
// each process of its browser. Chromium counts the CPU seconds of its own processes (DevTools'
// `SystemInfo.getProcessInfo`), the system counts Firefox's (on Linux), the worker reports its own, and the system
// gives each process's memory.
import { execFile } from 'node:child_process';
import { readdir, readFile } from 'node:fs/promises';

/** How memory is measured on this system, for the window to say. */
export const MEMORY_MEASURE =
  process.platform === 'linux'
    ? 'Memory is PSS: what each process holds alone, and its share of what it shares with others.'
    : 'Memory is resident memory: memory several processes share counts once for each.';

/** Each process's memory in bytes, by process id; a process that is gone is left out. */
export async function memoryOf(pids) {
  const memory = new Map();
  if (!pids.length) return memory;
  if (process.platform === 'linux') {
    await Promise.all(
      pids.map(async (pid) => {
        const text = await readFile(`/proc/${pid}/smaps_rollup`, 'utf8')
          .catch(() => readFile(`/proc/${pid}/status`, 'utf8'))
          .catch(() => '');
        const kilobytes = /^(?:Pss|VmRSS):\s+(\d+) kB/m.exec(text)?.[1];
        if (kilobytes) memory.set(pid, Number(kilobytes) * 1024);
      }),
    );
  } else if (process.platform === 'win32') {
    // "Image","PID","Session Name","Session#","Mem Usage": the memory in KB, its separators those of the system's locale.
    const out = await run('tasklist', ['/fo', 'csv', '/nh']);
    const wanted = new Set(pids);
    for (const line of out.split(/\r?\n/)) {
      const cells = line.split('","');
      const pid = Number(cells[1]);
      if (wanted.has(pid)) memory.set(pid, Number(cells[4]?.replace(/\D/g, '') || 0) * 1024);
    }
  } else {
    const out = await run('ps', ['-o', 'pid=,rss=', '-p', pids.join(',')]);
    for (const line of out.trim().split('\n')) {
      const [pid, kilobytes] = line.trim().split(/\s+/).map(Number);
      if (pid && kilobytes >= 0) memory.set(pid, kilobytes * 1024);
    }
  }
  return memory;
}

/** A process's parent and CPU time in seconds, from Linux's `/proc/<pid>/stat`; null once it has exited. */
async function statOf(pid) {
  const text = await readFile(`/proc/${pid}/stat`, 'utf8').catch(() => '');
  if (!text) return null;
  // The fields after the name, from the state on: the parent is the 2nd, utime and stime the 12th and 13th, in clock
  // ticks of 1/100 s.
  const fields = text.slice(text.lastIndexOf(')') + 2).split(' ');
  return { pid, ppid: Number(fields[1]), cpuTime: (Number(fields[11]) + Number(fields[12])) / 100 };
}

/** The processes a process started, from every process's parent on Linux. */
async function childrenOf(parent) {
  const names = await readdir('/proc').catch(() => []);
  const stats = await Promise.all(names.filter((name) => /^\d+$/.test(name)).map((name) => statOf(Number(name))));
  return stats.filter((stat) => stat?.ppid === parent).map((stat) => stat.pid);
}

/** Firefox's processes as Chromium types its own, by the last word of each one's command line. */
const FIREFOX_TYPES = { tab: 'renderer', gpu: 'GPU' };

/**
 * The Firefox a worker launched and every process under it, each with its id, its type and the CPU seconds it has
 * used, as Chromium lists its own; null where the system is not Linux, the one that tells them here.
 */
export async function firefoxProcesses(worker) {
  if (process.platform !== 'linux' || !worker) return null;
  const names = await readdir('/proc').catch(() => []);
  const stats = await Promise.all(names.filter((name) => /^\d+$/.test(name)).map((name) => statOf(Number(name))));
  // A process Firefox's fork server started writes its command line as one string, its words split by spaces.
  const words = async (pid) =>
    (await readFile(`/proc/${pid}/cmdline`, 'utf8').catch(() => '')).split(/[\0 ]/).filter(Boolean);
  const found = [];
  const under = async (parent, top) => {
    for (const stat of stats) {
      if (stat?.ppid !== parent) continue;
      const command = await words(stat.pid);
      if (top && !command.includes('-juggler-pipe')) continue;
      found.push({
        id: stat.pid,
        type: top ? 'browser' : (FIREFOX_TYPES[command.at(-1)] ?? 'other'),
        cpuTime: stat.cpuTime,
      });
      await under(stat.pid, false);
    }
  };
  await under(worker, true);
  return found;
}

function run(command, args) {
  return new Promise((resolve) => execFile(command, args, { windowsHide: true }, (_, stdout) => resolve(stdout ?? '')));
}

/** A worker that has not reported its CPU for this long has stopped, as has one whose process is gone. */
const STALE_MS = 3000;
/** The parts of a worker the window shows, by the type Chromium gives each of its processes. */
const PARTS = { browser: 'Browser', renderer: 'Pages', GPU: 'GPU' };

/**
 * One lane's usage between two samples: CPU in percent of one core, memory in bytes, in total and by part (the
 * worker's Node process, the browser process, the pages' renderers, the GPU process, Chromium's other services).
 */
export function laneUsage() {
  // On Linux, the processes the browser started that Chromium does not list (its zygotes, which start the renderers),
  // found once: they start with the browser and last as long as it does.
  let unlisted = null;
  let seen = new Map();
  // The worker registers its lane before it launches the browser: the first interval starts there.
  let sampledAt = Date.now();
  let reports = [];
  return {
    /** The worker's own count: its process id and the CPU it has used, in microseconds. */
    report(pid, micros, at) {
      if (reports[0]?.pid !== pid) reports = [];
      reports = [...reports.slice(-1), { pid, micros, at }];
    },
    /**
     * The browser's processes as Chromium lists them (null when the browser is not reachable), with on Linux the ones
     * it does not list, each with its CPU time in seconds.
     */
    async processes(listed) {
      const browser = listed?.find((entry) => entry.type === 'browser');
      if (process.platform !== 'linux' || !browser) return listed ?? null;
      if (unlisted?.browser !== browser.id) unlisted = { browser: browser.id, pids: childrenOf(browser.id) };
      const known = new Set(listed.map((entry) => entry.id));
      const pids = (await unlisted.pids).filter((pid) => !known.has(pid));
      const stats = await Promise.all(pids.map(statOf));
      return [...listed, ...stats.filter(Boolean).map(({ pid, cpuTime }) => ({ id: pid, type: 'unlisted', cpuTime }))];
    },
    /** The worker's process id, once it has reported. */
    get pid() {
      return reports.at(-1)?.pid ?? null;
    },
    /**
     * The usage since the last sample, from the browser's processes (null when it has none) and their memory; null
     * when the lane has nothing to measure (its worker stopped reporting, its browser is gone).
     */
    sample(processes, memory, at) {
      const parts = new Map();
      const add = (name, cpu, bytes) => {
        const part = parts.get(name) ?? { name, cpu: 0, memory: 0, count: 0 };
        parts.set(name, { name, cpu: part.cpu + cpu, memory: part.memory + bytes, count: part.count + 1 });
      };
      const last = reports.at(-1);
      if (!last || at - last.at > STALE_MS || !memory.has(last.pid)) reports = [];
      const now = reports.at(-1);
      const before = reports.length > 1 ? reports[0] : null;
      const workerCpu = before && now.at > before.at ? (now.micros - before.micros) / 10 / (now.at - before.at) : 0;
      if (now) add('Worker (Node)', workerCpu, memory.get(now.pid) ?? 0);
      const interval = (at - sampledAt) / 1000;
      const next = new Map();
      for (const { id, type, cpuTime } of processes ?? []) {
        next.set(id, cpuTime);
        // A process first seen started since the last sample: all its CPU time is from this interval.
        const cpu = interval ? (100 * (cpuTime - (seen.get(id) ?? 0))) / interval : 0;
        add(PARTS[type] ?? 'Other', Math.max(0, cpu), memory.get(id) ?? 0);
      }
      // A browser not reachable yet keeps its interval open: its first list counts from the registration.
      if (processes) {
        seen = next;
        sampledAt = at;
      }
      const list = [...parts.values()];
      if (!list.length) return null;
      return {
        cpu: list.reduce((sum, part) => sum + part.cpu, 0),
        memory: list.reduce((sum, part) => sum + part.memory, 0),
        parts: list,
      };
    },
  };
}
