/** Exact public route family; sibling APIs keep their existing login gate. */
export function isPublicSessionExportPath(pathname) {
  return pathname === '/api/public/chat-session-exports'
    || /^\/api\/public\/chat-session-exports\/[0-9a-f-]{36}(?:\/file)?$/i.test(pathname);
}
