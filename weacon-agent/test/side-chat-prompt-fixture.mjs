// Arbitrary server-owned copy: Agent production code must not supply these words.
export const sideChatPrompt = (version = 'v1') => ({
  available: `platform-${version}: 这是主对话旁的一个侧边对话。主记录位于 {{mainSessionPath}}。如有必要，可以按需读取。`,
  noSession: `platform-${version}: 这是主对话旁的一个侧边对话。主对话尚未生成原生 session。`,
  notFound: `platform-${version}: 这是主对话旁的一个侧边对话。未找到主对话记录。`,
  unavailable: `platform-${version}: 这是主对话旁的一个侧边对话。平台未提供主会话标识。`,
});
