export interface ComposerTrigger {
  type: 'slash' | 'model' | 'mention';
  marker?: '@' | '$' | '/';
  query: string;
  start: number;
  end: number;
}
export function composerTrigger(text: string, caret: number, allowDollar?: boolean): ComposerTrigger | null;
export function replaceComposerTrigger(text: string, trigger: ComposerTrigger, value: string): { text: string; caret: number };
