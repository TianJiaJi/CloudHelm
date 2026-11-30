import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { Readable } from 'node:stream';
import { parseMcpHttpUrl } from '@cloudhelm/core';
import type { McpFetch } from '@earendil-works/pi-mcp';

const MAX_BODY_BYTES = 128 * 1024;
const MAX_HEADERS_BYTES = 16 * 1024;
const TIMEOUT_MS = 8_000;
const RESERVED_HEADERS = ['host', 'connection', 'content-length', 'transfer-encoding', 'proxy-authorization'];
const HEADER_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]{1,128}$/u;

/** Creates one destination-bound transport. Endpoint policy comes from
 * `parseMcpHttpUrl`: plain http only on loopback hosts, https anywhere else;
 * ports stay allowed, credentials/queries/fragments never. Custom headers are
 * merged once at construction; the request surface below stays fixed-URL,
 * POST/DELETE only, identity encoding, no redirects, bounded sizes. */
export async function createMcpFetch(endpoint: string, signal: AbortSignal,
  headers?: Record<string, string>): Promise<McpFetch> {
  const url = parseMcpHttpUrl(endpoint);
  const timeout = AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)]);
  const fixedHref = url.href;
  const extraHeaders: Array<[string, string]> = [];
  for (const [name, value] of Object.entries(headers ?? {})) {
    if (typeof value !== 'string' || !value.length || value.length > 4096
      || /[\u0000-\u001f\u007f]/u.test(value) || RESERVED_HEADERS.includes(name.toLowerCase()) || !HEADER_NAME.test(name))
      throw new Error('MCP 自定义请求头无效');
    extraHeaders.push([name, value]);
  }
  const send = url.protocol === 'http:' ? httpRequest : httpsRequest;
  const transportOptions = url.protocol === 'http:' ? {} : { rejectUnauthorized: true };
  return async (input, init) => {
    const method = init?.method;
    if (String(input) !== fixedHref || (method !== 'POST' && method !== 'DELETE')) throw new Error('MCP 传输超出授权范围');
    const outgoing = init?.body;
    if (outgoing != null && (typeof outgoing !== 'string' || Buffer.byteLength(outgoing) > MAX_BODY_BYTES)) throw new Error('MCP 请求体无效');
    const requestHeaderSet = new Headers(init?.headers);
    if (RESERVED_HEADERS.some((name) => requestHeaderSet.has(name))) throw new Error('MCP 请求包含不支持的头字段');
    for (const [name, value] of extraHeaders) requestHeaderSet.set(name, value);
    requestHeaderSet.set('accept-encoding', 'identity');
    if (outgoing != null) requestHeaderSet.set('content-length', String(Buffer.byteLength(outgoing)));
    const requestHeaders: Record<string, string> = Object.create(null);
    requestHeaderSet.forEach((value, name) => { requestHeaders[name] = value; });
    const currentSignal = init?.signal ? AbortSignal.any([timeout, init.signal]) : timeout;
    currentSignal.throwIfAborted();
    return new Promise<Response>((resolve, reject) => {
      const req = send(url, { method, headers: requestHeaders, signal: currentSignal, maxHeaderSize: MAX_HEADERS_BYTES,
        agent: false, ...transportOptions }, (res) => {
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
      req.once('error', () => reject(new Error('MCP 连接失败')));
      req.end(outgoing ?? undefined);
    });
  };
}
