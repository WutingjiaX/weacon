export interface ChatInitiator {
  id: string;
  name?: string | null;
  email?: string | null;
  avatar?: string | null;
}

interface InitiatedChat {
  chat_id: string;
  parent_chat_id?: string | null;
  owner_sso_id?: string;
  owner_name?: string | null;
  owner_email?: string | null;
  owner_avatar?: string | null;
  inquiry_source_sso_id?: string | null;
  inquiry_source_name?: string | null;
  inquiry_source_email?: string | null;
  inquiry_source_avatar?: string | null;
  collaboration_role?: 'initiator' | 'recipient' | null;
  collaborator_sso_id?: string | null;
  collaborator_email?: string | null;
  collaborator_avatar?: string | null;
}

/** Resolve the human who initiated a chat, independently of its execution owner. */
export function resolveChatInitiators(chats: InitiatedChat[], viewer: ChatInitiator | null) {
  const byId = new Map(chats.map((chat) => [chat.chat_id, chat]));
  const initiators = new Map<string, ChatInitiator>();
  for (const chat of chats) {
    let source = chat;
    const seen = new Set([source.chat_id]);
    while (source.parent_chat_id) {
      const parent = byId.get(source.parent_chat_id);
      if (!parent || seen.has(parent.chat_id)) break;
      seen.add(parent.chat_id);
      source = parent;
    }
    let initiator: ChatInitiator | null = null;
    if (source.inquiry_source_sso_id) {
      initiator = { id: source.inquiry_source_sso_id, name: source.inquiry_source_name,
        email: source.inquiry_source_email, avatar: source.inquiry_source_avatar };
    } else if (source.collaboration_role === 'recipient' && source.collaborator_sso_id) {
      initiator = { id: source.collaborator_sso_id, email: source.collaborator_email,
        avatar: source.collaborator_avatar };
    } else if (source.collaboration_role === 'initiator' && viewer) {
      initiator = viewer;
    } else if (source.owner_sso_id) {
      initiator = { id: source.owner_sso_id, name: source.owner_name,
        email: source.owner_email, avatar: source.owner_avatar };
    }
    if (initiator) initiators.set(chat.chat_id, initiator);
  }
  return initiators;
}

export function hasOtherChatInitiator(initiators: Map<string, ChatInitiator>, viewer: ChatInitiator | null) {
  if (!viewer) return false;
  const ownIds = new Set([viewer.id, viewer.email].filter(Boolean).map((id) => id!.toLowerCase()));
  return [...initiators.values()].some((initiator) => ![initiator.id, initiator.email]
    .some((id) => id && ownIds.has(id.toLowerCase())));
}
