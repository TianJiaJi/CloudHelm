import { randomInt } from 'node:crypto';
import { resolve4 } from 'node:dns/promises';
import { request } from 'node:https';
import { BlockList, isIPv4, isIP } from 'node:net';
import { Readable } from 'node:stream';
import type { McpFetch } from '@earendil-works/pi-mcp';

const MAX_BODY_BYTES = 128 * 1024;
const MAX_HEADERS_BYTES = 16 * 1024;
const blocked = new BlockList();
// Conservative IPv4-only allow policy; exclude special-use networks as well as private ranges.
for (const [address, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16],
  ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 3]
] as const) blocked.addSubnet(address, prefix);

export function validatePublicMcpEndpoint(endpoint: string): URL {
  const url = new URL(endpoint);
  if (url.protocol !== 'https:' || url.port || url.username || url.password || url.search || url.hash
    || !url.hostname.includes('.') || url.hostname.endsWith('.') || isIP(url.hostname))
    throw new Error('连接器地址必须是 HTTPS 公网域名，且不得包含自定义端口、查询或凭据');
  return url;
}

export function publicMcpAddresses(addresses: string[]): string[] {
  if (!addresses.length || addresses.length > 32 || addresses.some((address) => !isIPv4(address) || blocked.check(address)))
    throw new Error('拒绝访问非公网 MCP 连接器');
  return addresses;
}

function resolveBeforeAbort(host: string, signal: AbortSignal): Promise<string[]> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    void resolve4(host).then(resolve, () => reject(new Error('无法解析 MCP 连接器域名')))
      .finally(() => signal.removeEventListener('abort', abort));
  });
}

/** Creates one destination-bound transport. HTTPS keeps SNI and certificate verification on the
 * original DNS name but every socket uses an address from this one validated DNS answer. */
export async function createPublicMcpFetch(endpoint: string, signal: AbortSignal): Promise<McpFetch> {
  const url = validatePublicMcpEndpoint(endpoint);
  const timeout = AbortSignal.any([signal, AbortSignal.timeout(8_000)]);
  const addresses = publicMcpAddresses(await resolveBeforeAbort(url.hostname, timeout));
  const address = addresses[randomInt(addresses.length)]!;
  return async (input, init) => {
    const method = init?.method;
    if (String(input) !== url.href || (method !== 'POST' && method !== 'DELETE')) throw new Error('MCP 传输超出授权范围');
    const outgoing = init?.body;
    if (outgoing != null && (typeof outgoing !== 'string' || Buffer.byteLength(outgoing) > MAX_BODY_BYTES)) throw new Error('MCP 请求体无效');
    const headers = new Headers(init?.headers);
    if (['host', 'connection', 'content-length', 'transfer-encoding', 'proxy-authorization'].some((name) => headers.has(name)))
      throw new Error('MCP 请求包含不支持的头字段');
    headers.set('accept-encoding', 'identity');
    if (outgoing != null) headers.set('content-length', String(Buffer.byteLength(outgoing)));
    const requestHeaders: Record<string, string> = Object.create(null);
    headers.forEach((value, name) => { requestHeaders[name] = value; });
    const currentSignal = init?.signal ? AbortSignal.any([timeout, init.signal]) : timeout;
    currentSignal.throwIfAborted();
    return new Promise<Response>((resolve, reject) => {
      const req = request(url, { method, headers: requestHeaders, signal: currentSignal, maxHeaderSize: MAX_HEADERS_BYTES,
        agent: false, family: 4, rejectUnauthorized: true, servername: url.hostname, lookup: (_hostname, _options, cb) => cb(null, address, 4) }, (res) => {
        const status = res.statusCode ?? 0;
        const encoding = res.headers['content-encoding'];
        if (status < 200 || status > 599 || (status >= 300 && status < 400) || (encoding && encoding !== 'identity')) {
          res.destroy(); reject(new Error('MCP 响应无效或包含重定向')); return;
        }
        try {
          const responseHeaders = new Headers();
          for (const [name, value] of Object.entries(res.headers)) {
            if (Array.isArray(value)) value.forEach((entry) => responseHeaders.append(name, entry));
            else if (value !== undefined) responseHeaders.set(name, value);
          }
          if (status === 204 || status === 205) { res.destroy(); resolve(new Response(null, { status, headers: responseHeaders })); return; }
          let bytes = 0;
          const stream = (Readable.toWeb(res) as ReadableStream<Uint8Array>).pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
            transform(chunk, controller) {
              bytes += chunk.byteLength;
              if (bytes > MAX_BODY_BYTES) { controller.error(new Error('MCP 响应超出字节上限')); res.destroy(); }
              else controller.enqueue(chunk);
            }
          }));
          resolve(new Response(stream, { status, headers: responseHeaders }));
        } catch (error) { res.destroy(); reject(error); }
      });
      req.once('error', () => reject(new Error('MCP HTTPS 连接失败')));
      req.end(outgoing ?? undefined);
    });
  };
}
