export interface TeamCollaborationConfig {
  team_id: number;
  system_prompt: string;
  inject_system_prompt: number | boolean;
  requirement_association_fields: RequirementAssociationField[];
  updated_by: string | null;
  updated_at: string | null;
}

export interface RequirementAssociationField {
  name: string;
  required: boolean;
}
