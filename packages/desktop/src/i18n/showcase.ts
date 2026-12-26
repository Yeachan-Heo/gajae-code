import { showcase } from "./en/showcase";
import { type MessageKey as AppMessageKey, interpolate, type MessageParams, t as translate } from "./index";

export type MessageKey = keyof typeof showcase | AppMessageKey;

function isShowcaseKey(key: string): key is keyof typeof showcase {
	return Object.hasOwn(showcase, key);
}

export function t(key: MessageKey, params?: MessageParams): string {
	return isShowcaseKey(key) ? interpolate(showcase[key], params) : translate(key, params);
}
