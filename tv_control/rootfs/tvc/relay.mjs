// Relay for away TVs (a TV in another home, reached over the tailnet). adb can't speak SOCKS, so for each
// away TV the gateway listens on 127.0.0.1:<port> inside this container and carries each connection
// through a SOCKS5 proxy into the tailnet (the app's own userspace tailscaled, or another proxy named in
// tailnet_proxy). adb then connects to 127.0.0.1:<port>. Nothing here listens outside the container.
import net from 'node:net';

/** Open a TCP stream to host:port through a SOCKS5 proxy (no auth). Resolves with the connected socket. */
export function socksConnect({ proxyHost, proxyPort, host, port, timeoutMs = 8000 }) {
  return new Promise((resolve, reject) => {
    const s = net.connect({ host: proxyHost, port: proxyPort });
    let stage = 0; let buf = Buffer.alloc(0);
    const fail = (m) => { s.destroy(); reject(new Error(m)); };
    s.setTimeout(timeoutMs, () => fail('SOCKS5 timeout'));
    s.on('error', (e) => fail(`SOCKS5 proxy: ${e.code || e.message}`));
    s.on('connect', () => s.write(Buffer.from([5, 1, 0])));
    const onData = (d) => {
      buf = Buffer.concat([buf, d]);
      if (stage === 0) {
        if (buf.length < 2) return;
        if (buf[0] !== 5 || buf[1] !== 0) return fail('SOCKS5 proxy wants authentication');
        buf = buf.subarray(2); stage = 1;
        const isIp = net.isIPv4(host);
        const addr = isIp ? Buffer.from([1, ...host.split('.').map(Number)]) : Buffer.concat([Buffer.from([3, Buffer.byteLength(host)]), Buffer.from(host)]);
        const p = Buffer.alloc(2); p.writeUInt16BE(port);
        s.write(Buffer.concat([Buffer.from([5, 1, 0]), addr, p]));
      }
      if (stage === 1) {
        if (buf.length < 5) return;
        if (buf[0] !== 5) return fail('bad SOCKS5 reply');
        if (buf[1] !== 0) return fail(`SOCKS5 connect refused (code ${buf[1]}): TV offline, or not reachable over the tailnet`);
        const alen = buf[3] === 1 ? 4 : buf[3] === 4 ? 16 : 1 + buf[4];
        const need = 4 + alen + 2;
        if (buf.length < need) return;
        const rest = buf.subarray(need);
        s.removeListener('data', onData); s.setTimeout(0);
        if (rest.length) s.unshift(rest);
        resolve(s);
      }
    };
    s.on('data', onData);
  });
}

/** Start a relay 127.0.0.1:listenPort -> (SOCKS5) -> host:port. Returns the net.Server. */
export function startRelay({ listenPort, host, port, proxyHost, proxyPort, log = () => {}, gate = () => null }) {
  const server = net.createServer((client) => {
    // gate(): null, or why the tailnet path is closed (own node not up, or shields not confirmed up).
    const closed = gate();
    if (closed) { log(`relay closed: ${closed}`); client.destroy(); return; }
    client.pause();
    socksConnect({ proxyHost, proxyPort, host, port }).then((up) => {
      client.pipe(up); up.pipe(client); client.resume();
      const end = () => { client.destroy(); up.destroy(); };
      client.on('error', end); up.on('error', end); client.on('close', end); up.on('close', end);
    }, (e) => { log(`relay to an away TV failed: ${e.message}`); client.destroy(); });
  });
  server.maxConnections = 8;
  server.listen(listenPort, '127.0.0.1');
  return server;
}
