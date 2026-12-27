const fs = require('fs');
const os = require('os');

const readText = (file) => {
  try {
    return fs.readFileSync(file, 'utf8').trim();
  } catch {
    return '';
  }
};

// "0-2,5" -> [0, 1, 2, 5]
function parseCpuList(text) {
  const cpus = new Set();
  for (const part of text.split(',')) {
    const range = /^\s*(\d+)(?:-(\d+))?\s*$/.exec(part);
    if (!range) continue;
    for (let cpu = Number(range[1]); cpu <= Number(range[2] ?? range[1]); cpu++) cpus.add(cpu);
  }
  return [...cpus].sort((a, b) => a - b);
}

// What `docker run --cpus` sets: CPU time per period, for cgroup v2 and v1. Null when unlimited.
function readCpuQuota(read) {
  const [quota, period] = read('/sys/fs/cgroup/cpu.max').split(/\s+/).map(Number);
  if (quota > 0 && period > 0) return quota / period;
  const oldQuota = Number(read('/sys/fs/cgroup/cpu/cpu.cfs_quota_us'));
  const oldPeriod = Number(read('/sys/fs/cgroup/cpu/cpu.cfs_period_us'));
  return oldQuota > 0 && oldPeriod > 0 ? oldQuota / oldPeriod : null;
}

// Returns { cpus, capacity }: the IDs this process may use, or null where they are unknown, and
// how many threads can run at full speed. Containers can have fewer CPUs, with any IDs, or only a
// share of the CPU time.
function availableCpus({ read = readText, parallelism = os.availableParallelism() } = {}) {
  const allowed = /^Cpus_allowed_list:\s*(.+)$/m.exec(read('/proc/self/status'));
  const cpus = allowed ? parseCpuList(allowed[1]) : [];
  const count = cpus.length || parallelism;
  const quota = readCpuQuota(read);
  return {
    cpus: cpus.length ? cpus : null,
    capacity: Math.max(1, Math.min(count, quota === null ? count : Math.floor(quota)))
  };
}

// Fits the requested workers and threads into the available CPUs and gives every worker its own.
// Returns { workers, threads, cpuSets, limited }; a CPU set is null when it is not to be pinned.
function allocateCpus({ workers, threads, affinity = true }, { cpus, capacity }) {
  const fittingThreads = Math.min(threads, capacity);
  const fittingWorkers = Math.min(workers, Math.floor(capacity / fittingThreads));
  const cpuSets = Array.from({ length: fittingWorkers }, (_, i) => {
    if (!affinity || !cpus) return null;
    // From the end, because other work tends to run on the first CPUs.
    const end = cpus.length - i * fittingThreads;
    return cpus.slice(end - fittingThreads, end);
  });
  return {
    workers: fittingWorkers,
    threads: fittingThreads,
    cpuSets,
    limited: fittingWorkers < workers || fittingThreads < threads
  };
}

module.exports = { allocateCpus, availableCpus, parseCpuList };
