/** The clear took effect, but publishing one or more held IRC exchanges failed. */
export class ContextClearDeliveryError extends AggregateError {}

/** Report committed clears without sending private persistence errors to remote callers. */
export async function clearContextForCommand(session: { clearContext(): Promise<boolean> }): Promise<{
	cleared: boolean;
	warning?: string;
}> {
	try {
		return { cleared: await session.clearContext() };
	} catch (error) {
		if (!(error instanceof ContextClearDeliveryError)) throw error;
		const count = error.errors.length;
		return { cleared: true, warning: `Could not save ${count} IRC ${count === 1 ? "exchange" : "exchanges"}.` };
	}
}
