// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Yeongyu Kim and senpi contributors

/** Recognize GPT-6.2 Astra/Sol models by ID or display name. */
export interface Model {
	readonly id: string;
	readonly name?: string;
}

function normalizeModelId(modelId: string): string {
	return modelId.toLowerCase().replace(/\s+/g, "-");
}

function hasGpt62Signal(value: string): boolean {
	// Match gpt[._-]?6[._-]2 (not gpt62) followed by -astra or -sol
	return /(?:^|[/@:._-])gpt[._-]?6[._-]2[._-](?:astra|sol)(?:$|[/@:._-])/.test(normalizeModelId(value));
}

export function isGpt62Model(model: Model): boolean {
	return hasGpt62Signal(model.id) || (model.name !== undefined && hasGpt62Signal(model.name));
}
