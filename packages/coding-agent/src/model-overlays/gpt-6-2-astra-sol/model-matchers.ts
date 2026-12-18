// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Yeongyu Kim and senpi contributors

/** Recognize GPT-6.2 Astra/Sol and GPT-6.3 Astra by ID or display name. */
export interface Model {
	readonly id: string;
	readonly name?: string;
}

function normalizeModelId(modelId: string): string {
	return modelId.toLowerCase().replace(/\s+/g, "-");
}

function hasGpt62Signal(value: string): boolean {
	return /(?:^|[/@:._-])gpt[._-]?6(?:(?:[._-]2|2)[._-](?:astra|sol)|(?:[._-]3|3)[._-]astra)(?:$|[/@:._-])/.test(
		normalizeModelId(value),
	);
}

export function isGpt62Model(model: Model): boolean {
	return hasGpt62Signal(model.id) || (model.name !== undefined && hasGpt62Signal(model.name));
}
