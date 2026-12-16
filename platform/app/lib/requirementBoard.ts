import type { RequirementViewChat, RequirementViewTask } from '@/module/teams/types';
import { chatBoardItems, type ChatBoardItem } from './chatBoard';

export type RequirementBoardItem = ChatBoardItem<RequirementViewChat, RequirementViewTask>;

export function requirementBoardItems(tasks: RequirementViewTask[], requirementId: number): RequirementBoardItem[] {
  return chatBoardItems(tasks.filter((task) => task.requirement_id === requirementId));
}

export { groupChatBoardItems as groupRequirementChats } from './chatBoard';
