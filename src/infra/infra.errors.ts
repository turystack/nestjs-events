/**
 * A problem the user has to fix in their handlers, `.env` or AWS setup.
 * The CLI prints the message alone, without a stack trace.
 */
export class InfraError extends Error {
	constructor(
		message: string,
		readonly details: string[] = [],
	) {
		super(message)
		this.name = 'InfraError'
	}
}
