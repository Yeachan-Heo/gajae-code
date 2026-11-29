/**
 * Approval phrase detection for chat-based execution approval.
 * Supports both English and translated labels for explicit approval of pending execution gates.
 */

/** Approval phrases in multiple languages, normalized for comparison. */
const APPROVAL_PHRASES_NORMALIZED: Set<string> = new Set([
	// English
	"approve",
	"approved",
	"approving",
	"approve execution",
	"execute",
	"yes",
	"go",
	"ok",
	"okay",
	"sure",
	"proceed",
	"proceed now",
	"start",
	"run now",
	"do it",
	"let's go",
	"go ahead",
	"go for it",
	"just do it",
	"ready",
	"i'm ready",
	"im ready",
	"let's proceed",
	"lets proceed",
	"confirmed",
	"confirm",

	// Korean
	"승인", // approve
	"승인합니다", // I approve
	"승인해", // approve (informal)
	"실행", // execute
	"실행해", // execute (informal)
	"네", // yes
	"예", // yes (formal)
	"그래", // okay (casual)
	"좋아", // okay (casual)
	"ㄱㄱ", // go (slang)
	"ㄱ", // go (slang)
	"괜찮아", // okay
	"준비됐어", // ready
	"준비됐습니다", // ready (formal)

	// Chinese (Simplified)
	"批准", // approve
	"同意", // approve/agree
	"执行", // execute
	"开始", // start
	"好", // okay
	"是", // yes
	"可以", // okay
	"准备好", // ready
	"行", // okay (casual)
	"就这样", // just do it

	// Chinese (Traditional)
	"批准", // approve
	"同意", // approve/agree
	"執行", // execute
	"開始", // start
	"好", // okay
	"是", // yes
	"可以", // okay
	"準備好", // ready
	"行", // okay (casual)

	// Japanese
	"承認", // approve
	"実行", // execute
	"はじめる", // start
	"始める", // start
	"いいよ", // okay
	"了解", // understood
	"わかりました", // understood
	"わかった", // understood
	"はい", // yes
	"そうですね", // that's right
	"準備できた", // ready
	"準備完了", // ready
]);

/**
 * Check if a user message is an approval phrase.
 * Normalizes the text and compares against known approval phrases.
 * @param text The user message text to check
 * @returns true if the text is a recognized approval phrase
 */
export function isApprovalPhrase(text: string | undefined): boolean {
	if (!text || typeof text !== "string") return false;

	// Normalize: trim whitespace, convert to lowercase, remove common punctuation
	const normalized = text
		.trim()
		.toLowerCase()
		.replace(/[.!?;,]*$/g, "") // Remove trailing punctuation
		.replace(/^[.!?;,]*/g, "") // Remove leading punctuation
		.trim();

	// Check for exact match
	if (APPROVAL_PHRASES_NORMALIZED.has(normalized)) return true;

	// Also check for the ask option label patterns with possible variations
	// These are the standard ask option labels that indicate approval
	const executePatterns = [/^\s*execute\s+with\s+ultragoal/i, /^\s*execute\s+ultragoal/i];

	for (const pattern of executePatterns) {
		if (pattern.test(text)) return true;
	}

	return false;
}

/**
 * Extract an approval phrase's normalized form for consistent recording.
 * Returns the canonical form of the approval phrase if recognized, undefined otherwise.
 */
export function getApprovalPhraseCanonical(text: string | undefined): string | undefined {
	if (!text || typeof text !== "string") return undefined;

	const normalized = text
		.trim()
		.toLowerCase()
		.replace(/[.!?;,]*$/g, "")
		.replace(/^[.!?;,]*/g, "")
		.trim();

	if (APPROVAL_PHRASES_NORMALIZED.has(normalized)) {
		return normalized;
	}

	return undefined;
}
