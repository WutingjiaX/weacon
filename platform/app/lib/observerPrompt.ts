export interface ObserverPromptParts {
  context: string;
  question: string;
}

export function parseObserverPrompt(text: string): ObserverPromptParts | null {
  const contextMatch = text.match(/<devbox-observer-context>\s*([\s\S]*?)\s*<\/devbox-observer-context>/);
  if (!contextMatch) return null;
  const remainder = text.replace(contextMatch[0], '').trim();
  const questionMatch = remainder.match(/^<observer-question>\s*([\s\S]*)\s*<\/observer-question>$/);
  return {
    context: contextMatch[1].trim(),
    question: (questionMatch?.[1] ?? remainder).trim(),
  };
}
