// One timeout at a time: no overlapping polls, and stop() cannot be undone by
// an already-running request. Delays are measured after each completed check.
function createStreamPollScheduler({ poll, sessionId, offlineDelayMs = 300000,
  setTimer = setTimeout, clearTimer = clearTimeout, onError = console.error }) {
  let timer = null, running = false, generation = 0, lastSession = null;
  function schedule(delay, token) {
    timer = setTimer(async () => {
      if (!running || token !== generation) return;
      timer = null;
      try {
        const result = await poll();
        if (!running || token !== generation) return;
        if (result === false) { schedule(offlineDelayMs, token); return; }
        const current = sessionId();
        let delay;
        if (current == null) {
          lastSession = null; delay = offlineDelayMs;
        } else if (current !== lastSession) {
          lastSession = current; delay = 15 * 60000;
        } else {
          delay = 30 * 60000;
        }
        schedule(delay, token);
      } catch (error) {
        onError(error);
        if (running && token === generation) schedule(offlineDelayMs, token);
      }
    }, delay);
    timer?.unref?.();
  }
  return {
    start() {
      this.stop(); running = true;
      // Recovered live alerts get their first refresh after five minutes,
      // followed by fifteen minutes and then thirty like newly posted alerts.
      lastSession = null;
      schedule(offlineDelayMs, generation);
    },
    stop() { running = false; generation++; if (timer) clearTimer(timer); timer = null; },
  };
}
module.exports = { createStreamPollScheduler };
