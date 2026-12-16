'use client';

import { Tooltip, Typography } from 'antd';
import { space, typography } from '@/theme/tokens';
import { skillOriginPresentation, type SkillOriginInput } from '../lib/skillOrigin.mjs';
import { BusinessTag } from './BusinessTag';
import { ComposerMatchText } from './ComposerMatchText';
import styles from './ComposerSkillOption.module.css';

interface SkillOption extends SkillOriginInput {
  name?: string;
  label?: string;
  description?: string;
}

/** Shared by @/$ skill mentions and / skill commands in every chat panel. */
export function ComposerSkillOption({ skill, query, slash = false }: { skill: SkillOption; query: string; slash?: boolean }) {
  const origin = skillOriginPresentation(skill);
  return (
    <span className={styles.row}>
      <span className={styles.content}>
        <span className={styles.heading}>
          <BusinessTag type="warning" compact>Skill</BusinessTag>
          <Typography.Text strong ellipsis style={{ minWidth: 0 }}>
            {slash ? '/' : ''}<ComposerMatchText value={skill.label || skill.name || ''} query={query} skill />
          </Typography.Text>
        </span>
        {skill.description && <Typography.Text type="secondary" ellipsis className={styles.description} style={{ marginTop: space[1], fontSize: typography.fontSize.xs }}>
          <ComposerMatchText value={skill.description} query={query} skill />
        </Typography.Text>}
      </span>
      <Tooltip title={origin.title}>
        <span className={styles.tags} data-skill-scope={origin.scope} aria-label={origin.title}>
          {origin.tags.map((tag) => <BusinessTag key={tag} compact>{tag}</BusinessTag>)}
        </span>
      </Tooltip>
    </span>
  );
}
