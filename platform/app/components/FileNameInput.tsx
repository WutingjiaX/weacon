'use client';

import { Input, type InputRef } from 'antd';
import { useEffect, useRef, useState } from 'react';

/** Enter and blur share a one-shot commit; IME Enter must only confirm composition. */
export function FileNameInput({ name, onSave, onCancel }: {
  name: string;
  onSave: (name: string) => void;
  onCancel: () => void;
}) {
  const [value, setValue] = useState(name);
  const finished = useRef(false);
  const inputRef = useRef<InputRef>(null);
  useEffect(() => {
    inputRef.current?.focus({ cursor: 'all' });
  }, []);
  const finish = (cancel = false) => {
    if (finished.current) return;
    finished.current = true;
    if (cancel || !value.trim()) onCancel();
    else onSave(value.trim());
  };
  return <Input
    size="small"
    aria-label={name ? '修改文件名' : '新文件名'}
    ref={inputRef}
    value={value}
    style={{ width: 180 }}
    onChange={(event) => setValue(event.target.value)}
    onClick={(event) => event.stopPropagation()}
    onDoubleClick={(event) => event.stopPropagation()}
    onBlur={() => finish()}
    onKeyDown={(event) => {
      event.stopPropagation();
      if (event.nativeEvent.isComposing || event.keyCode === 229) return;
      if (event.key === 'Enter' || event.key === 'Escape') {
        event.preventDefault();
        finish(event.key === 'Escape');
      }
    }}
  />;
}
