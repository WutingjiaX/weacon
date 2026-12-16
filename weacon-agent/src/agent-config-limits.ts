// Keep CLI imports, the local broker and Task materialization on the same limits.
export const MAX_AGENT_FILE_BYTES = 10 * 1024 * 1024;
export const MAX_AGENT_SKILLS_BYTES = 50 * 1024 * 1024;
export const MAX_AGENT_SKILL_FILES = 2000;
export const MAX_AGENT_ZIP_BYTES = 100 * 1024 * 1024;
// AGENTS.md + skills + optional agent.json.
export const MAX_AGENT_BUNDLE_BYTES = 70 * 1024 * 1024;
export const MAX_AGENT_BUNDLE_FILES = MAX_AGENT_SKILL_FILES + 2;
export const MAX_AGENT_DIRECTORIES = 4000;
export const MAX_AGENT_ZIP_ENTRIES = 20480;
// JSON control characters may expand sixfold, plus request metadata.
export const MAX_AGENT_CONFIG_BODY_BYTES = 400 * 1024 * 1024;
