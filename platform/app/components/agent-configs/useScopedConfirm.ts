'use client';

import { App } from 'antd';
import type { ModalFuncProps } from 'antd';
import { useCallback, useEffect, useRef } from 'react';

// App-level confirmation dialogs otherwise survive the page that created them.
export function useScopedConfirm() {
  const { modal } = App.useApp();
  const dialogs = useRef(new Set<{ destroy: () => void }>());
  useEffect(() => () => {
    for (const dialog of dialogs.current) dialog.destroy();
    dialogs.current.clear();
  }, []);
  return useCallback((options: ModalFuncProps) => {
    const handle = { destroy: () => {} };
    const dialog = modal.confirm({
      ...options,
      afterClose: () => { dialogs.current.delete(handle); options.afterClose?.(); },
    });
    handle.destroy = () => dialog.destroy();
    dialogs.current.add(handle);
    return dialog;
  }, [modal]);
}
