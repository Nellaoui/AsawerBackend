// After the move, phones with an older app still call the old address. With
// PROXY_TO=https://new-address set there, the old server only passes every
// request and live connection on to the new one, and never opens a database.
const http = require('http');
const https = require('https');

const HOP_HEADERS = ['connection', 'keep-alive', 'proxy-connection', 'transfer-encoding', 'upgrade'];

const createProxy = target => {
  const url = new URL(target);
  const client = url.protocol === 'https:' ? https : http;
  const agent = new client.Agent({ keepAlive: true, maxSockets: 200 });
  const options = (req, extra = {}) => {
    const headers = { ...req.headers };
    if (!extra.upgrade) HOP_HEADERS.forEach(name => delete headers[name]);
    return {
      protocol: url.protocol,
      hostname: url.hostname,
      port: url.port,
      method: req.method,
      path: req.url,
      headers: { ...headers, host: url.host, 'x-asawer-proxy': process.env.PROXY_KEY || '' },
      ...(extra.upgrade ? {} : { agent })
    };
  };

  const server = http.createServer((req, res) => {
    const forward = client.request(options(req), answer => {
      const headers = { ...answer.headers };
      HOP_HEADERS.forEach(name => delete headers[name]);
      res.writeHead(answer.statusCode, headers);
      answer.pipe(res);
      answer.on('error', () => res.destroy());
    });
    forward.on('error', error => {
      console.error('Could not reach the new server:', error.message);
      if (res.headersSent) return res.destroy();
      res.writeHead(502, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ message: 'The server is restarting. Please try again in a moment.' }));
    });
    res.on('close', () => { if (!res.writableEnded) forward.destroy(); });
    req.pipe(forward);
  });

  server.on('upgrade', (req, socket, head) => {
    const forward = client.request(options(req, { upgrade: true }));
    const close = () => { socket.destroy(); forward.destroy(); };
    forward.on('upgrade', (answer, upstream, upstreamHead) => {
      const lines = Object.entries(answer.headers).map(([name, value]) => `${name}: ${value}`);
      socket.write(`HTTP/1.1 101 Switching Protocols\r\n${lines.join('\r\n')}\r\n\r\n`);
      if (upstreamHead.length) socket.write(upstreamHead);
      if (head.length) upstream.write(head);
      socket.pipe(upstream).pipe(socket);
      upstream.on('error', close);
      upstream.on('close', close);
      socket.on('close', () => upstream.destroy());
    });
    forward.on('response', close);
    forward.on('error', close);
    socket.on('error', close);
    forward.end();
  });
  return server;
};

module.exports = { createProxy };
