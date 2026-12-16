import { buildPlatformActionFooter, buildPlatformLink } from './card-elements.ts';

const WEACON_LOGIN_URL = (process.env.WEACON_PUBLIC_URL || 'http://127.0.0.1:4600/weacon');

interface AccessGuidanceInput {
  card_kind: string;
  card_state: string;
  chat_type: string | null;
  sender_kind: string | null;
  sender_open_id: string | null;
}

/** Presentation only: retain the original failure and all existing admission checks. */
export function buildUserBotAccessGuidanceCard(
  row: AccessGuidanceInput,
  content: string,
  ownerOpenId: string | null,
): Record<string, unknown> | null {
  if (row.card_kind !== 'turn' || row.card_state !== 'error' || row.chat_type !== 'group'
    || row.sender_kind !== 'user' || !row.sender_open_id || row.sender_open_id === ownerOpenId) return null;

  const missingAccount = content.trim() === '未找到对应的 Weacon 用户，请先登录平台后重试。';
  // Legacy TEAM_NOT_FOUND also covers archived spaces and deleted requirements.
  // Avoid claiming that the space is missing or that membership is the proven cause.
  const inaccessibleSpace = /^(?:消息处理失败：|执行失败：)?团队不存在(?:\n\n请完成配置之后，重新发起对话～)?$/.test(content.trim());
  if (!missingAccount && !inaccessibleSpace) return null;

  const owner = ownerOpenId && /^ou_[A-Za-z0-9_-]+$/.test(ownerOpenId)
    ? `<at id=${ownerOpenId}></at>` : 'Bot 所有者';
  const title = '先登录，再加入开发空间';
  return {
    schema: '2.0',
    config: { update_multi: true, summary: { content: title } },
    header: {
      title: { tag: 'plain_text', content: title },
      subtitle: { tag: 'plain_text', content: '完成以下两步，即可重新发起协作' },
      template: 'orange',
    },
    body: {
      direction: 'vertical',
      elements: [
        { tag: 'markdown', content: missingAccount
          ? '还没有找到你的 Weacon 账号，请先登录，再申请加入本群对应的开发空间。'
          : '暂时无法访问本群对应的开发空间，请先完成登录并确认已加入。' },
        { tag: 'hr' },
        { tag: 'markdown', content: '**① 登录 Weacon**\n点击底部文字链接，使用企业账号完成一次登录。已登录可直接进行下一步。' },
        { tag: 'markdown', content: `**② 邀请加入开发空间**\n登录后，请联系 ${owner}（Bot 所有者），邀请你加入**本群对应的开发空间**。` },
        { tag: 'hr' },
        { tag: 'markdown', content: '加入后，回到本群重新 **@ Bot** 发送消息即可。' },
        { tag: 'markdown', text_size: 'notation', content: '如已加入仍无法使用，请 Bot 所有者检查开发空间状态与群聊绑定。' },
        ...buildPlatformActionFooter([buildPlatformLink(WEACON_LOGIN_URL, '前往 Weacon 登录')]),
      ],
    },
  };
}
