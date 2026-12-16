'use client';

import { ImportOutlined } from '@ant-design/icons';
import { Alert, App, Button, Card, Checkbox, Empty, Modal, Select, Skeleton, Space, Tag, Typography } from 'antd';
import { useEffect, useRef, useState } from 'react';
import type { TeamConfigImportPreview } from '@/module/team-config-import';
import type { TeamSummary } from '@/module/teams/types';
import { space } from '@/theme/tokens';
import { TEAM_CONFIG_MODULES, type TeamConfigImportModule, type TeamConfigShare } from '@/module/team-config-import/types';
import { TeamConfigExportCard } from './TeamConfigExportCard';
import { teamApi } from '../lib/teamApi';

const { Paragraph, Text } = Typography;

interface TeamConfigImportCardProps {
	currentTeamId: number;
	readOnly: boolean;
	teams: TeamSummary[];
	onTargetTeamChange: (teamId: number) => void;
}

const moduleLabels = {
	scripts: '脚本管理',
	repositories: '脚本配置',
	repositoryTemplates: '仓库模板',
} as const;

export function TeamConfigImportCard({ currentTeamId, readOnly, teams, onTargetTeamChange }: TeamConfigImportCardProps) {
	const { message } = App.useApp();
	const [open, setOpen] = useState(false);
	const [sourceTeamId, setSourceTeamId] = useState<number>();
	const [preview, setPreview] = useState<TeamConfigImportPreview>();
	const [previewing, setPreviewing] = useState(false);
	const [importing, setImporting] = useState(false);
	const [modules, setModules] = useState<TeamConfigImportModule[]>(TEAM_CONFIG_MODULES);
	const [share, setShare] = useState<TeamConfigShare>();
	const [shareToken, setShareToken] = useState<string>();
	const requestGeneration = useRef(0);
	const availableTeams = teams.filter((team) => team.id !== currentTeamId && !team.archived_at);

	useEffect(() => {
		requestGeneration.current += 1;
		setOpen(false);
		setSourceTeamId(undefined);
		setPreview(undefined);
		setPreviewing(false);
		setImporting(false);
		setModules(TEAM_CONFIG_MODULES);
		setShare(undefined);
		const token = new URL(window.location.href).searchParams.get('configShare') || undefined;
		setShareToken(token);
		if (token) {
			setOpen(true);
			const generation = requestGeneration.current;
			void teamApi.resolveTeamConfigShare(token).then((result) => {
				if (generation !== requestGeneration.current) return;
				setShare(result);
				setModules(result.modules);
				selectSource(result.sourceTeam.id, result.modules, token);
			}).catch((error: unknown) => {
				if (generation === requestGeneration.current) message.error(error instanceof Error ? error.message : String(error));
			});
		}
		return () => { requestGeneration.current += 1; };
	}, [currentTeamId]);

	const selectSource = (nextSourceTeamId: number, selected = modules, token = shareToken) => {
		const generation = ++requestGeneration.current;
		setSourceTeamId(nextSourceTeamId);
		setPreview(undefined);
		setPreviewing(true);
		void teamApi.previewTeamConfigImport(currentTeamId, nextSourceTeamId, { modules: selected, shareToken: token })
			.then((result) => {
				if (generation === requestGeneration.current) setPreview(result);
			})
			.catch((error: unknown) => {
				if (generation === requestGeneration.current) {
					message.error(error instanceof Error ? error.message : String(error));
				}
			})
			.finally(() => {
				if (generation === requestGeneration.current) setPreviewing(false);
			});
	};

	const close = () => {
		if (importing) return;
		requestGeneration.current += 1;
		setOpen(false);
		setSourceTeamId(undefined);
		setPreview(undefined);
		setPreviewing(false);
	};

	const importConfig = async () => {
		if (!sourceTeamId || !preview || readOnly || !modules.length) return;
		const generation = requestGeneration.current;
		setImporting(true);
		try {
			const result = await teamApi.importTeamConfig(currentTeamId, sourceTeamId, { modules, shareToken });
			if (generation !== requestGeneration.current) return;
			message.success(
				`已导入 ${result.scripts} 个脚本、${result.repositories} 个脚本配置、${result.repositoryTemplates} 个仓库模板`,
			);
			setOpen(false);
			setSourceTeamId(undefined);
			setPreview(undefined);
		} catch (error) {
			if (generation !== requestGeneration.current) return;
			message.error(error instanceof Error ? error.message : String(error));
			setImporting(false);
			if (sourceTeamId) selectSource(sourceTeamId);
		} finally {
			if (generation === requestGeneration.current) setImporting(false);
		}
	};

	const total = preview
		? preview.scripts + preview.repositories + preview.repositoryTemplates
		: 0;
	const cannotImport = readOnly || !modules.length || !preview || preview.conflicts.length > 0 || total === 0;

	return (
		<>
			<TeamConfigExportCard key={currentTeamId} teamId={currentTeamId} readOnly={readOnly} />
			<Card
				title={<Text>导入团队配置</Text>}
				extra={readOnly ? null : (
					<Button
						icon={<ImportOutlined />}
						disabled={availableTeams.length === 0 && !shareToken}
						onClick={() => { setOpen(true); if (share) selectSource(share.sourceTeam.id); }}
					>
						导入
					</Button>
				)}
			>
				<Paragraph type="secondary" style={{ margin: 0 }}>
					通过分享链接或从你已加入的其他团队复制脚本管理、脚本配置和仓库模板。导入后的配置为独立副本，不会随来源团队更新。
				</Paragraph>
				{readOnly ? <Text type="secondary">你在当前团队中是观察者，仅可查看团队配置。</Text> : null}
				{!readOnly && availableTeams.length === 0 ? <Text type="secondary">暂无其他可导入团队。</Text> : null}
			</Card>
			<Modal
				title="导入团队配置"
				open={open}
				okText="确认导入"
				cancelText="取消"
				confirmLoading={importing}
				okButtonProps={{ disabled: cannotImport || previewing }}
				onOk={() => void importConfig()}
				onCancel={close}
				destroyOnClose
			>
				<Space direction="vertical" size={space[3]} style={{ width: '100%' }}>
					<Text>导入到目标团队</Text>
					<Select value={currentTeamId} disabled={importing} style={{ width: '100%' }}
						options={teams.filter((team) => !team.archived_at).map((team) => ({ value: team.id, label: team.name, disabled: team.my_role === 'observer' }))}
						onChange={onTargetTeamChange} />
					<Text type="secondary">
						请选择来源团队。导入不会复制团队成员、协同系统 Prompt 或需求关联配置。
					</Text>
					<Select
						showSearch
						value={sourceTeamId}
						placeholder="选择来源团队"
						optionFilterProp="label"
						style={{ width: '100%' }}
						disabled={Boolean(shareToken) || importing}
						options={share ? [{ value: share.sourceTeam.id, label: share.sourceTeam.name }] : availableTeams.map((team) => ({ value: team.id, label: team.name }))}
						onChange={(id) => selectSource(id)}
					/>
					<Checkbox.Group
						value={modules}
						disabled={importing || Boolean(shareToken && !share)}
						options={TEAM_CONFIG_MODULES.map((value) => ({ value, label: moduleLabels[value], disabled: Boolean(share && !share.modules.includes(value)) }))}
						onChange={(values) => {
							const selected = values as TeamConfigImportModule[];
							setModules(selected);
							if (sourceTeamId && selected.length) selectSource(sourceTeamId, selected);
							else { requestGeneration.current += 1; setPreview(undefined); setPreviewing(false); }
						}}
					/>
					{shareToken ? <Text type="secondary">仅可导入分享链接包含的类别，可取消勾选。目标团队为当前空间。</Text> : null}
					{readOnly ? <Alert type="warning" message="当前空间仅有查看权限，请切换到可写的目标团队。" /> : null}
					{previewing ? <Skeleton active paragraph={{ rows: 2 }} /> : null}
					{preview && !previewing ? (
						<>
							<Space wrap>
								<Tag>脚本管理 {preview.scripts}</Tag>
								<Tag>脚本配置 {preview.repositories}</Tag>
								<Tag>仓库模板 {preview.repositoryTemplates}</Tag>
							</Space>
							{total === 0 ? <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="来源团队暂无可导入配置" /> : null}
							{preview.conflicts.length > 0 ? (
								<Alert
									type="error"
									showIcon
									message={`存在 ${preview.conflicts.length} 项冲突，无法导入`}
									description={(
										<Space direction="vertical" size={0}>
											{preview.conflicts.map((conflict) => (
												<Text key={`${conflict.module}:${conflict.key}`}>
													{moduleLabels[conflict.module]} · {conflict.key}：{conflict.reason}
												</Text>
											))}
										</Space>
									)}
								/>
							) : total > 0 ? (
								<Alert type="info" showIcon message="确认后将一次性复制以上配置；任一步失败都不会产生部分数据。" />
							) : null}
						</>
					) : null}
				</Space>
			</Modal>
		</>
	);
}
