import { dlopen, FFIType, ptr, read } from "bun:ffi";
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

interface DarwinAclOps {
	getFile(path: string, type: number): number | bigint | null;
	setFile(path: string, type: number, acl: number | bigint): number;
	free(acl: number | bigint): number;
	errno(): number;
}

interface WindowsAclOps {
	getNamedSecurityInfoW(
		path: ReturnType<typeof ptr>,
		objectType: number,
		securityInfo: number,
		owner: ReturnType<typeof ptr>,
		group: ReturnType<typeof ptr>,
		dacl: ReturnType<typeof ptr>,
		sacl: ReturnType<typeof ptr>,
		descriptor: ReturnType<typeof ptr>,
	): number;
	setNamedSecurityInfoW(
		path: ReturnType<typeof ptr>,
		objectType: number,
		securityInfo: number,
		owner: number | bigint | null,
		group: number | bigint | null,
		dacl: number | bigint | null,
		sacl: number | bigint | null,
	): number;
	getSecurityDescriptorControl(
		descriptor: number,
		control: ReturnType<typeof ptr>,
		revision: ReturnType<typeof ptr>,
	): number;
	localFree(pointer: number): number | bigint;
	lastError(): number;
}

const ACL_TYPE_EXTENDED = 0x00000100;
const ACL_ERRNO_NO_ACL = 2;
const SE_FILE_OBJECT = 1;
const DACL_SECURITY_INFORMATION = 0x00000004;
const PROTECTED_DACL_SECURITY_INFORMATION = 0x80000000;
const UNPROTECTED_DACL_SECURITY_INFORMATION = 0x20000000;
const SE_DACL_PROTECTED = 0x1000;

let xattrOpsCache: XattrOps | undefined;
let darwinAclOpsCache: DarwinAclOps | undefined;
let windowsAclOpsCache: WindowsAclOps | undefined;

function darwinAclOps(): DarwinAclOps {
	if (darwinAclOpsCache) return darwinAclOpsCache;
	const lib = dlopen("/usr/lib/libSystem.B.dylib", {
		acl_get_file: { args: [FFIType.cstring, FFIType.i32], returns: FFIType.ptr },
		acl_set_file: { args: [FFIType.cstring, FFIType.i32, FFIType.ptr], returns: FFIType.i32 },
		acl_free: { args: [FFIType.ptr], returns: FFIType.i32 },
		__error: { args: [], returns: FFIType.ptr },
	});
	const symbols = lib.symbols as unknown as {
		acl_get_file: (path: string, type: number) => number | bigint | null;
		acl_set_file: (path: string, type: number, acl: number | bigint) => number;
		acl_free: (acl: number | bigint) => number;
		__error: () => ErrnoPointer;
	};
	const errnoPointer = symbols.__error();
	darwinAclOpsCache = {
		getFile: (path, type) => symbols.acl_get_file(path, type),
		setFile: (path, type, acl) => symbols.acl_set_file(path, type, acl),
		free: acl => symbols.acl_free(acl),
		errno: () => read.i32(errnoPointer),
	};
	return darwinAclOpsCache;
}

function copyDarwinAcl(source: string, target: string): void {
	const ops = darwinAclOps();
	const acl = ops.getFile(source, ACL_TYPE_EXTENDED);
	if (!acl) {
		const err = ops.errno();
		if (err === ACL_ERRNO_NO_ACL) return;
		throw new Error(`failed to read destination ACL: errno ${err}`);
	}
	try {
		if (ops.setFile(target, ACL_TYPE_EXTENDED, acl) !== 0) {
			throw new Error(`failed to preserve destination ACL: errno ${ops.errno()}`);
		}
	} finally {
		ops.free(acl);
	}
}

function widePath(value: string): Buffer {
	return Buffer.from(`${value}\0`, "utf16le");
}

