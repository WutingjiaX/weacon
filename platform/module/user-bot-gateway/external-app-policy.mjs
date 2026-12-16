/**
 * External Feishu Bots have no Weacon SSO identity, so they always use the
 * existing cross-team observer gate.
 *
 * @param {{
 *   chatType: 'p2p' | 'group',
 *   mentionedBot: boolean,
 *   allowGroupMentionsFromOthers: boolean,
 *   allowCrossTeamGroupMentions: boolean,
 * }} input
 */
export function externalAppMentionAllowed(input) {
	return input.chatType === 'group'
		&& input.mentionedBot
		&& input.allowGroupMentionsFromOthers
		&& input.allowCrossTeamGroupMentions;
}
