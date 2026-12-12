import { ndJsonStream, type Stream } from "@agentclientprotocol/sdk";

/**
 * The ACP SDK ends the whole connection when one incoming message passes its
 * 32 MiB default. The agent CLI here is a child process gjc launched, and one
 * update can carry an entire tool result or image, so the cap only guards
 * against a runaway stream rather than limiting real output.
 */
export const ACP_CHILD_MAX_MESSAGE_BYTES = 512 * 1024 * 1024;

/** Newline-delimited JSON transport to an agent CLI's stdio. */
export function acpChildStream(output: WritableStream<Uint8Array>, input: ReadableStream<Uint8Array>): Stream {
	return ndJsonStream(output, input, { maxMessageBytes: ACP_CHILD_MAX_MESSAGE_BYTES });
}
