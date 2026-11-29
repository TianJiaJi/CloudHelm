import { describe, expect, it, vi } from 'vitest';
import { SubagentTool } from '../../../apps/desktop/src/worker/subagent-tool.js';
import type { SubagentView } from '@cloudhelm/contracts';

const input = { title: 'Compare hypotheses', question: 'What evidence separates timing from configuration?' };
const inputId = 'input-1';
function fixture() {
  const events: SubagentView[] = [];
  const reserve = vi.fn(async () => {});
  const analyze = vi.fn<NonNullable<ConstructorParameters<typeof SubagentTool>[0]['analyze']>>(async (_profile, _question, signal, assert, reserve) => {
    assert();
    await reserve({ logicalRequestId: 'attempt', attempt: 1, purpose: 'conversation', transport: 'opaque' }, signal);
    return 'Get independent evidence.';
  });
  const parent = new SubagentTool({ taskId: 'task-1', generation: () => 'binding-1', assertActive: () => {},
    profile: () => ({ provider: 'test', modelId: 'one', apiKey: 'fixture' }), reserve, publish: (view) => events.push(view), analyze });
  return { parent, tool: parent.tool(), events, reserve, analyze };
}

describe('delegated analysis', () => {
  it('is available automatically in a live turn, bounds calls and passes only the bounded question', async () => {
    const f = fixture();
    expect(f.tool.available?.()).toBe(false);
    await expect(f.tool.execute('a', input)).rejects.toThrow('不可委派');
    expect(f.analyze).not.toHaveBeenCalled();
    f.parent.select(inputId);
    await expect(f.tool.execute('a', input)).resolves.toMatchObject({ content: [{ type: 'text', text: expect.stringContaining('Get independent') }] });
    expect(f.analyze.mock.calls[0]?.[1]).toBe(input.question);
    expect(f.reserve).toHaveBeenCalledOnce();
    expect(f.events.map((event) => [event.taskId, event.inputId, event.status])).toEqual([
      ['task-1', 'input-1', 'running'], ['task-1', 'input-1', 'completed']
    ]);
    await expect(f.tool.execute('a', input)).rejects.toThrow('不可委派');
    f.parent.select(inputId); // the same input does not replenish the quota
    await f.tool.execute('b', input);
    expect(f.tool.available?.()).toBe(false);
    await expect(f.tool.execute('c', input)).rejects.toThrow('不可委派');
  });

  it('stops exactly one job and discards late analysis, and never dispatches recognized secrets', async () => {
    const f = fixture(); f.parent.select(inputId);
    await expect(f.tool.execute('secret', { ...input, question: 'password=secret' })).rejects.toThrow('敏感信息');
    let finish!: (value: string) => void;
    f.analyze.mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
    const pending = f.tool.execute('a', input);
    const [{ id } = { id: '' }] = f.events;
    f.parent.stop(id); finish('Do not deliver late analysis');
    await expect(pending).resolves.toMatchObject({ isError: true });
    expect(f.events.map(({ status, result }) => [status, result])).toEqual([['running', undefined], ['stopped', undefined]]);
    f.parent.reset(); expect(f.tool.available?.()).toBe(false);
  });
});
