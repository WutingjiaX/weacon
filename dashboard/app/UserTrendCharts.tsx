'use client';

import { Card, Flex, Tag, Typography } from 'antd';
import { useState } from 'react';
import type { DashboardReport } from '@/module/analytics';

const COLORS = ['#4ad7b3', '#9d86ff', '#5ba7ff', '#f7ad58', '#54d38a', '#ff7f8d', '#e8d66d', '#67d4e8'];
const { Text, Title } = Typography;
type Metric = 'prompts' | 'engagementMs';

function readableDuration(ms: number) {
  if (ms < 60_000) return `${Math.round(ms / 1000)} 秒`;
  const minutes = Math.round(ms / 60_000);
  return minutes < 60 ? `${minutes} 分钟` : `${Math.floor(minutes / 60)} 小时 ${minutes % 60} 分`;
}

function compactDuration(ms: number) {
  if (ms < 60_000) return `${Math.round(ms / 1000)}秒`;
  if (ms < 3_600_000) return `${Math.round(ms / 60_000)}分`;
  return `${(ms / 3_600_000).toFixed(1)}时`;
}

function TrendChart({ report, metric, label }: { report: DashboardReport; metric: Metric; label: string }) {
  const [hovered, setHovered] = useState<number | null>(null);
  const users = report.users.slice(0, 8);
  const selectedIds = new Set(users.map((user) => user.ssoId));
  const values = new Map(report.userDaily.map((row) => [`${row.ssoId}:${row.date}`, row[metric]]));
  const max = Math.max(...report.userDaily.filter((row) => selectedIds.has(row.ssoId)).map((row) => row[metric]), 1);
  const x = (index: number) => 58 + index * (618 / Math.max(report.daily.length - 1, 1));
  const y = (value: number) => 166 - value / max * 128;
  const day = hovered == null ? null : report.daily[hovered];
  const display = (value: number) => metric === 'prompts' ? `${value} 次` : readableDuration(value);
  const ticks = [max, max * 2 / 3, max / 3, 0];
  const tickLabel = (value: number) => metric === 'prompts' ? `${Math.round(value)}` : compactDuration(value);
  const hoverRows = day ? users.map((user, index) => ({ user, index, value: values.get(`${user.ssoId}:${day.date}`) ?? 0 })).sort((a, b) => b.value - a.value) : [];

	return <Card size="small" className="user-trend-chart" onMouseLeave={() => setHovered(null)}>
		<Title level={5}>{label}</Title>
    <div className="trend-canvas">
      <svg viewBox="0 0 700 202" role="img" aria-label={`每人每日${label}`} onMouseMove={(event) => {
        const rect = event.currentTarget.getBoundingClientRect();
        const relativeX = (event.clientX - rect.left) / rect.width * 700;
        setHovered(Math.max(0, Math.min(report.daily.length - 1, Math.round((relativeX - 58) / 618 * Math.max(report.daily.length - 1, 1)))));
      }}>
        {[38, 81, 124, 166].map((lineY, index) => <g key={lineY}>
          <line x1="58" x2="676" y1={lineY} y2={lineY} className="grid-line" />
          <text x="49" y={lineY + 3} textAnchor="end" className="y-axis-label">{tickLabel(ticks[index])}</text>
        </g>)}
        {users.map((user, userIndex) => {
          const points = report.daily.map((date, index) => `${x(index)},${y(values.get(`${user.ssoId}:${date.date}`) ?? 0)}`).join(' ');
          return <polyline key={user.ssoId} points={points} className="user-trend-line" style={{ stroke: COLORS[userIndex] }} />;
        })}
        {hovered != null && <>
          <line x1={x(hovered)} x2={x(hovered)} y1="30" y2="166" className="hover-line" />
          {users.map((user, userIndex) => <circle key={user.ssoId} cx={x(hovered)} cy={y(values.get(`${user.ssoId}:${day?.date}`) ?? 0)} r="4" className="hover-dot" style={{ fill: COLORS[userIndex] }} />)}
        </>}
        {report.daily.map((date, index) => (report.daily.length <= 14 || index % 3 === 0) && <text key={date.date} x={x(index)} y="193" textAnchor="middle">{date.date.slice(5)}</text>)}
      </svg>
      {day && <div className={`trend-tooltip ${hovered != null && hovered > report.daily.length / 2 ? 'left' : ''}`}>
        <strong>{day.date}</strong>
        {hoverRows.map(({ user, index, value }) => <div key={user.ssoId}><span><i style={{ background: COLORS[index] }} />{user.name}</span><b>{display(value)}</b></div>)}
      </div>}
    </div>
	</Card>;
}

export function UserTrendCharts({ report }: { report: DashboardReport }) {
	return <div className="user-trends">
		<Flex wrap gap="small" className="trend-legend">{report.users.slice(0, 8).map((user, index) => <Tag key={user.ssoId} color={COLORS[index]}>{user.name}</Tag>)}</Flex>
		<div className="trend-grid"><TrendChart report={report} metric="prompts" label="Prompt 数" /><TrendChart report={report} metric="engagementMs" label="有效停留时长" /></div>
		{report.users.length > 8 && <Text type="secondary" className="trend-note">折线图展示明细表排序前 8 人，完整数据见下表。</Text>}
	</div>;
}
