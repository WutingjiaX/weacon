/** A JSON-RPC error response is distinct from a transport failure or timeout. */
export class AppServerResponseError extends Error {
  constructor(message: string, readonly code?: number) { super(message); }
}
