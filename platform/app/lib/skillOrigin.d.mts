export interface SkillOrigin {
  scope: 'system' | 'user' | 'project' | 'unknown';
  official?: boolean;
  plugin?: boolean;
  pluginName?: string;
}

export interface SkillOriginInput {
  origin?: SkillOrigin;
  scope?: string;
  location?: string;
  source?: string;
}

export function skillOriginPresentation(skill: SkillOriginInput): {
  scope: SkillOrigin['scope'];
  tags: string[];
  title: string;
};
