import type { ToolActivity } from '../protocol/jobs.js';
import { hubTools, type RemoteMcp } from './strictRemote.js';
import type { Fields } from './runtime.js';

// Store only a known tool name and opaque correlation ID. Inputs, the returned
// content and free-form provider fields may contain source code or credentials.
export class Activity {
  private running = new Map<string, string>();
  private known: Set<string>;
  constructor(
    remote: RemoteMcp,
    private emit: (entry: ToolActivity) => void,
  ) {
    this.known = new Set(hubTools(remote));
  }

  private record(tool_use_id: string, tool: string, state: ToolActivity['state']) {
    this.emit({ tool_use_id, tool, state, at: Date.now() / 1000 });
  }

  observe(record: Fields) {
    if (record.isReplay || record.parent_tool_use_id) return;
    if (record.type === 'stream_event' && record.event?.type === 'content_block_start')
      this.start(record.event.content_block);
    if (!Array.isArray(record.message?.content)) return;
    for (const block of record.message.content) {
      if (record.type === 'assistant') this.start(block);
      if (record.type !== 'user' || block?.type !== 'tool_result') continue;
      const id = block.tool_use_id;
      if (!valid(id)) continue;
      const tool = this.running.get(id);
      this.running.delete(id);
      if (tool) this.record(id, tool, block.is_error ? 'failed' : 'done');
      else this.record(id, 'unknown', 'unknown');
    }
  }

  private start(block?: Fields) {
    if (block?.type !== 'tool_use' || !this.known.has(block.name) || !valid(block.id)) return;
    if (this.running.has(block.id)) return;
    const name = block.name.slice('mcp__hub__'.length);
    this.running.set(block.id, name);
    this.record(block.id, name, 'running');
  }

  close() {
    for (const [id, tool] of this.running) this.record(id, tool, 'unknown');
    this.running.clear();
  }
}

function valid(id: unknown): id is string {
  return typeof id === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(id);
}
