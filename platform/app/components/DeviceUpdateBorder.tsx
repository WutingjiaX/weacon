'use client';

import { useEffect, useRef, useState } from 'react';
import type { DeviceUpdate } from '@/module/agents/update-flow';
import { updateStageLabel } from '../lib/deviceUpdate';
import { useTheme } from '@/theme/ThemeProvider';
import { getSemantic, radius } from '@/theme/tokens';
import styles from './DeviceUpdateBorder.module.css';

const ranges: Record<string, [number, number]> = {
  'updating-agent': [8, 42], reconnecting: [45, 62],
  'updating-plugin': [65, 82], verifying: [85, 95],
};

export function DeviceUpdateBorder({ update, succeeded }: { update?: DeviceUpdate; succeeded: boolean }) {
  const { mode } = useTheme();
  const s = getSemantic(mode);
  const ref = useRef<SVGSVGElement>(null);
  const [size, setSize] = useState({ width: 0, height: 0 });
  const [progress, setProgress] = useState(4);
  const stage = update?.stage;

  useEffect(() => {
    const card = ref.current?.closest('[data-device-id]');
    if (!card) return;
    const measure = () => {
      const { width, height } = card.getBoundingClientRect();
      setSize({ width, height });
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(card);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    if (succeeded) { setProgress(100); return; }
    const [minimum, ceiling] = ranges[stage ?? ''] ?? [4, 7];
    setProgress(current => Math.max(current, minimum));
    // This is stage-based visual progress, not a fabricated server percentage.
    // Slow down near each stage's ceiling; only verified success can close the loop.
    const timer = setInterval(() => {
      setProgress(current => Math.max(current, Math.min(ceiling, current + (ceiling - current) * 0.025)));
    }, 250);
    return () => clearInterval(timer);
  }, [stage, succeeded]);

  const { width: w, height: h } = size;
  const r = radius.md;
  const d = `M ${r} 1 H ${w - r} Q ${w - 1} 1 ${w - 1} ${r} V ${h - r} Q ${w - 1} ${h - 1} ${w - r} ${h - 1} H ${r} Q 1 ${h - 1} 1 ${h - r} V ${r} Q 1 1 ${r} 1 Z`;
  return (
    <svg
      ref={ref}
      className={styles.border}
      viewBox={w && h ? `0 0 ${w} ${h}` : undefined}
      role="progressbar"
      aria-label="开发机更新"
      aria-valuetext={succeeded ? updateStageLabel.done : stage ? updateStageLabel[stage] : '正在提交更新'}
      aria-valuenow={succeeded ? 100 : undefined}
    >
      {w > 0 && h > 0 ? (
        <path d={d} pathLength={100} stroke={succeeded ? s.colorSuccess : s.textPrimary}
          strokeDashoffset={100 - progress} />
      ) : null}
    </svg>
  );
}
