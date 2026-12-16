export interface TeamScript {
  id: number;
  team_id: number;
  name: string;
  description: string | null;
  content: string;
  created_by: string;
  created_at: string;
  updated_at: string;
}

export interface TeamScriptInput {
  name: string;
  description?: string | null;
  content: string;
}
