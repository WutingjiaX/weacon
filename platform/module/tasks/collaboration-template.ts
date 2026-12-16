export const OBSERVER_PROMPT_VARIABLES = {
  guardrails: '${不可逾越的红线}',
  taskContext: '${被观察任务上下文}',
  readOnlyWorkflow: '${建议的只读检查顺序}',
  teamRequirements: '${团队补充观察要求}',
} as const;

export const DEFAULT_OBSERVER_PROMPT_TEMPLATE = `<devbox-observer-context>
# 三方观察问询任务

${OBSERVER_PROMPT_VARIABLES.guardrails}

${OBSERVER_PROMPT_VARIABLES.taskContext}

${OBSERVER_PROMPT_VARIABLES.readOnlyWorkflow}

${OBSERVER_PROMPT_VARIABLES.teamRequirements}

请在红线范围内自行编排只读检查。回答时优先给出结论，再列出关键证据及其仓库相对路径；不要实施任何修复或变更。
</devbox-observer-context>`;

export function renderObserverPromptTemplate(
  template: string,
  sections: Record<keyof typeof OBSERVER_PROMPT_VARIABLES, string>,
): string {
  let rendered = template;
  for (const [name, variable] of Object.entries(OBSERVER_PROMPT_VARIABLES)) {
    rendered = rendered.replaceAll(
      variable,
      sections[name as keyof typeof OBSERVER_PROMPT_VARIABLES],
    );
  }
  return rendered.trim();
}
