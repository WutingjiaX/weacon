'use client';

import { Button, Checkbox, Flex, Input, Popover, Typography } from 'antd';
import type { InputRef } from 'antd';
import { SearchOutlined, SettingOutlined } from '@ant-design/icons';
import { useState, type RefObject, type KeyboardEvent, type ReactNode } from 'react';
import type { SearchOptions } from './useFileTreeSearch';

export function FileTreeSearchControls({ query, onQuery, options, onOptions, inputRef, onKeyDown, actions }: {
  actions?: ReactNode;
  query: string; onQuery: (value: string) => void;
  options: SearchOptions; onOptions: (value: SearchOptions) => void;
  inputRef: RefObject<InputRef | null>; onKeyDown: (event: KeyboardEvent<HTMLInputElement>) => void;
}) {
  const [excludeDraft, setExcludeDraft] = useState(options.exclude);
  return <Flex vertical gap={6} style={{ padding: '8px 12px' }}>
    <Flex align="center" gap={4}>
      <Input ref={inputRef} aria-label="查找文件或文件夹" allowClear size="small" style={{ flex: 1, minWidth: 0 }} prefix={<SearchOutlined />}
        placeholder={options.matchPath ? '搜索工作区路径…' : '搜索整个工作区…'} maxLength={200}
        value={query} onChange={(event) => onQuery(event.target.value)} onKeyDown={onKeyDown} />
      <Flex align="center" gap={4} style={{ flexShrink: 0 }}>
        <Popover trigger="click" placement="bottomRight" content={<Flex vertical gap={8} style={{ width: 270 }}>
          <Checkbox checked={options.fuzzy} onChange={(event) => onOptions({ ...options, fuzzy: event.target.checked })}>模糊匹配（允许字符不连续）</Checkbox>
          <Checkbox checked={options.matchPath} onChange={(event) => onOptions({ ...options, matchPath: event.target.checked })}>匹配相对路径</Checkbox>
          <Typography.Text>排除文件或目录（逗号分隔）</Typography.Text>
          <Input aria-label="搜索排除规则" value={excludeDraft} onChange={(event) => setExcludeDraft(event.target.value)}
            onPressEnter={() => onOptions({ ...options, exclude: excludeDraft })} />
          <Typography.Text type="secondary">支持 *、**、?；如 .git,node_modules,**/*.map</Typography.Text>
          <Button size="small" onClick={() => onOptions({ ...options, exclude: excludeDraft })}>应用排除规则</Button>
      </Flex>}>
        <Button size="small" type="text" aria-label="文件搜索设置" icon={<SettingOutlined />} />
      </Popover>
      {actions}
      </Flex>
    </Flex>
  </Flex>;
}
