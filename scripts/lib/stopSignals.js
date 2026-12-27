const EXIT_CODES = { SIGHUP: 129, SIGINT: 130, SIGTERM: 143 };
// npm passes Ctrl+C on to a process that already received it from the terminal.
const REPEAT_MS = 1000;

// Turns termination signals into { stopped, exitCode }, so that the caller can end its child
// processes and keep its results. The first Ctrl+C only sets `stopped`, unless `immediate`; the
// next one and every other signal also call `cancel`, which has to end the running work.
function watchStopSignals({ cancel, immediate = false, onStop = () => {} }) {
  const state = { stopped: false, exitCode: null };
  let firstAt = null;
  const handle = (name) => {
    const isFirst = firstAt === null;
    if (!isFirst && name === 'SIGINT' && performance.now() - firstAt < REPEAT_MS) return;
    firstAt ??= performance.now();
    state.stopped = true;
    state.exitCode ??= EXIT_CODES[name];
    const isGraceful = isFirst && name === 'SIGINT' && !immediate;
    if (isFirst) onStop({ isGraceful });
    if (!isGraceful) cancel();
  };
  const names = Object.keys(EXIT_CODES);
  for (const name of names) process.on(name, handle);
  state.dispose = () => names.forEach((name) => process.off(name, handle));
  return state;
}

module.exports = { watchStopSignals };