function windowsAclOps(): WindowsAclOps {
	if (windowsAclOpsCache) return windowsAclOpsCache;
	const advapi32 = dlopen("advapi32.dll", {
		GetNamedSecurityInfoW: {
			args: [FFIType.ptr, FFIType.i32, FFIType.u32, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr],
			returns: FFIType.u32,
		},
		SetNamedSecurityInfoW: {
			args: [FFIType.ptr, FFIType.i32, FFIType.u32, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr],
			returns: FFIType.u32,
		},
		GetSecurityDescriptorControl: {
			args: [FFIType.ptr, FFIType.ptr, FFIType.ptr],
			returns: FFIType.i32,
		},
	});
	const kernel32 = dlopen("kernel32.dll", {
		LocalFree: { args: [FFIType.ptr], returns: FFIType.ptr },
		GetLastError: { args: [], returns: FFIType.u32 },
	});
	const advapiSymbols = advapi32.symbols as unknown as {
		GetNamedSecurityInfoW: (
			path: ReturnType<typeof ptr>,
			objectType: number,
			securityInfo: number,
			owner: ReturnType<typeof ptr>,
			group: ReturnType<typeof ptr>,
			dacl: ReturnType<typeof ptr>,
			sacl: ReturnType<typeof ptr>,
			descriptor: ReturnType<typeof ptr>,
		) => number;
		SetNamedSecurityInfoW: (
			path: ReturnType<typeof ptr>,
			objectType: number,
			securityInfo: number,
			owner: number | bigint | null,
			group: number | bigint | null,
			dacl: number | bigint | null,
			sacl: number | bigint | null,
		) => number;
		GetSecurityDescriptorControl: (
			descriptor: number,
			control: ReturnType<typeof ptr>,
			revision: ReturnType<typeof ptr>,
		) => number;
	};
	const kernelSymbols = kernel32.symbols as unknown as {
		LocalFree: (pointer: number) => number | bigint;
		GetLastError: () => number;
	};
	windowsAclOpsCache = {
		getNamedSecurityInfoW: (path, objectType, securityInfo, owner, group, dacl, sacl, descriptor) =>
			advapiSymbols.GetNamedSecurityInfoW(path, objectType, securityInfo, owner, group, dacl, sacl, descriptor),
		setNamedSecurityInfoW: (path, objectType, securityInfo, owner, group, dacl, sacl) =>
			advapiSymbols.SetNamedSecurityInfoW(path, objectType, securityInfo, owner, group, dacl, sacl),
		getSecurityDescriptorControl: (descriptor, control, revision) =>
			advapiSymbols.GetSecurityDescriptorControl(descriptor, control, revision),
		localFree: pointer => kernelSymbols.LocalFree(pointer),
		lastError: () => kernelSymbols.GetLastError(),
	};
	return windowsAclOpsCache;
}

function copyWindowsDacl(source: string, target: string): void {
	const ops = windowsAclOps();
	const sourceWide = widePath(source);
	const targetWide = widePath(target);
	const owner = new BigUint64Array(1);
	const group = new BigUint64Array(1);
	const dacl = new BigUint64Array(1);
	const sacl = new BigUint64Array(1);
	const descriptor = new BigUint64Array(1);
	const status = ops.getNamedSecurityInfoW(
		ptr(sourceWide),
		SE_FILE_OBJECT,
		DACL_SECURITY_INFORMATION,
		ptr(owner),
		ptr(group),
		ptr(dacl),
		ptr(sacl),
		ptr(descriptor),
	);
	if (status !== 0) {
		throw new Error(`failed to read destination security descriptor: Windows error ${status}`);
	}
	const descriptorPtr = descriptor[0];
	if (!descriptorPtr) {
		throw new Error("failed to read destination security descriptor: empty descriptor");
	}
	try {
		const control = new Uint16Array(1);
		const revision = new Uint32Array(1);
		if (ops.getSecurityDescriptorControl(Number(descriptorPtr), ptr(control), ptr(revision)) === 0) {
			throw new Error(`failed to inspect destination security descriptor: Windows error ${ops.lastError()}`);
		}
		const protectedDacl = (control[0]! & SE_DACL_PROTECTED) !== 0;
		const securityInfo =
			DACL_SECURITY_INFORMATION |
			(protectedDacl ? PROTECTED_DACL_SECURITY_INFORMATION : UNPROTECTED_DACL_SECURITY_INFORMATION);
		const daclPtr = dacl[0];
		const applied = ops.setNamedSecurityInfoW(
			ptr(targetWide),
			SE_FILE_OBJECT,
			securityInfo,
			null,
			null,
			daclPtr ? Number(daclPtr) : null,
			null,
		);
		if (applied !== 0) {
			throw new Error(`failed to preserve destination ACL: Windows error ${applied}`);
		}
	} finally {
		ops.localFree(Number(descriptorPtr));
	}
}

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
	if (process.platform === "win32") {
		copyWindowsDacl(source, target);
		return;
	}
	const ops = xattrOps();

	let names: string[] = [];
	let listSize = ops.listXattr(source, null, 0);
	if (listSize < 0) {
		const err = ops.errno();
		if (!NO_XATTR_ERRNOS.has(err)) {
			throw new Error(`failed to read destination extended attributes: errno ${err}`);
		}
	} else if (listSize > 0) {
		const listBuffer = Buffer.alloc(listSize);
		listSize = ops.listXattr(source, listBuffer, listSize);
		if (listSize < 0) {
			const err = ops.errno();
			if (!NO_XATTR_ERRNOS.has(err)) {
				throw new Error(`failed to read destination extended attributes: errno ${err}`);
			}
		} else {
			names = listBuffer.subarray(0, listSize).toString("utf8").split("\0");
		}
	}
	for (const name of names) {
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
	if (process.platform === "darwin") copyDarwinAcl(source, target);
}
