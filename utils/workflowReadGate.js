// Bound memory-heavy workshop reads across all authenticated requests in this process.
// A queued request does not start database work. Never release an active slot
// until its handler has settled, even if the client disconnected.
function createWorkflowReadGate({ maxActive = 2, maxQueued = 48, waitMs = 10000 } = {}) {
  let active = 0;
  const queue = [];
  const busy = res => {
    if (res.destroyed || res.writableEnded) return;
    res.set('Retry-After', '10');
    return res.status(503).json({ code: 'WORKFLOW_BUSY', message: 'Workshop is busy. Please retry shortly.' });
  };
  const disconnected = (req, res) => req.aborted || res.destroyed || res.writableEnded;
  function drain() {
    while (active < maxActive && queue.length) {
      const entry = queue.shift();
      clearTimeout(entry.timer);
      if (disconnected(entry.req, entry.res)) entry.resolve(false);
      else {
        active += 1;
        entry.resolve(true);
      }
    }
  }
  function acquire(req, res) {
    if (disconnected(req, res)) return Promise.resolve(false);
    if (active < maxActive) {
      active += 1;
      return Promise.resolve(true);
    }
    if (queue.length >= maxQueued) {
      busy(res);
      return Promise.resolve(false);
    }
    return new Promise(resolve => {
      const entry = { req, res, resolve };
      entry.timer = setTimeout(() => {
        const index = queue.indexOf(entry);
        if (index === -1) return;
        queue.splice(index, 1);
        busy(res);
        resolve(false);
      }, waitMs);
      queue.push(entry);
    });
  }
  return handler => async (req, res, next) => {
    if (!await acquire(req, res)) return;
    try {
      if (!disconnected(req, res)) return await handler(req, res, next);
    } finally {
      active -= 1;
      drain();
    }
  };
}

module.exports = { createWorkflowReadGate };
