import type { ModelPayloadCapture } from '@cloudhelm/core';

/** Byte budget for one replay payload record; larger transcripts keep head and tail. */
const MAX_CAPTURE_BYTES = 64 * 1024;

/** Serialize the final wire messages for the opt-in local debug replay.
 * Structure follows Pi's transcript contract: system prompts and tool
 * declarations ride on system messages, user/assistant/toolResult entries
 * carry the conversation. Unknown shapes degrade to bounded markers. */
export function captureRequestPayload(purpose: ModelPayloadCapture['purpose'], transport: string | undefined,
  messages: readonly unknown[]): ModelPayloadCapture {
  const blocks: string[] = [];
  for (const message of messages) blocks.push(renderMessage(message));
  const full = blocks.join('\n\n');
  const totalBytes = Buffer.byteLength(full, 'utf8');
  if (totalBytes <= MAX_CAPTURE_BYTES) return { purpose, ...(transport ? { transport } : {}), payload: full, truncated: false, totalBytes };
  const buffer = Buffer.from(full, 'utf8');
  const headBytes = Math.floor(MAX_CAPTURE_BYTES * 0.75);
  const tailBytes = MAX_CAPTURE_BYTES - headBytes;
  const head = buffer.subarray(0, headBytes).toString('utf8').replace(/\uFFFD+$/u, '');
  const tail = buffer.subarray(buffer.length - tailBytes).toString('utf8').replace(/^\uFFFD+/u, '');
  const payload = `${head}\n\n[载荷过大，已截断：完整 ${totalBytes} 字节，此处保留开头与结尾]\n\n${tail}`;
  return { purpose, ...(transport ? { transport } : {}), payload, truncated: true, totalBytes };
}

function renderMessage(message: unknown): string {
  if (message === null || typeof message !== 'object') return '[非对象消息]';
  const record = message as Record<string, unknown>;
  const role = typeof record.role === 'string' ? record.role : 'unknown';
  const parts: string[] = [`# ${role}${roleAnnotation(record)}`];
  parts.push(...renderContent(record.content));
  if (record.sections !== null && typeof record.sections === 'object') {
    for (const [name, value] of Object.entries(record.sections as Record<string, unknown>)) {
      if (typeof value === 'string') parts.push(`## 小节 ${name}\n${value}`);
      else if (value === null) parts.push(`## 小节 ${name}：已移除`);
    }
  }
  if (Array.isArray(record.toolsAdded)) parts.push(`[新增工具：${record.toolsAdded.map(toolName).filter(Boolean).join('、') || '未命名'}]`);
  if (Array.isArray(record.toolsRemoved)) parts.push(`[移除工具：${record.toolsRemoved.map(toolName).filter(Boolean).join('、') || '未命名'}]`);
  return parts.filter((part) => part !== '').join('\n');
}

function roleAnnotation(record: Record<string, unknown>): string {
  if (typeof record.toolName === 'string') return ` (${record.toolName}${record.isError === true ? '，出错' : ''})`;
  return '';
}

function toolName(tool: unknown): string {
  if (tool === null || typeof tool !== 'object') return '';
  const name = (tool as Record<string, unknown>).name;
  return typeof name === 'string' ? name : '';
}

function renderContent(content: unknown): string[] {
  if (typeof content === 'string') return content === '' ? [] : [content];
  if (!Array.isArray(content)) return [];
  const parts: string[] = [];
  for (const part of content) {
    if (part === null || typeof part !== 'object') continue;
    const entry = part as Record<string, unknown>;
    const type = typeof entry.type === 'string' ? entry.type : undefined;
    if (type === 'text' || (type === undefined && typeof entry.text === 'string')) {
      if (typeof entry.text === 'string' && entry.text !== '') parts.push(entry.text);
    } else if (type === 'thinking') {
      if (typeof entry.text === 'string' && entry.text !== '') parts.push(`## 思考\n${entry.text}`);
    } else if (type === 'toolCall') {
      const name = typeof entry.name === 'string' ? entry.name : 'unknown';
      const id = typeof entry.id === 'string' ? entry.id : 'unknown';
      const args = entry.arguments === undefined ? '' : `\n${boundedJson(entry.arguments)}`;
      parts.push(`[工具调用 ${name} ${id}]${args}`);
    } else if (type === 'image') parts.push('[图片内容未记录]');
    else parts.push(`[${type ?? '未知'} 内容未记录]`);
  }
  return parts;
}

function boundedJson(value: unknown): string {
  const text = JSON.stringify(value) ?? 'null';
  return Buffer.byteLength(text, 'utf8') > 8192
    ? `${text.slice(0, 4096)}…[参数已截断]…${text.slice(-2048)}` : text;
}
