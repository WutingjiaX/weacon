'use client';

import { useRef, useState } from 'react';
import { Button, Flex } from 'antd';
import { RedoOutlined } from '@ant-design/icons';
import { getSemantic } from '@/theme/tokens';
import { ChatTimelineNotice } from './ChatTimelineNotice';
import { ChatMessageActions } from './ChatTimestamp';
import { chatNoticeDetail, piModelErrorNotice } from '../lib/chatTurnNotice';
import type { ChatProvider } from '@/module/tasks/providers';

interface ContinueMessage {
  id: string;
  text: string;
  resources: [];
  mentions: [];
  collaborationTarget: null;
  cwdRepo?: string;
  cwdPath: string;
  fullAccess: boolean;
}

export function useChatCapacityRetry({ disabled, cwdRepo, cwdPath, fullAccess, enqueue, onError }: {
  disabled: boolean;
  cwdRepo?: string;
  cwdPath: string;
  fullAccess: boolean;
  enqueue: (draft: ContinueMessage) => Promise<unknown>;
  onError: (error: string) => void;
}) {
  const inFlight = useRef(false);
  const [busy, setBusy] = useState(false);
  const retry = async () => {
    if (disabled || inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    try {
      await enqueue({
        id: crypto.randomUUID(), text: '继续', resources: [], mentions: [],
        collaborationTarget: null, cwdRepo, cwdPath, fullAccess,
      });
    } catch (error) {
      onError(error instanceof Error ? error.message : String(error));
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  };
  return { retry, busy };
}

export function ChatModelCapacityError({ text, detail, occurredAt, s, onRetry, disabled, busy, provider }: {
  text: string;
  detail?: string;
  occurredAt?: string;
  s: ReturnType<typeof getSemantic>;
  onRetry?: () => Promise<void>;
  disabled?: boolean;
  busy?: boolean;
  provider?: ChatProvider;
}) {
  const modelError = provider === 'pi' ? piModelErrorNotice(text) : undefined;
  const canRetry = /\bselected\s+model\s+is\s+at\s+capacity\b/i.test(`${text}\n${detail ?? ''}`) && onRetry;
  const retry = canRetry && (
    <Button size="small" icon={<RedoOutlined />} loading={busy} disabled={disabled || busy} onClick={() => void onRetry()} style={{ flexShrink: 0 }}>
      重试
    </Button>
  );
  return (
    <ChatTimelineNotice
      kind="error" text={modelError?.summary ?? text} modelError={modelError}
      detail={modelError ? chatNoticeDetail(modelError.summary, text, detail) : detail}
      occurredAt={occurredAt} s={s}
      action={modelError ? <Flex align="center">{retry}<ChatMessageActions kind="error" text={text} /></Flex> : retry}
    />
  );
}
