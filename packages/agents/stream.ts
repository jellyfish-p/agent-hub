import { check, LIMIT, records, type AgentHooks, type Fields } from './runtime.js';
import { AgentUsage } from './usage.js';

// Keep the public log and final reply separate. Some protocols repeat the whole
// response on completion. Only emit text beyond the already streamed prefix.
export class Output {
  private size = 0;
  private parts: string[] = [];
  private separate = false;

  constructor(
    private hooks: AgentHooks,
    private separator = '\n',
  ) {}

  append(piece: unknown) {
    if (typeof piece !== 'string' || !piece) return;
    const text = this.separate && this.size ? this.separator + piece : piece;
    this.separate = false;
    this.size += Buffer.byteLength(text);
    check(this.size <= LIMIT, 'Agent output exceeded 16 MiB');
    this.parts.push(text);
    this.hooks.emit(text);
  }

  block() {
    this.separate = true;
  }

  claudeEvent(event: Fields) {
    if (event.type === 'content_block_start') this.block();
    if (event.type === 'content_block_delta' && event.delta?.type === 'text_delta')
      this.append(event.delta.text);
  }

  finish(final?: unknown) {
    const content = this.parts.join('');
    let answer = content;
    if (typeof final === 'string' && final) {
      answer = final;
      if (!content.endsWith(final)) {
        if (final.startsWith(content)) {
          this.separate = false;
          this.append(final.slice(content.length));
        } else {
          this.separate = true;
          this.append(final);
        }
      }
    }
    this.parts = [];
    this.separate = true;
    return answer;
  }
}

export async function readStream(agent: string, source: AsyncIterable<Uint8Array>, hooks: AgentHooks) {
  const out = new Output(hooks);
  const usage = new AgentUsage(hooks);
  let session: string | null = null,
    done = false,
    final: unknown;
  // Do not forward arbitrary event bodies, thoughts, subagent output or tool data.
  for await (const record of records(source)) {
    usage.observe(agent, record);
    const kind = record.type;
    switch (agent) {
      case 'claude':
        if (record.parent_tool_use_id) continue;
        session = record.session_id || session;
        if (kind === 'stream_event') out.claudeEvent(record.event);
        if (kind === 'result') {
          check(
            !record.is_error && (record.subtype ?? 'success') === 'success',
            'Claude Code returned an error',
          );
          final = record.result;
          done = true;
        }
        break;
      case 'gemini':
        if (kind === 'init') session = record.session_id;
        if (kind === 'message' && record.role === 'assistant') out.append(record.content);
        if (kind === 'result') {
          check(record.status === 'success', 'Gemini returned an error');
          done = true;
        }
        break;
      case 'opencode': {
        check(kind !== 'error', 'OpenCode returned an error');
        const part = record.part ?? record;
        if (kind === 'text' && (part.type ?? 'text') === 'text' && !part.ignored) {
          session = record.sessionID || part.sessionID || session;
          out.block();
          out.append(part.text);
        }
        break;
      }
      case 'ollama':
        check(!record.error, 'Ollama returned an error');
        if ((record.message?.role ?? 'assistant') === 'assistant') out.append(record.message?.content);
        if (record.done === true) done = true;
        break;
      default:
        throw new Error('Unsupported streaming agent');
    }
    if (agent === 'ollama' && done) break;
  }
  check(done || agent === 'opencode', agent + ' stream ended before its final event');
  const answer = out.finish(final);
  check(answer, 'No final answer from the agent');
  return { answer, session };
}
