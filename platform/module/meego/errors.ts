export class MeegoError extends Error {
	constructor(message: string, readonly status = 502, readonly code = 'MEEGO_UPSTREAM_ERROR') {
		super(message);
		this.name = 'MeegoError';
	}
}
