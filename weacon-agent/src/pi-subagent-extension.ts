import { dispatchSubagent, TOOL_DEFINITION, resumeSubagent, RESUME_TOOL_DEFINITION } from './subagent-tool.js';

// Structural interface avoids a runtime dependency on a particular installed Pi version.
interface PiExtensionApi {
  registerTool(tool: {
    name: string; label: string; description: string; parameters: unknown;
    execute(id: string, args: Record<string, unknown>): Promise<{ content: Array<{ type: 'text'; text: string }>; details: Record<string, never> }>;
  }): void;
}
export default function registerSubagent(pi: PiExtensionApi): void {
  for (const [definition, execute, label] of [
    [TOOL_DEFINITION, dispatchSubagent, '后台子会话'],
    [RESUME_TOOL_DEFINITION, resumeSubagent, '续聊子会话'],
  ] as const) {
    pi.registerTool({
      name: definition.name,
      label,
      description: definition.description,
      parameters: definition.inputSchema,
      async execute(_id, args) {
        const result = await execute(args);
        if (result.isError) throw new Error(result.content[0].text);
        return { content: result.content, details: {} };
      },
    });
  }
}
