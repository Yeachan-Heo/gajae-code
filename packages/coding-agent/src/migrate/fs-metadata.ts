import { dlopen, FFIType, read } from "bun:ffi";
import * as os from "node:os";

interface XattrOps {
	listXattr(path: string, buffer: Buffer | null, size: number): number;
	getXattr(path: string, name: string, buffer: Buffer | null, size: number): number;
	setXattr(path: string, name: string, buffer: Buffer | null, size: number): number;
	errno(): number;
}

type ErrnoPointer = Parameters<typeof read.i32>[0];

const errnoConstants = os.constants.errno as Record<string, number | undefined>;
const NO_XATTR_ERRNOS = new Set(
	[errnoConstants.ENODATA, errnoConstants.ENOATTR, errnoConstants.EOPNOTSUPP, errnoConstants.ENOTSUP].filter(
		(value): value is number => value !== undefined,
	),
);

let xattrOpsCache: XattrOps | undefined;

function xattrOps(): XattrOps {
	if (xattrOpsCache) return xattrOpsCache;
	if (process.platform === "linux") {
		const lib = dlopen("libc.so.6", {
			llistxattr: {
				args: [FFIType.cstring, FFIType.ptr, FFIType.u64],
				returns: FFIType.i64,
			},
			lgetxattr: {
				args: [FFIType.cstring, FFIType.cstring, FFIType.ptr, FFIType.u64],
				returns: FFIType.i64,
			},
			lsetxattr: {
				args: [FFIType.cstring, FFIType.cstring, FFIType.ptr, FFIType.u64, FFIType.i32],
				returns: FFIType.i32,
			},
			__errno_location: { args: [], returns: FFIType.ptr },
		});
		const symbols = lib.symbols as unknown as {
			llistxattr: (path: string, buffer: Buffer | null, size: number) => number | bigint;
			lgetxattr: (path: string, name: string, buffer: Buffer | null, size: number) => number | bigint;
			lsetxattr: (path: string, name: string, buffer: Buffer | null, size: number, flags: number) => number;
			__errno_location: () => ErrnoPointer;
		};
		const errnoPointer = symbols.__errno_location();
		xattrOpsCache = {
			listXattr: (path, buffer, size) => Number(symbols.llistxattr(path, buffer, size)),
			getXattr: (path, name, buffer, size) => Number(symbols.lgetxattr(path, name, buffer, size)),
			setXattr: (path, name, buffer, size) => symbols.lsetxattr(path, name, buffer, size, 0),
			errno: () => read.i32(errnoPointer),
		};
		return xattrOpsCache;
	}
	if (process.platform === "darwin") {
		const lib = dlopen("/usr/lib/libSystem.B.dylib", {
			listxattr: {
				args: [FFIType.cstring, FFIType.ptr, FFIType.u64, FFIType.i32],
				returns: FFIType.i64,
			},
			getxattr: {
				args: [FFIType.cstring, FFIType.cstring, FFIType.ptr, FFIType.u64, FFIType.u32, FFIType.i32],
				returns: FFIType.i64,
			},
			setxattr: {
				args: [FFIType.cstring, FFIType.cstring, FFIType.ptr, FFIType.u64, FFIType.u32, FFIType.i32],
				returns: FFIType.i32,
			},
			__error: { args: [], returns: FFIType.ptr },
		});
		const symbols = lib.symbols as unknown as {
			listxattr: (path: string, buffer: Buffer | null, size: number, options: number) => number | bigint;
			getxattr: (
				path: string,
				name: string,
				buffer: Buffer | null,
				size: number,
				position: number,
				options: number,
			) => number | bigint;
			setxattr: (
				path: string,
				name: string,
				buffer: Buffer | null,
				size: number,
				position: number,
				options: number,
			) => number;
			__error: () => ErrnoPointer;
		};
		const errnoPointer = symbols.__error();
		xattrOpsCache = {
			listXattr: (path, buffer, size) => Number(symbols.listxattr(path, buffer, size, 1)),
			getXattr: (path, name, buffer, size) => Number(symbols.getxattr(path, name, buffer, size, 0, 1)),
			setXattr: (path, name, buffer, size) => symbols.setxattr(path, name, buffer, size, 0, 0),
			errno: () => read.i32(errnoPointer),
		};
		return xattrOpsCache;
	}
	throw new Error(`cannot preserve destination access control metadata on ${process.platform}`);
}

/**
 * Copy the destination's extended attributes (including POSIX ACLs) onto a
 * replacement inode before publication. Fails closed when security metadata
 * cannot be read or applied.
 */
export function copyExtendedAttributes(source: string, target: string): void {
	if (process.platform === "win32") return;
	const ops = xattrOps();

	let listSize = ops.listXattr(source, null, 0);
	if (listSize < 0) {
		const err = ops.errno();
		if (NO_XATTR_ERRNOS.has(err)) return;
		throw new Error(`failed to read destination extended attributes: errno ${err}`);
	}
	if (listSize === 0) return;
	const listBuffer = Buffer.alloc(listSize);
	listSize = ops.listXattr(source, listBuffer, listSize);
	if (listSize < 0) {
		const err = ops.errno();
		if (NO_XATTR_ERRNOS.has(err)) return;
		throw new Error(`failed to read destination extended attributes: errno ${err}`);
	}
	for (const name of listBuffer.subarray(0, listSize).toString("utf8").split("\0")) {
		if (!name) continue;
		let valueSize = ops.getXattr(source, name, null, 0);
		if (valueSize < 0) {
			const err = ops.errno();
			throw new Error(`failed to read destination extended attribute "${name}": errno ${err}`);
		}
		const value = valueSize === 0 ? null : Buffer.alloc(valueSize);
		if (valueSize > 0) {
			valueSize = ops.getXattr(source, name, value, valueSize);
			if (valueSize < 0) {
				const err = ops.errno();
				throw new Error(`failed to read destination extended attribute "${name}": errno ${err}`);
			}
		}
		if (ops.setXattr(target, name, value, valueSize) < 0) {
			const err = ops.errno();
			throw new Error(`failed to preserve destination extended attribute "${name}": errno ${err}`);
		}
	}
}
