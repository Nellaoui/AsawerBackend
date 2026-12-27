export {};

const http = require('http');
const { Server } = require('../node_modules/socket.io');
const { createProxy } = require('../proxy');

const listen = (server: any): Promise<number> => new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));

test('the old address passes requests and live connections on to the new server', async () => {
  process.env.PROXY_KEY = 'shared';
  const seen: any[] = [];
  const target = http.createServer((req: any, res: any) => {
    const parts: any[] = [];
    req.on('data', (part: any) => parts.push(part)).on('end', () => {
      seen.push({ method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(parts).toString() });
      res.writeHead(409, { 'content-type': 'application/json', 'x-kept': 'yes' });
      res.end('{"message":"no"}');
    });
  });
  const io = new Server(target);
  const targetPort = await listen(target);
  const proxy = createProxy(`http://127.0.0.1:${targetPort}`);
  const port = await listen(proxy);

  const answer = await fetch(`http://127.0.0.1:${port}/api/orders?a=1`, {
    method: 'POST', headers: { authorization: 'Bearer t', 'cf-connecting-ip': '1.2.3.4', 'x-asawer-proxy': 'guess' }, body: '{"é":1}'
  });
  expect([answer.status, answer.headers.get('x-kept'), await answer.json()]).toEqual([409, 'yes', { message: 'no' }]);
  expect(seen[0]).toMatchObject({ method: 'POST', url: '/api/orders?a=1', body: '{"é":1}' });
  expect(seen[0].headers).toMatchObject({ authorization: 'Bearer t', 'cf-connecting-ip': '1.2.3.4', 'x-asawer-proxy': 'shared', host: `127.0.0.1:${targetPort}` });

  const upgraded: any = await new Promise((resolve, reject) => {
    const request = http.request({ port, host: '127.0.0.1', path: '/socket.io/?EIO=4&transport=websocket', headers: { connection: 'Upgrade', upgrade: 'websocket', 'sec-websocket-version': 13, 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==' } });
    request.on('upgrade', (response: any, socket: any, head: any) => {
      const done = (data: any) => { socket.destroy(); resolve({ status: response.statusCode, data: String(data) }); };
      if (head.length) done(head); else socket.once('data', done);
    });
    request.on('error', reject).end();
  });
  expect(upgraded.status).toBe(101);
  expect(upgraded.data).toContain('"sid"');

  await new Promise(resolve => io.close(resolve));
  target.closeAllConnections();
  const down = await fetch(`http://127.0.0.1:${port}/api/health`);
  expect(down.status).toBe(502);
  proxy.closeAllConnections();
  await new Promise(resolve => proxy.close(resolve));
  delete process.env.PROXY_KEY;
});
