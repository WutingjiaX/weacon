'use client';

import { useMemo } from 'react';
import { Button, Flex, Tooltip } from 'antd';
import { AlignLeftOutlined, CodeOutlined } from '@ant-design/icons';
import CodeMirror from '@uiw/react-codemirror';
import type { Extension } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { useTheme } from '@/theme/ThemeProvider';
import { getSemantic, radius, space, typography } from '@/theme/tokens';
import styles from './TaskFileCodeEditor.module.css';

interface Props {
  value: string;
  editable: boolean;
  extensions: Extension[];
  onChange: (value: string) => void;
  onCreateEditor: (view: EditorView) => void;
  json: boolean;
  formatDisabled: boolean;
  saving: boolean;
  onFormat: () => void;
  wrap: boolean;
  onToggleWrap: () => void;
  /** The search preview owns its toolbar and uses the platform's neutral surface. */
  preview?: boolean;
}

export function TaskFileCodeEditor({ value, editable, extensions, onChange, onCreateEditor, json, formatDisabled, saving, onFormat, wrap, onToggleWrap, preview = false }: Props) {
  const { mode } = useTheme();
  const s = getSemantic(mode);
  const editorExtensions = useMemo(() => [
    ...extensions, ...(wrap ? [EditorView.lineWrapping] : []),
    ...(preview ? [EditorView.theme({
      '&.cm-editor': { backgroundColor: s.bgContainer, color: s.textPrimary },
      '&.cm-editor .cm-gutters': { backgroundColor: s.bgContainer, color: s.textTertiary, border: 'none' },
      '.cm-content': { padding: `${space[3]}px 0` },
      '.cm-line': { padding: `0 ${space[4]}px`, lineHeight: typography.lineHeight.relaxed },
      '.cm-gutterElement': { lineHeight: typography.lineHeight.relaxed },
      '.cm-scroller': { fontFamily: typography.fontFamilyCode },
    })] : []),
  ], [extensions, wrap, preview, s]);
  const wrapLabel = `${wrap ? '关闭' : '开启'}自动换行（Option+Z / Alt+Z）`;

  return (
    <div className={styles.editor}>
      <CodeMirror
        value={value}
        height="100%"
        theme={mode === 'dark' ? 'dark' : 'light'}
        editable={editable}
        extensions={editorExtensions}
        onCreateEditor={onCreateEditor}
        onChange={onChange}
        basicSetup={{ foldGutter: true, highlightActiveLine: false, highlightActiveLineGutter: !preview, lineNumbers: true }}
        style={{ height: '100%', fontSize: typography.fontSize.sm }}
      />
      {!preview && <Flex className={styles.toolbar} gap={space[1]} style={{ top: space[2], insetInlineEnd: space[4] }}>
        {json ? (
          <Tooltip title={formatDisabled ? '当前文件只读、未完整加载或正在保存，无法格式化' : '格式化 JSON 并保存到 DevBox'}>
            <Button
              className={styles.action}
              size="small"
              type="text"
              aria-label="格式化 JSON 并保存到 DevBox"
              icon={<CodeOutlined />}
              disabled={formatDisabled}
              loading={saving}
              onClick={onFormat}
              style={{ background: s.bgElevated, borderRadius: radius.sm }}
            />
          </Tooltip>
        ) : null}
        <Tooltip title={wrapLabel}>
          <Button
            className={styles.action}
            size="small"
            type="text"
            aria-label={wrapLabel}
            aria-pressed={wrap}
            aria-keyshortcuts="Alt+Z"
            icon={<AlignLeftOutlined />}
            onClick={onToggleWrap}
            style={{ background: wrap ? s.bgActive : s.bgElevated, borderRadius: radius.sm }}
          />
        </Tooltip>
      </Flex>}
    </div>
  );
}
