import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';

const device = z.string().min(1).describe('设备 ID 或唯一别名');
const instruction = (text: string) => ({
  messages: [{ role: 'user' as const, content: { type: 'text' as const, text } }],
});

function delegate(device: string, prompt: string, review?: { local_paths?: string[] }) {
  const args = {
    device,
    prompt,
    wait_seconds: 30,
    ...(review && { agent: 'codex', review: true, local_paths: review.local_paths }),
  };
  return instruction(
    '请调用一次 quick_dispatch，参数为 ' +
      JSON.stringify(args) +
      '。若任务仍在运行，用回执中的 device 和 job_id 作为 device 和 id 调用 agent_wait，直到任务结束。' +
      '请汇报实际设备、模型、任务 ID 和结果。遇到重名时列出候选并询问我，等待超时不要重复派单。',
  );
}

export function registerPrompts(server: McpServer) {
  server.registerPrompt(
    'delegate',
    { description: '派发任务并等待结果', argsSchema: { device, task: z.string().min(1) } },
    ({ device, task }) => delegate(device, task),
  );
  server.registerPrompt(
    'handoff_review',
    {
      description: '将本机文件交给另一台设备的 Codex 只读审阅',
      argsSchema: {
        device,
        note: z.string().min(1),
        files: z.string().optional().describe('MCP 所在电脑的文件路径，每行一个'),
      },
    },
    ({ device, note, files }) =>
      delegate(device, '请审阅所提供的材料并汇总意见。\n' + note, {
        local_paths: files?.split(/\r?\n/).filter(Boolean),
      }),
  );
  server.registerPrompt(
    'run_command',
    {
      description: '执行已登记的后台命令并查看日志末尾',
      argsSchema: { device, command: z.string().min(1) },
    },
    ({ device, command }) =>
      instruction(
        '请调用一次 start_terminal 执行已登记的命令，参数为 ' +
          JSON.stringify({ device, command }) +
          '。用返回的 device 和 id 调用 wait_job，超时后继续等待，避免重复启动。' +
          '如果 more 为真，用返回的 offset 调用 read_job 读到最后一页。汇报设备、任务 ID、退出状态和日志末尾。',
      ),
  );
}
