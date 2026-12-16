'use client';

import { forwardRef, useLayoutEffect, useRef, type ChangeEvent, type CSSProperties, type SyntheticEvent } from 'react';
import type { InputRef } from 'antd';
import type { TextAreaProps } from 'antd/es/input';
import { ChangeSet, Compartment, EditorState, Prec, StateEffect, StateField } from '@codemirror/state';
import { Decoration, EditorView, WidgetType, placeholder, type DecorationSet } from '@codemirror/view';
import { minimalSetup } from 'codemirror';
import { invertedEffects } from '@codemirror/commands';
import { useTheme } from '@/theme/ThemeProvider';
import { getSemantic } from '@/theme/tokens';
import { chatMentionDisplayText, isDevboxCreateDraft, isRichChatMention, richChatMentionRanges, pruneChatMentions, type ChatMention } from '../lib/chatMentions.mjs';
import { agentMentionTitle } from './ChatAgentMention';
import styles from './ChatAgentMention.module.css';

export type AgentComposerProps = TextAreaProps & {
  mentions: ChatMention[];
  expanded: boolean;
  onRestoreMentions?: (mentions: ChatMention[]) => void;
};

/** A real textarea bridges existing selection/history/paste handlers to the token-based document. */
export const AgentMentionComposer = forwardRef<InputRef, AgentComposerProps>(function AgentMentionComposer(props, ref) {
  const host = useRef<HTMLDivElement>(null);
  const bridge = useRef<HTMLTextAreaElement>(null);
  const latest = useRef(props);
  latest.current = props;
  const { mode } = useTheme();
  const s = getSemantic(mode);
  const refresh = useRef<(() => void) | undefined>(undefined);

  useLayoutEffect(() => {
    const textarea = bridge.current!;
    const tagMentions = () => latest.current.mentions.filter(isRichChatMention);
    let syncing = false;
    let composing = false;
    let disposed = false;
    let compositionRevision = 0;
    let compositionBase = '';
    let compositionValue = '';
    let compositionChanges = ChangeSet.empty(0);
    const textChange = (before: string, after: string) => {
      let from = 0, to = before.length, end = after.length;
      while (from < to && from < end && before[from] === after[from]) from++;
      while (to > from && end > from && before[to - 1] === after[end - 1]) { to--; end--; }
      return { from, to, insert: after.slice(from, end) };
    };
    // DOM event accessors need their original receiver (clipboardData, key, isComposing, etc.).
    const forwarded = <T,>(event: Event): T => new Proxy(event, {
      get(target, key) {
        if (key === 'target' || key === 'currentTarget') return textarea;
        if (key === 'nativeEvent') return target;
        if (key === 'isDefaultPrevented') return () => target.defaultPrevented;
        const value = Reflect.get(target, key, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    }) as unknown as T;
    const signalChange = () => {
      latest.current.onChange?.({ target: textarea, currentTarget: textarea } as ChangeEvent<HTMLTextAreaElement>);
    };
    class MentionWidget extends WidgetType {
      constructor(readonly mention: ChatMention, readonly from: number, readonly disabled: boolean, readonly createsDevboxChat: boolean) { super(); }
      eq(other: MentionWidget) {
        return other.from === this.from && other.disabled === this.disabled && other.mention.token === this.mention.token
          && other.mention.label === this.mention.label && other.createsDevboxChat === this.createsDevboxChat;
      }
      toDOM(view: EditorView) {
        const tag = document.createElement('span');
        tag.className = styles.tag;
        const isDevbox = this.mention.kind === 'devbox';
        tag.dataset[isDevbox ? 'devboxMention' : 'agentMention'] = this.mention.token;
        tag.title = agentMentionTitle(this.mention);
        const at = document.createElement('span');
        at.className = styles.at;
        at.textContent = '@';
        const name = document.createElement('span');
        name.className = styles.name;
        name.textContent = this.mention.label!;
        const remove = document.createElement('button');
        remove.type = 'button';
        remove.disabled = this.disabled;
        remove.className = styles.remove;
        remove.textContent = '×';
        remove.setAttribute('aria-label', `移除 ${isDevbox ? 'DevBox' : 'Agent'} 引用 ${this.mention.label}`);
        remove.addEventListener('mousedown', (event) => event.preventDefault());
        remove.addEventListener('click', (event) => {
          event.preventDefault();
          const match = richChatMentionRanges(view.state.doc.toString(), view.state.field(identities)).find((item) => item.from === this.from);
          if (!match || latest.current.disabled || latest.current.readOnly) return;
          view.dispatch({ changes: { from: match.from, to: match.to }, selection: { anchor: match.from }, userEvent: 'delete' });
          view.focus();
        });
        if (this.createsDevboxChat) tag.append('新建 Chat · ');
        tag.append(at, name, remove);
        return tag;
      }
      ignoreEvent(event: Event) { return event.target instanceof Element && Boolean(event.target.closest('button')); }
    }
    const redraw = StateEffect.define<null>();
    const setIdentities = StateEffect.define<ChatMention[]>();
    const identities = StateField.define<ChatMention[]>({
      create: (state) => pruneChatMentions(state.doc.toString(), tagMentions()),
      update(value, transaction) {
        for (const effect of transaction.effects) if (effect.is(setIdentities)) value = effect.value;
        return !composing && (transaction.docChanged || transaction.effects.some((effect) => effect.is(redraw)))
          ? pruneChatMentions(transaction.newDoc.toString(), value) : value;
      },
    });
    const decorate = (state: EditorState) => {
      const text = state.doc.toString();
      const mentions = state.field(identities);
      const createsDevboxChat = isDevboxCreateDraft(text, mentions);
      const disabled = Boolean(latest.current.disabled || latest.current.readOnly);
      return Decoration.set(richChatMentionRanges(text, mentions).map(({ from, to, mention }) => Decoration.replace({
        widget: new MentionWidget(mention, from, disabled, createsDevboxChat && mention.kind === 'devbox'),
      }).range(from, to)));
    };
    const tags = StateField.define<DecorationSet>({
      create: decorate,
      update: (value, transaction) => {
        if (composing) return value.map(transaction.changes);
        return transaction.docChanged || transaction.effects.some((effect) => effect.is(redraw) || effect.is(setIdentities)) ? decorate(transaction.state) : value;
      },
      provide: (field) => [EditorView.decorations.from(field), EditorView.atomicRanges.of((view) => view.state.field(field))],
    });
    const attributes = () => Object.fromEntries(Object.entries({
      role: 'textbox', class: 'weacon-chat-composer', 'aria-multiline': 'true', 'aria-label': latest.current['aria-label'] ?? '消息输入框',
      'aria-controls': latest.current['aria-controls'], 'aria-activedescendant': latest.current['aria-activedescendant'],
      'aria-expanded': String(Boolean(latest.current['aria-expanded'])), 'aria-haspopup': latest.current['aria-haspopup'],
      'aria-disabled': String(Boolean(latest.current.disabled)),
      'aria-readonly': String(Boolean(latest.current.readOnly)),
    }).filter((entry): entry is [string, string] => typeof entry[1] === 'string'));
    const editable = new Compartment();
    const extensions = [identities, minimalSetup, tags, EditorView.lineWrapping,
      invertedEffects.of((transaction) => transaction.docChanged ? [setIdentities.of(transaction.startState.field(identities))] : []),
      EditorState.transactionFilter.of((transaction) => {
        if (!transaction.docChanged || syncing || composing) return transaction;
        const separators = new Set<number>();
        for (const item of richChatMentionRanges(transaction.startState.doc.toString(), transaction.startState.field(identities))) {
          const from = transaction.changes.mapPos(item.from, 1), to = transaction.changes.mapPos(item.to, -1);
          if (from > to || transaction.newDoc.sliceString(from, to) !== item.mention.token) continue;
          if (/[\w@:/-]/.test(transaction.newDoc.sliceString(Math.max(0, from - 1), from))) separators.add(from);
          const after = transaction.newDoc.sliceString(to, to + 1);
          if (/[\w@/.-]/.test(after) || item.mention.kind === 'devbox' && after === ':') separators.add(to);
        }
        return separators.size ? [transaction, { sequential: true, changes: [...separators].sort((a, b) => a - b).map((from) => ({ from, insert: ' ' })) }] : transaction;
      }),
      EditorView.contentAttributes.of(attributes),
      editable.of(EditorView.editable.of(!props.disabled && !props.readOnly)),
      placeholder(props.placeholder ?? ''),
      EditorView.clipboardOutputFilter.of((text, state) => chatMentionDisplayText(text, state.field(identities), isDevboxCreateDraft(state.doc.toString(), state.field(identities)))),
      Prec.highest(EditorView.domEventHandlers({
        compositionstart(_event, view) {
          composing = true;
          compositionRevision++;
          compositionBase = view.state.doc.toString();
          compositionValue = String(latest.current.value ?? '');
          compositionChanges = ChangeSet.empty(view.state.doc.length);
        },
        compositionend(_event, view) {
          const revision = ++compositionRevision;
          // CodeMirror's composition observer queues its DOM flush before this callback.
          // Keep the browser's composing range untouched until that flush has completed.
          queueMicrotask(() => {
            if (disposed || revision !== compositionRevision) return;
            const separators = new Set<number>();
            view.state.field(tags).between(0, view.state.doc.length, (from, to) => {
              const mention = view.state.field(identities).find((item) => item.token === view.state.doc.sliceString(from, to));
              if (!mention) return;
              if (/[\w@:/-]/.test(view.state.doc.sliceString(Math.max(0, from - 1), from))) separators.add(from);
              const after = view.state.doc.sliceString(to, to + 1);
              if (/[\w@/.-]/.test(after) || mention.kind === 'devbox' && after === ':') separators.add(to);
            });
            composing = false;
            const changes = [...separators].sort((a, b) => a - b).map((from) => ({ from, insert: ' ' }));
            const incoming = String(latest.current.value ?? '');
            syncing = true;
            try {
              if (changes.length) {
                const normalization = ChangeSet.of(changes, view.state.doc.length);
                compositionChanges = compositionChanges.compose(normalization);
                view.dispatch({ changes: normalization, userEvent: 'input.type.compose' });
              } else view.dispatch({ effects: redraw.of(null) });
              // Rebase deferred recovery/queue updates over the committed IME edits.
              // The parent deliberately received no intermediate composition text.
              if (incoming !== compositionValue && incoming !== compositionBase) {
                if (!incoming) view.setState(createState(''));
                else {
                  const merged = [...new Map([...view.state.field(identities), ...tagMentions()].map((item) => [item.token, item])).values()];
                  const local = view.state.doc.toString();
                  const recovered = !compositionBase && local && incoming !== local ? `\n\n${incoming}` : incoming;
                  const incomingChanges = ChangeSet.of(textChange(compositionBase, recovered), compositionBase.length);
                  view.dispatch({ changes: incoming === local ? undefined : incomingChanges.map(compositionChanges), effects: setIdentities.of(merged) });
                }
              }
              view.dispatch({ effects: editable.reconfigure(EditorView.editable.of(!latest.current.disabled && !latest.current.readOnly)) });
            } finally { syncing = false; }
            signalChange();
            const restored = view.state.field(identities).filter((item) => !latest.current.mentions.some((current) => current.token === item.token));
            if (restored.length) latest.current.onRestoreMentions?.(restored);
            latest.current.onSelect?.({ currentTarget: textarea, target: textarea } as unknown as SyntheticEvent<HTMLTextAreaElement>);
          });
        },
        keydown(event) {
          latest.current.onKeyDown?.(forwarded(event));
          return event.defaultPrevented;
        },
        paste(event) {
          latest.current.onPaste?.(forwarded(event));
          return event.defaultPrevented;
        },
        pointerdown(event) { latest.current.onPointerDown?.(forwarded(event)); return event.defaultPrevented; },
        focus(event) { latest.current.onFocus?.(forwarded(event)); },
        blur(event) { latest.current.onBlur?.(forwarded(event)); },
      })),
      EditorView.updateListener.of((update) => {
        if (composing) {
          compositionChanges = compositionChanges.compose(update.changes);
          return;
        }
        if (!update.docChanged && !update.selectionSet) return;
        if (update.docChanged && !syncing) {
          signalChange();
          // Undo must restore the metadata too, after the draft hook pruned a deleted reference.
          const restored = richChatMentionRanges(textarea.value, update.state.field(identities)).map((item) => item.mention)
            .filter((item) => !latest.current.mentions.some((current) => current.token === item.token));
          if (restored.length) latest.current.onRestoreMentions?.(restored);
        }
        if (!syncing) latest.current.onSelect?.({ currentTarget: textarea, target: textarea } as unknown as SyntheticEvent<HTMLTextAreaElement>);
      }),
    ];
    const createState = (doc: string) => EditorState.create({ doc, selection: { anchor: doc.length }, extensions });
    const view = new EditorView({ state: createState(String(props.value ?? '')), parent: host.current! });
    // Expose the editor's current document and selection without changing native focus or selection.
    Object.defineProperties(textarea, {
      value: { configurable: true, get: () => view.state.doc.toString() },
      selectionStart: { configurable: true, get: () => view.state.selection.main.from },
      selectionEnd: { configurable: true, get: () => view.state.selection.main.to },
    });
    textarea.focus = () => view.focus();
    textarea.setSelectionRange = (start, end, direction) => {
      const length = view.state.doc.length;
      let from = Math.max(0, Math.min(start ?? 0, length)), to = Math.max(from, Math.min(end ?? 0, length));
      for (const item of richChatMentionRanges(view.state.doc.toString(), view.state.field(identities))) {
        if (from === to && from > item.from && from < item.to) { from = to = item.to; }
        else {
          if (from > item.from && from < item.to) from = item.from;
          if (to > item.from && to < item.to) to = item.to;
        }
      }
      view.dispatch({ selection: direction === 'backward' ? { anchor: to, head: from } : { anchor: from, head: to }, scrollIntoView: true });
    };
    const handle: InputRef = {
      nativeElement: textarea, input: null,
      focus: () => view.focus(), blur: () => view.contentDOM.blur(),
      select: () => textarea.setSelectionRange(0, view.state.doc.length),
      setSelectionRange: (start, end, direction) => textarea.setSelectionRange(start!, end!, direction),
    };
    if (typeof ref === 'function') ref(handle); else if (ref) ref.current = handle;
    const signature = () => JSON.stringify([tagMentions(), attributes()]);
    let lastSignature = signature();
    let wasEditable = !props.disabled && !props.readOnly;
    refresh.current = () => {
      if (composing) return;
      const next = String(latest.current.value ?? '');
      const nextSignature = signature();
      const isEditable = !latest.current.disabled && !latest.current.readOnly;
      syncing = true;
      try {
        if (next !== view.state.doc.toString()) {
          // External send/Chat clear discards stale undo history and identity metadata.
          if (!next) {
            view.setState(createState(''));
            view.dispatch({ effects: editable.reconfigure(EditorView.editable.of(isEditable)) });
          }
          else {
            view.dispatch({ changes: textChange(view.state.doc.toString(), next), effects: setIdentities.of(tagMentions()) });
          }
        }
        // Dispatching reconfiguration on every keystroke interrupts the browser's IME range.
        if (nextSignature !== lastSignature || isEditable !== wasEditable) {
          view.dispatch({ effects: [setIdentities.of(tagMentions()), redraw.of(null), ...(isEditable !== wasEditable ? [editable.reconfigure(EditorView.editable.of(isEditable))] : [])] });
        }
        lastSignature = nextSignature;
        wasEditable = isEditable;
      } finally { syncing = false; }
    };
    if (props.autoFocus) view.focus();
    return () => {
      disposed = true;
      refresh.current = undefined;
      if (typeof ref === 'function') ref(null); else if (ref) ref.current = null;
      view.destroy();
    };
    // The view and bridge live for the rich editor's lifetime; callbacks use latest.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useLayoutEffect(() => { refresh.current?.(); });

  return <div className={`${styles.editor} ${props.expanded ? styles.expanded : ''}`} style={{
    color: s.textPrimary, fontSize: 'inherit', lineHeight: '22px',
    '--agent-mention-color': s.colorLink, '--agent-mention-bg': s.bgContainer,
    '--agent-mention-placeholder': s.textTertiary, '--agent-mention-selection': s.controlSelectedBg,
  } as CSSProperties}>
    <textarea ref={bridge} hidden aria-hidden="true" tabIndex={-1} />
    <div ref={host} />
  </div>;
});
