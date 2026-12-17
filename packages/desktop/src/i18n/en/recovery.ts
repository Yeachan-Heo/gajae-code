/** Which conversation a delivery-recovery card belongs to (`recovery.*`). */
export const recovery = {
	"recovery.conversation": "Conversation: {title}",
	"recovery.orphanNamed": "“{title}” is no longer in the conversation list.",
	"recovery.orphanUnnamed": "This conversation is no longer in the conversation list.",
	"recovery.orphanHint":
		"It may have been deleted, or its workspace closed. Copy the text if you still need it, then discard the record.",
	"recovery.orphanOutcomeUnknown":
		"Delivery recovery: the outcome is unknown. It may already have run; the app will not send it again.",
	"recovery.orphanFailed": "Delivery recovery: delivery failed. Some work may already have run.",
	"recovery.listedFailed":
		"Delivery recovery: delivery failed. Some work may already have run. Restore the draft to review its text in the message box, or discard the record.",
	"recovery.discardOrphan": "Discard record",
	"recovery.restoreFirst":
		"Restore the draft first. The outcome is unknown, so this record keeps the text until it is back in the message box.",
	"recovery.deleteDiscardsOne":
		"Deleting also discards 1 unsent message that is neither in the conversation nor back in the message box. Copy its text first if you still need it.",
	"recovery.deleteDiscards":
		"Deleting also discards {count} unsent messages that are neither in the conversation nor back in the message box. Copy their text first if you still need it.",
	"recovery.copyAllText": "Copy all text",
	"recovery.textsLabel": "Unsent messages",
	"recovery.messageNumber": "Message {index} of {count}",
	"recovery.copyBoundary": "--- Message {index} of {count} ---",
	"recovery.openConversation": "Open conversation",
	"recovery.copyText": "Copy text",
	"recovery.copied": "Text copied.",
	"recovery.copyFailed": "The text could not be copied. Select it above and copy it yourself.",
	"recovery.textLabel": "Unsent text",
	"recovery.showText": "Show the unsent text",
} as const;
