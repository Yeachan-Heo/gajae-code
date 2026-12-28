import { dlopen, FFIType, ptr } from "bun:ffi";
import * as fs from "node:fs";
import * as path from "node:path";

const WINDOWS_PATH_CAPACITY_FLOOR = 260;

function windowsShortPathName(file: string): string | undefined {
	try {
		const kernel32 = dlopen("kernel32.dll", {
			GetShortPathNameW: { args: [FFIType.ptr, FFIType.ptr, FFIType.u32], returns: FFIType.u32 },
		});
		try {
			const input = new Uint16Array(file.length + 1);
			for (let index = 0; index < file.length; index++) input[index] = file.charCodeAt(index);
			let capacity = Math.max(WINDOWS_PATH_CAPACITY_FLOOR, file.length + 1);
			for (let attempt = 0; attempt < 4; attempt++) {
				const output = new Uint16Array(capacity);
				const length = kernel32.symbols.GetShortPathNameW(ptr(input), ptr(output), capacity);
				if (length === 0) return undefined;
				if (length >= capacity) {
					capacity = length + 1;
					continue;
				}
				return Buffer.from(output.buffer, output.byteOffset, length * 2).toString("utf16le");
			}
			return undefined;
		} finally {
			kernel32.close();
		}
	} catch {
		return undefined;
	}
}

/**
 * Resolve the Windows 8.3 leaf alias of an existing single-link regular transcript file
 * under its canonical parent, without following a symlinked leaf. Returns undefined
 * outside Windows or when the API is unavailable, there is no distinct alias, or the
 * alias cannot be proven to name the same file.
 */
export function windowsTranscriptShortName(file: string): string | undefined {
	if (process.platform !== "win32") return undefined;
	try {
		const originalPath = path.resolve(file);
		const original = fs.lstatSync(originalPath, { bigint: true });
		if (!original.isFile() || original.isSymbolicLink() || original.nlink !== 1n) return undefined;
		const parent = fs.realpathSync.native(path.dirname(originalPath));
		const leaf = path.basename(originalPath);
		const shortPath = windowsShortPathName(path.join(parent, leaf));
		if (shortPath === undefined) return undefined;
		const shortLeaf = path.basename(shortPath);
		if (!shortLeaf || shortLeaf.toLowerCase() === leaf.toLowerCase()) return undefined;
		const alternate = path.join(parent, shortLeaf);
		const alternateStat = fs.lstatSync(alternate, { bigint: true });
		if (
			!alternateStat.isFile() ||
			alternateStat.isSymbolicLink() ||
			alternateStat.nlink !== 1n ||
			alternateStat.dev !== original.dev ||
			alternateStat.ino !== original.ino ||
			alternateStat.size !== original.size ||
			alternateStat.mtimeNs !== original.mtimeNs
		)
			return undefined;
		return alternate;
	} catch {
		return undefined;
	}
}
