export function buildCallbackButton(input: {
  action: string;
  text: string;
  type: 'default' | 'primary' | 'danger';
  value?: Record<string, unknown>;
  confirm?: Record<string, unknown>;
}): Record<string, unknown> {
  return {
    tag: 'button',
    text: { tag: 'plain_text', content: input.text },
    type: input.type,
    width: 'fill',
    behaviors: [{
      type: 'callback',
      value: { action: input.action, ...input.value },
    }],
    ...(input.confirm ? { confirm: input.confirm } : {}),
  };
}

/** Native text buttons retain callbacks/confirm dialogs while removing button chrome. */
export function buildPlatformActionFooter(actions: Record<string, unknown>[]): Record<string, unknown>[] {
  if (!actions.length) return [];
  const columns = actions.flatMap((action, index) => {
    const type = String(action.type ?? 'default');
    const button = { ...action, type: type.startsWith('danger') ? 'danger_text'
      : type.startsWith('primary') ? 'primary_text' : 'text', width: 'default', size: 'tiny', margin: '0px' };
    const column = (element: Record<string, unknown>) => ({
      tag: 'column', width: 'auto', vertical_align: 'center', padding: '0px', elements: [element],
    });
    return [...(index ? [column({ tag: 'markdown', content: '·', margin: '0px' })] : []), column(button)];
  });
  return [{ tag: 'hr' }, { tag: 'column_set', flex_mode: 'flow', horizontal_spacing: '0px',
    horizontal_align: 'left', columns }];
}

export function buildPlatformLink(url: string, text = '点击进入平台'): Record<string, unknown> {
  return { tag: 'button', text: { tag: 'plain_text', content: text }, type: 'primary_text',
    behaviors: [{ type: 'open_url', default_url: url }] };
}
