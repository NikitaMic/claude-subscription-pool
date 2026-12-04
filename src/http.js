// An HTTP endpoint for the usage view: GET answers with the pool's snapshot, POST starts a usage check
// and answers at once (202, `checking: true`); poll GET until `checking` is false. Works as a plain
// node:http handler and as Express/Connect middleware. It does no access control of its own: mount it
// behind whatever protects the rest of your app.

/** A `(req, res)` handler that serves `pool.snapshot()` and starts `pool.refresh()` on POST. */
export function usageHandler(pool, { refresh = true } = {}) {
  if (typeof pool?.snapshot !== 'function') throw new TypeError('usageHandler needs a pool');
  return function claudeUsage(req, res) {
    const send = (status, body) => {
      const json = JSON.stringify(body);
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Length': Buffer.byteLength(json) });
      res.end(req.method === 'HEAD' ? undefined : json);
    };
    if (req.method === 'GET' || req.method === 'HEAD') return send(200, pool.snapshot());
    if (req.method === 'POST' && refresh) {
      pool.refresh().catch(() => {});
      return send(202, pool.snapshot());
    }
    res.setHeader('Allow', refresh ? 'GET, HEAD, POST' : 'GET, HEAD');
    return send(405, { error: 'Method not allowed' });
  };
}
