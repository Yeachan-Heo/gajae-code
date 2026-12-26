import { dlopen, FFIType, ptr, read } from "bun:ffi";
import * as nodeCrypto from "node:crypto";
import * as fsSync from "node:fs";
import * as os from "node:os";

export interface XattrOps {
	listXattr(path: string, buffer: Buffer | null, size: number): number;
	getXattr(path: string, name: string, buffer: Buffer | null, size: number): number;
	setXattr(path: string, name: string, buffer: Buffer | null, size: number): number;
	removeXattr(path: string, name: string): number;
	errno(): number;
}

export const FsMetadataTestHooks: {
	xattrOps?: XattrOps;
	windowsAclOps?: WindowsAclOps;
	windowsStreamOps?: WindowsStreamOps;
	windowsFileOps?: WindowsFileOps;
} = {};

type ErrnoPointer = Parameters<typeof read.i32>[0];

const errnoConstants = os.constants.errno as Record<string, number | undefined>;
const NO_XATTR_ERRNOS = new Set(
	[errnoConstants.ENODATA, errnoConstants.ENOATTR, errnoConstants.EOPNOTSUPP, errnoConstants.ENOTSUP].filter(
		(value): value is number => value !== undefined,
	),
);

interface DarwinAclOps {
	getFd(fd: number): number | bigint | null;
	setFd(fd: number, acl: number | bigint): number;
	init(count: number): number | bigint | null;
	getEntry(acl: number | bigint, entryId: number, entry: BigUint64Array): number;
	toText(acl: number | bigint): string | null;
	free(acl: number | bigint): number;
	errno(): number;
}

interface XattrAccessor {
	listXattr(buffer: Buffer | null, size: number): number;
	getXattr(name: string, buffer: Buffer | null, size: number): number;
	setXattr(name: string, buffer: Buffer | null, size: number): number;
	removeXattr(name: string): number;
	errno(): number;
}

interface FdXattrOps {
	flistxattr(fd: number, buffer: Buffer | null, size: number): number;
	fgetxattr(fd: number, name: string, buffer: Buffer | null, size: number): number;
	fsetxattr(fd: number, name: string, buffer: Buffer | null, size: number): number;
	fremovexattr(fd: number, name: string): number;
	errno(): number;
}

export interface WindowsAclOps {
	getNamedSecurityInfoW(
		path: string,
		objectType: number,
		securityInfo: number,
		owner: BigUint64Array,
		group: BigUint64Array,
		dacl: BigUint64Array,
		sacl: BigUint64Array,
		descriptor: BigUint64Array,
	): number;
	setNamedSecurityInfoW(
		path: string,
		objectType: number,
		securityInfo: number,
		owner: number | bigint | null,
		group: number | bigint | null,
		dacl: number | bigint | null,
		sacl: number | bigint | null,
	): number;
	getSecurityDescriptorControl(descriptor: number, control: Uint16Array, revision: Uint32Array): number;
	setRestrictiveDacl(path: string): void;
	localFree(pointer: number): number | bigint;
	lastError(): number;
}

export interface WindowsFileOps {
	getFileAttributesW(path: string): number;
	setFileAttributesW(path: string, attributes: number): number;
	lastError(): number;
}

export interface WindowsStreamOps {
	findFirstStreamW(
		path: ReturnType<typeof ptr>,
		infoLevel: number,
		findStreamData: ReturnType<typeof ptr>,
		flags: number,
	): number | bigint | null;
	findNextStreamW(handle: number, findStreamData: ReturnType<typeof ptr>): number;
	findClose(handle: number): number;
	createFileW(
		path: ReturnType<typeof ptr>,
		desiredAccess: number,
		shareMode: number,
		securityAttributes: ReturnType<typeof ptr> | null,
		creationDisposition: number,
		flagsAndAttributes: number,
		templateFile: ReturnType<typeof ptr> | null,
	): number | bigint | null;
	readFile(
		handle: number,
		buffer: ReturnType<typeof ptr>,
		bytesToRead: number,
		bytesRead: ReturnType<typeof ptr>,
		overlapped: ReturnType<typeof ptr> | null,
	): number;
	writeFile(
		handle: number,
		buffer: ReturnType<typeof ptr>,
		bytesToWrite: number,
		bytesWritten: ReturnType<typeof ptr>,
		overlapped: ReturnType<typeof ptr> | null,
	): number;
	closeHandle(handle: number): number;
	lastError(): number;
}

const ACL_FIRST_ENTRY = 0;
const ACL_ERRNO_NO_ACL = 2;
const ACL_ERRNO_INVALID_ARGUMENT = 22;
const ACL_ERRNO_UNSUPPORTED = 45;
const POSIX_ACCESS_ACL_XATTR = "system.posix_acl_access";
const POSIX_ACL_VERSION = 2;
const POSIX_ACL_USER_OBJ = 0x01;
const POSIX_ACL_USER = 0x02;
const POSIX_ACL_GROUP = 0x08;
const POSIX_ACL_MASK = 0x10;
const POSIX_ACL_OTHER = 0x20;
const SE_FILE_OBJECT = 1;
const OWNER_SECURITY_INFORMATION = 0x00000001;
const GROUP_SECURITY_INFORMATION = 0x00000002;
const DACL_SECURITY_INFORMATION = 0x00000004;
const SACL_SECURITY_INFORMATION = 0x00000008;
const PROTECTED_DACL_SECURITY_INFORMATION = 0x80000000;
const UNPROTECTED_DACL_SECURITY_INFORMATION = 0x20000000;
const PROTECTED_SACL_SECURITY_INFORMATION = 0x40000000;
const UNPROTECTED_SACL_SECURITY_INFORMATION = 0x10000000;
const SE_DACL_PROTECTED = 0x1000;
const SE_SACL_PROTECTED = 0x2000;
const ERROR_PRIVILEGE_NOT_HELD = 1314;

let xattrOpsCache: XattrOps | undefined;
let fdXattrOpsCache: FdXattrOps | undefined;
let darwinAclOpsCache: DarwinAclOps | undefined;
let windowsAclOpsCache: WindowsAclOps | undefined;
let windowsStreamOpsCache: WindowsStreamOps | undefined;
let windowsFileOpsCache: WindowsFileOps | undefined;

const WIN32_FIND_STREAM_DATA_CHARS = 260 + 36;
const ERROR_HANDLE_EOF = 38;
const ERROR_FILE_NOT_FOUND = 2;
const ERROR_INVALID_PARAMETER = 87;
const GENERIC_READ = 0x80000000;
const GENERIC_WRITE = 0x40000000;
const FILE_SHARE_READ = 0x00000001;
const FILE_SHARE_WRITE = 0x00000002;
const FILE_SHARE_DELETE = 0x00000004;
const OPEN_EXISTING = 3;
const CREATE_ALWAYS = 2;
const FILE_ATTRIBUTE_NORMAL = 0x00000080;
const FILE_ATTRIBUTE_TEMPORARY = 0x00000100;
const FILE_ATTRIBUTE_OFFLINE = 0x00001000;
const FILE_ATTRIBUTE_NOT_CONTENT_INDEXED = 0x00002000;
const FILE_ATTRIBUTE_ARCHIVE = 0x00000020;
const FILE_ATTRIBUTE_HIDDEN = 0x00000002;
const FILE_ATTRIBUTE_SYSTEM = 0x00000004;
const FILE_ATTRIBUTE_ENCRYPTED = 0x00004000;
const WINDOWS_PRESERVED_FILE_ATTRIBUTES =
	FILE_ATTRIBUTE_ARCHIVE |
	FILE_ATTRIBUTE_HIDDEN |
	FILE_ATTRIBUTE_SYSTEM |
	FILE_ATTRIBUTE_TEMPORARY |
	FILE_ATTRIBUTE_OFFLINE |
	FILE_ATTRIBUTE_NOT_CONTENT_INDEXED;
const INVALID_FILE_ATTRIBUTES = 0xffffffff;

function darwinAclOps(): DarwinAclOps {
	if (darwinAclOpsCache) return darwinAclOpsCache;
	const lib = dlopen("/usr/lib/libSystem.B.dylib", {
		acl_get_fd: { args: [FFIType.i32], returns: FFIType.ptr },
		acl_set_fd: { args: [FFIType.i32, FFIType.ptr], returns: FFIType.i32 },
		acl_init: { args: [FFIType.i32], returns: FFIType.ptr },
		acl_get_entry: { args: [FFIType.ptr, FFIType.i32, FFIType.ptr], returns: FFIType.i32 },
		acl_to_text: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.cstring },
		acl_free: { args: [FFIType.ptr], returns: FFIType.i32 },
		__error: { args: [], returns: FFIType.ptr },
	});
	const symbols = lib.symbols as unknown as {
		acl_get_fd: (fd: number) => number | bigint | null;
		acl_set_fd: (fd: number, acl: number | bigint) => number;
		acl_init: (count: number) => number | bigint | null;
		acl_get_entry: (acl: number | bigint, entryId: number, entry: ReturnType<typeof ptr>) => number;
		acl_to_text: (acl: number | bigint, length: ReturnType<typeof ptr> | null) => string | null;
		acl_free: (acl: number | bigint) => number;
		__error: () => ErrnoPointer;
	};
	const errnoPointer = symbols.__error();
	darwinAclOpsCache = {
		getFd: fd => symbols.acl_get_fd(fd),
		setFd: (fd, acl) => symbols.acl_set_fd(fd, acl),
		init: count => symbols.acl_init(count),
		getEntry: (acl, entryId, entry) => symbols.acl_get_entry(acl, entryId, ptr(entry)),
		toText: acl => symbols.acl_to_text(acl, null),
		free: acl => symbols.acl_free(acl),
		errno: () => read.i32(errnoPointer),
	};
	return darwinAclOpsCache;
}

function verifyDarwinAclAbsent(ops: DarwinAclOps, targetFd: number): void {
	const current = ops.getFd(targetFd);
	if (!current) {
		const err = ops.errno();
		if (err === ACL_ERRNO_NO_ACL || err === ACL_ERRNO_UNSUPPORTED) return;
		throw new Error(`failed to verify destination ACL removal: errno ${err}`);
	}
	try {
		const entry = new BigUint64Array(1);
		const present = ops.getEntry(current, ACL_FIRST_ENTRY, entry);
		if (present === 0) {
			throw new Error("staged inode retained an inherited access control list");
		}
		const err = ops.errno();
		if (present !== -1 || (err !== ACL_ERRNO_INVALID_ARGUMENT && err !== ACL_ERRNO_UNSUPPORTED)) {
			throw new Error(`failed to verify destination ACL removal: errno ${err}`);
		}
	} finally {
		ops.free(current);
	}
}

function clearDarwinAcl(targetFd: number): void {
	const ops = darwinAclOps();
	const empty = ops.init(1);
	if (!empty) {
		throw new Error(`failed to prepare empty destination ACL: errno ${ops.errno()}`);
	}
	try {
		if (ops.setFd(targetFd, empty) !== 0) {
			throw new Error(`failed to remove inherited destination ACL: errno ${ops.errno()}`);
		}
	} finally {
		ops.free(empty);
	}
	verifyDarwinAclAbsent(ops, targetFd);
}

function copyDarwinAcl(source: string, target: string, targetFd?: number): void {
	const ops = darwinAclOps();
	const sourceFd = fsSync.openSync(source, fsSync.constants.O_RDONLY | fsSync.constants.O_NOFOLLOW);
	const ownedTargetFd =
		targetFd === undefined
			? fsSync.openSync(target, fsSync.constants.O_RDONLY | fsSync.constants.O_NOFOLLOW)
			: undefined;
	const resolvedTargetFd = targetFd ?? ownedTargetFd!;
	try {
		const acl = ops.getFd(sourceFd);
		if (!acl) {
			const err = ops.errno();
			if (err === ACL_ERRNO_NO_ACL) {
				clearDarwinAcl(resolvedTargetFd);
				return;
			}
			if (err === ACL_ERRNO_UNSUPPORTED) return;
			throw new Error(`failed to read destination ACL: errno ${err}`);
		}
		try {
			if (ops.setFd(resolvedTargetFd, acl) !== 0) {
				throw new Error(`failed to preserve destination ACL: errno ${ops.errno()}`);
			}
		} finally {
			ops.free(acl);
		}
	} finally {
		if (ownedTargetFd !== undefined) fsSync.closeSync(ownedTargetFd);
		fsSync.closeSync(sourceFd);
	}
}

function widePath(value: string): Buffer {
	return Buffer.from(`${value}\0`, "utf16le");
}

function windowsAclOps(): WindowsAclOps {
	const hook = FsMetadataTestHooks.windowsAclOps;
	if (hook) return hook;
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
		ConvertStringSecurityDescriptorToSecurityDescriptorW: {
			args: [FFIType.ptr, FFIType.u32, FFIType.ptr, FFIType.ptr],
			returns: FFIType.i32,
		},
		GetSecurityDescriptorDacl: {
			args: [FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr],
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
		ConvertStringSecurityDescriptorToSecurityDescriptorW: (
			sddl: ReturnType<typeof ptr>,
			revision: number,
			descriptor: ReturnType<typeof ptr>,
			size: ReturnType<typeof ptr> | null,
		) => number;
		GetSecurityDescriptorDacl: (
			descriptor: number,
			present: ReturnType<typeof ptr>,
			dacl: ReturnType<typeof ptr>,
			defaulted: ReturnType<typeof ptr>,
		) => number;
	};
	const kernelSymbols = kernel32.symbols as unknown as {
		LocalFree: (pointer: number) => number | bigint;
		GetLastError: () => number;
	};
	windowsAclOpsCache = {
		getNamedSecurityInfoW: (path, objectType, securityInfo, owner, group, dacl, sacl, descriptor) => {
			const sourceWide = widePath(path);
			return advapiSymbols.GetNamedSecurityInfoW(
				ptr(sourceWide),
				objectType,
				securityInfo,
				ptr(owner),
				ptr(group),
				ptr(dacl),
				ptr(sacl),
				ptr(descriptor),
			);
		},
		setNamedSecurityInfoW: (path, objectType, securityInfo, owner, group, dacl, sacl) => {
			const targetWide = widePath(path);
			return advapiSymbols.SetNamedSecurityInfoW(
				ptr(targetWide),
				objectType,
				securityInfo,
				owner,
				group,
				dacl,
				sacl,
			);
		},
		getSecurityDescriptorControl: (descriptor, control, revision) =>
			advapiSymbols.GetSecurityDescriptorControl(descriptor, ptr(control), ptr(revision)),
		setRestrictiveDacl: path => {
			const sddl = widePath("D:P(A;;FA;;;OW)(A;;FA;;;SY)");
			const descriptor = new BigUint64Array(1);
			if (!advapiSymbols.ConvertStringSecurityDescriptorToSecurityDescriptorW(ptr(sddl), 1, ptr(descriptor), null)) {
				throw new Error(`failed to build restrictive staging DACL: Windows error ${kernelSymbols.GetLastError()}`);
			}
			const descriptorPtr = Number(descriptor[0] ?? 0);
			if (!descriptorPtr) {
				throw new Error("failed to build restrictive staging DACL: empty descriptor");
			}
			try {
				const present = new Int32Array(1);
				const dacl = new BigUint64Array(1);
				const defaulted = new Int32Array(1);
				if (!advapiSymbols.GetSecurityDescriptorDacl(descriptorPtr, ptr(present), ptr(dacl), ptr(defaulted))) {
					throw new Error(
						`failed to inspect restrictive staging DACL: Windows error ${kernelSymbols.GetLastError()}`,
					);
				}
				const daclPtr = dacl[0] ? Number(dacl[0]) : null;
				const targetWide = widePath(path);
				const applied = advapiSymbols.SetNamedSecurityInfoW(
					ptr(targetWide),
					SE_FILE_OBJECT,
					DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION,
					null,
					null,
					daclPtr,
					null,
				);
				if (applied !== 0) {
					throw new Error(`failed to apply restrictive staging DACL: Windows error ${applied}`);
				}
			} finally {
				kernelSymbols.LocalFree(descriptorPtr);
			}
		},
		localFree: pointer => kernelSymbols.LocalFree(pointer),
		lastError: () => kernelSymbols.GetLastError(),
	};
	return windowsAclOpsCache;
}

function windowsFileOps(): WindowsFileOps {
	const hook = FsMetadataTestHooks.windowsFileOps;
	if (hook) return hook;
	if (windowsFileOpsCache) return windowsFileOpsCache;
	const kernel32 = dlopen("kernel32.dll", {
		GetFileAttributesW: { args: [FFIType.ptr], returns: FFIType.u32 },
		SetFileAttributesW: { args: [FFIType.ptr, FFIType.u32], returns: FFIType.i32 },
		GetLastError: { args: [], returns: FFIType.u32 },
	});
	const symbols = kernel32.symbols as unknown as {
		GetFileAttributesW: (path: ReturnType<typeof ptr>) => number;
		SetFileAttributesW: (path: ReturnType<typeof ptr>, attributes: number) => number;
		GetLastError: () => number;
	};
	windowsFileOpsCache = {
		getFileAttributesW: path => symbols.GetFileAttributesW(ptr(widePath(path))),
		setFileAttributesW: (path, attributes) => symbols.SetFileAttributesW(ptr(widePath(path)), attributes),
		lastError: () => symbols.GetLastError(),
	};
	return windowsFileOpsCache;
}

function windowsStreamOps(): WindowsStreamOps {
	const hook = FsMetadataTestHooks.windowsStreamOps;
	if (hook) return hook;
	if (windowsStreamOpsCache) return windowsStreamOpsCache;
	const kernel32 = dlopen("kernel32.dll", {
		FindFirstStreamW: {
			args: [FFIType.ptr, FFIType.i32, FFIType.ptr, FFIType.u32],
			returns: FFIType.ptr,
		},
		FindNextStreamW: {
			args: [FFIType.ptr, FFIType.ptr],
			returns: FFIType.i32,
		},
		FindClose: {
			args: [FFIType.ptr],
			returns: FFIType.i32,
		},
		CreateFileW: {
			args: [FFIType.ptr, FFIType.u32, FFIType.u32, FFIType.ptr, FFIType.u32, FFIType.u32, FFIType.ptr],
			returns: FFIType.ptr,
		},
		ReadFile: {
			args: [FFIType.ptr, FFIType.ptr, FFIType.u32, FFIType.ptr, FFIType.ptr],
			returns: FFIType.i32,
		},
		WriteFile: {
			args: [FFIType.ptr, FFIType.ptr, FFIType.u32, FFIType.ptr, FFIType.ptr],
			returns: FFIType.i32,
		},
		CloseHandle: {
			args: [FFIType.ptr],
			returns: FFIType.i32,
		},
		GetLastError: { args: [], returns: FFIType.u32 },
	});
	const symbols = kernel32.symbols as unknown as {
		FindFirstStreamW: (
			path: ReturnType<typeof ptr>,
			infoLevel: number,
			findStreamData: ReturnType<typeof ptr>,
			flags: number,
		) => number | bigint | null;
		FindNextStreamW: (handle: number, findStreamData: ReturnType<typeof ptr>) => number;
		FindClose: (handle: number) => number;
		CreateFileW: (
			path: ReturnType<typeof ptr>,
			desiredAccess: number,
			shareMode: number,
			securityAttributes: ReturnType<typeof ptr> | null,
			creationDisposition: number,
			flagsAndAttributes: number,
			templateFile: ReturnType<typeof ptr> | null,
		) => number | bigint | null;
		ReadFile: (
			handle: number,
			buffer: ReturnType<typeof ptr>,
			bytesToRead: number,
			bytesRead: ReturnType<typeof ptr>,
			overlapped: ReturnType<typeof ptr> | null,
		) => number;
		WriteFile: (
			handle: number,
			buffer: ReturnType<typeof ptr>,
			bytesToWrite: number,
			bytesWritten: ReturnType<typeof ptr>,
			overlapped: ReturnType<typeof ptr> | null,
		) => number;
		CloseHandle: (handle: number) => number;
		GetLastError: () => number;
	};
	windowsStreamOpsCache = {
		findFirstStreamW: (path, infoLevel, findStreamData, flags) =>
			symbols.FindFirstStreamW(path, infoLevel, findStreamData, flags),
		findNextStreamW: (handle, findStreamData) => symbols.FindNextStreamW(handle, findStreamData),
		findClose: handle => symbols.FindClose(handle),
		createFileW: (
			path,
			desiredAccess,
			shareMode,
			securityAttributes,
			creationDisposition,
			flagsAndAttributes,
			templateFile,
		) =>
			symbols.CreateFileW(
				path,
				desiredAccess,
				shareMode,
				securityAttributes,
				creationDisposition,
				flagsAndAttributes,
				templateFile,
			),
		readFile: (handle, buffer, bytesToRead, bytesRead, overlapped) =>
			symbols.ReadFile(handle, buffer, bytesToRead, bytesRead, overlapped),
		writeFile: (handle, buffer, bytesToWrite, bytesWritten, overlapped) =>
			symbols.WriteFile(handle, buffer, bytesToWrite, bytesWritten, overlapped),
		closeHandle: handle => symbols.CloseHandle(handle),
		lastError: () => symbols.GetLastError(),
	};
	return windowsStreamOpsCache;
}

function windowsHandleNumber(handle: number | bigint | null): number | undefined {
	if (handle === null || handle === undefined) return undefined;
	if (handle === -1 || handle === -1n) return undefined;
	const value = Number(handle);
	return value > 0 ? value : undefined;
}

function readWindowsStreamName(data: BigUint64Array): string {
	const bytes = Buffer.from(data.buffer, data.byteOffset + 8, WIN32_FIND_STREAM_DATA_CHARS * 2);
	let end = 0;
	while (end + 1 < bytes.length) {
		if (bytes[end] === 0 && bytes[end + 1] === 0) break;
		end += 2;
	}
	return bytes.subarray(0, end).toString("utf16le");
}

function copyWindowsNamedDataStream(source: string, target: string, streamName: string): void {
	const ops = windowsStreamOps();
	const sourceStream = widePath(`${source}${streamName}`);
	const targetStream = widePath(`${target}${streamName}`);
	const sourceHandle = windowsHandleNumber(
		ops.createFileW(
			ptr(sourceStream),
			GENERIC_READ,
			FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
			null,
			OPEN_EXISTING,
			FILE_ATTRIBUTE_NORMAL,
			null,
		),
	);
	if (sourceHandle === undefined) {
		throw new Error(`failed to open destination named stream "${streamName}": Windows error ${ops.lastError()}`);
	}
	try {
		const targetHandle = windowsHandleNumber(
			ops.createFileW(ptr(targetStream), GENERIC_WRITE, 0, null, CREATE_ALWAYS, FILE_ATTRIBUTE_NORMAL, null),
		);
		if (targetHandle === undefined) {
			throw new Error(`failed to create replacement named stream "${streamName}": Windows error ${ops.lastError()}`);
		}
		try {
			const buffer = Buffer.allocUnsafe(64 * 1024);
			const bytesRead = new Uint32Array(1);
			const bytesWritten = new Uint32Array(1);
			while (true) {
				if (ops.readFile(sourceHandle, ptr(buffer), buffer.length, ptr(bytesRead), null) === 0) {
					throw new Error(
						`failed to read destination named stream "${streamName}": Windows error ${ops.lastError()}`,
					);
				}
				const count = bytesRead[0] ?? 0;
				if (count === 0) break;
				if (
					ops.writeFile(targetHandle, ptr(buffer), count, ptr(bytesWritten), null) === 0 ||
					(bytesWritten[0] ?? 0) !== count
				) {
					throw new Error(
						`failed to preserve destination named stream "${streamName}": Windows error ${ops.lastError()}`,
					);
				}
			}
		} finally {
			ops.closeHandle(targetHandle);
		}
	} finally {
		ops.closeHandle(sourceHandle);
	}
}

export function copyWindowsNamedDataStreams(source: string, target: string): void {
	const ops = windowsStreamOps();
	const findData = new BigUint64Array(1 + Math.ceil((WIN32_FIND_STREAM_DATA_CHARS * 2) / 8));
	const sourceWide = widePath(source);
	const handle = ops.findFirstStreamW(ptr(sourceWide), 0, ptr(findData), 0);
	const handleNumber = windowsHandleNumber(handle);
	if (handleNumber === undefined) {
		const error = ops.lastError();
		// ERROR_INVALID_PARAMETER is the documented FindFirstStreamW result when the
		// filesystem does not support named streams; treat it as an empty stream set.
		if (error === ERROR_HANDLE_EOF || error === ERROR_FILE_NOT_FOUND || error === ERROR_INVALID_PARAMETER) {
			return;
		}
		throw new Error(`failed to enumerate destination named streams: Windows error ${error}`);
	}
	try {
		while (true) {
			const streamName = readWindowsStreamName(findData);
			if (streamName && streamName !== "::$DATA" && streamName.startsWith(":")) {
				copyWindowsNamedDataStream(source, target, streamName);
			}
			if (ops.findNextStreamW(handleNumber, ptr(findData)) !== 0) continue;
			const error = ops.lastError();
			if (error !== ERROR_HANDLE_EOF) {
				throw new Error(`failed to enumerate destination named streams: Windows error ${error}`);
			}
			break;
		}
	} finally {
		ops.findClose(handleNumber);
	}
}

const WINDOWS_BASE_SECURITY_INFORMATION =
	OWNER_SECURITY_INFORMATION | GROUP_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION;
const WINDOWS_FULL_SECURITY_INFORMATION = WINDOWS_BASE_SECURITY_INFORMATION | SACL_SECURITY_INFORMATION;

function windowsSecurityDescriptorReadError(status: number): string {
	if (status === ERROR_PRIVILEGE_NOT_HELD) {
		return (
			"failed to read destination security descriptor: Windows error 1314 " +
			"(reading the destination SACL requires an elevated token with SeSecurityPrivilege enabled)"
		);
	}
	return `failed to read destination security descriptor: Windows error ${status}`;
}

function readWindowsSecurityDescriptor(
	ops: WindowsAclOps,
	source: string,
	owner: BigUint64Array,
	group: BigUint64Array,
	dacl: BigUint64Array,
	sacl: BigUint64Array,
	descriptor: BigUint64Array,
	includeSacl = true,
): { status: number; securityInfo: number; includesSacl: boolean } {
	const securityInfo = includeSacl ? WINDOWS_FULL_SECURITY_INFORMATION : WINDOWS_BASE_SECURITY_INFORMATION;
	const status = ops.getNamedSecurityInfoW(source, SE_FILE_OBJECT, securityInfo, owner, group, dacl, sacl, descriptor);
	return { status, securityInfo, includesSacl: includeSacl };
}

/**
 * Apply an owner-and-SYSTEM-only DACL to a Windows staging file before any
 * replacement content is written so a permissive parent ACE cannot expose it.
 */
export function applyRestrictiveWindowsStageAcl(target: string): void {
	windowsAclOps().setRestrictiveDacl(target);
}

/**
 * Verify up front that the destination security descriptor can be read before
 * update staging begins. Returns true when the SACL was readable, false when
 * only the owner/group/DACL descriptor is readable because the token lacks
 * SeSecurityPrivilege. Fails closed when even the base descriptor is unreadable.
 */
export function preflightWindowsSecurityDescriptor(source: string): boolean {
	const ops = windowsAclOps();
	const owner = new BigUint64Array(1);
	const group = new BigUint64Array(1);
	const dacl = new BigUint64Array(1);
	const sacl = new BigUint64Array(1);
	const descriptor = new BigUint64Array(1);
	const full = readWindowsSecurityDescriptor(ops, source, owner, group, dacl, sacl, descriptor, true);
	if (full.status === 0) {
		const descriptorPtr = descriptor[0];
		if (!descriptorPtr) {
			throw new Error("failed to read destination security descriptor: empty descriptor");
		}
		ops.localFree(Number(descriptorPtr));
		return true;
	}
	if (full.status !== ERROR_PRIVILEGE_NOT_HELD) {
		throw new Error(windowsSecurityDescriptorReadError(full.status));
	}
	const baseOwner = new BigUint64Array(1);
	const baseGroup = new BigUint64Array(1);
	const baseDacl = new BigUint64Array(1);
	const baseSacl = new BigUint64Array(1);
	const baseDescriptor = new BigUint64Array(1);
	const base = readWindowsSecurityDescriptor(
		ops,
		source,
		baseOwner,
		baseGroup,
		baseDacl,
		baseSacl,
		baseDescriptor,
		false,
	);
	if (base.status !== 0) {
		throw new Error(windowsSecurityDescriptorReadError(base.status));
	}
	const basePtr = baseDescriptor[0];
	if (!basePtr) {
		throw new Error("failed to read destination security descriptor: empty descriptor");
	}
	ops.localFree(Number(basePtr));
	return false;
}

/**
 * Refuse to replace an individually EFS-encrypted destination through a new
 * unencrypted staging inode. Metadata copying preserves the security descriptor
 * and named streams but cannot recreate EFS keying, so fail closed before any
 * staging file is created or published.
 */
export function preflightWindowsEncryption(source: string): void {
	const ops = windowsFileOps();
	const attributes = ops.getFileAttributesW(source) >>> 0;
	if (attributes === INVALID_FILE_ATTRIBUTES) {
		throw new Error(`failed to read destination file attributes: Windows error ${ops.lastError()}`);
	}
	if ((attributes & FILE_ATTRIBUTE_ENCRYPTED) !== 0) {
		throw new Error(
			"destination file is EFS-encrypted; refusing a staged replacement that would remove per-file encryption; decrypt the destination or restore the existing document before migrating",
		);
	}
}

/**
 * Preserve applicable basic FILE_ATTRIBUTE_* flags (including HIDDEN and SYSTEM)
 * onto the staged successor and verify they were applied before publication.
 * EFS encryption is refused separately by preflightWindowsEncryption.
 */
export function copyWindowsFileAttributes(source: string, target: string): void {
	const ops = windowsFileOps();
	const sourceAttributes = ops.getFileAttributesW(source) >>> 0;
	if (sourceAttributes === INVALID_FILE_ATTRIBUTES) {
		throw new Error(`failed to read destination file attributes: Windows error ${ops.lastError()}`);
	}
	const preserved = sourceAttributes & WINDOWS_PRESERVED_FILE_ATTRIBUTES;
	if (preserved === 0) return;
	if (ops.setFileAttributesW(target, preserved) === 0) {
		throw new Error(`failed to preserve destination file attributes: Windows error ${ops.lastError()}`);
	}
	const targetAttributes = ops.getFileAttributesW(target) >>> 0;
	if (targetAttributes === INVALID_FILE_ATTRIBUTES) {
		throw new Error(`failed to verify destination file attributes: Windows error ${ops.lastError()}`);
	}
	if ((targetAttributes & preserved) !== preserved) {
		throw new Error("failed to verify destination file attributes: attribute mismatch");
	}
}

/**
 * Preserve the destination's security descriptor (owner, group, DACL, and SACL
 * when the token can read it, including protected states) onto the staged
 * replacement. Fails closed before publication when any component cannot be
 * read or applied.
 */
export function copyWindowsSecurityDescriptor(source: string, target: string): void {
	const ops = windowsAclOps();
	const owner = new BigUint64Array(1);
	const group = new BigUint64Array(1);
	const dacl = new BigUint64Array(1);
	const sacl = new BigUint64Array(1);
	const descriptor = new BigUint64Array(1);
	const {
		status,
		securityInfo: readSecurityInfo,
		includesSacl,
	} = readWindowsSecurityDescriptor(ops, source, owner, group, dacl, sacl, descriptor);
	if (status !== 0) {
		throw new Error(windowsSecurityDescriptorReadError(status));
	}
	const descriptorPtr = descriptor[0];
	if (!descriptorPtr) {
		throw new Error("failed to read destination security descriptor: empty descriptor");
	}
	try {
		const control = new Uint16Array(1);
		const revision = new Uint32Array(1);
		if (ops.getSecurityDescriptorControl(Number(descriptorPtr), control, revision) === 0) {
			throw new Error(`failed to inspect destination security descriptor: Windows error ${ops.lastError()}`);
		}
		const protectedDacl = (control[0]! & SE_DACL_PROTECTED) !== 0;
		const protectedSacl = includesSacl && (control[0]! & SE_SACL_PROTECTED) !== 0;
		const securityInfo =
			readSecurityInfo |
			(protectedDacl ? PROTECTED_DACL_SECURITY_INFORMATION : UNPROTECTED_DACL_SECURITY_INFORMATION) |
			(includesSacl
				? protectedSacl
					? PROTECTED_SACL_SECURITY_INFORMATION
					: UNPROTECTED_SACL_SECURITY_INFORMATION
				: 0);
		const ownerPtr = owner[0];
		const groupPtr = group[0];
		const daclPtr = dacl[0];
		const saclPtr = includesSacl ? sacl[0] : undefined;
		const applied = ops.setNamedSecurityInfoW(
			target,
			SE_FILE_OBJECT,
			securityInfo,
			ownerPtr ? Number(ownerPtr) : null,
			groupPtr ? Number(groupPtr) : null,
			daclPtr ? Number(daclPtr) : null,
			saclPtr ? Number(saclPtr) : null,
		);
		if (applied !== 0) {
			throw new Error(`failed to preserve destination security descriptor: Windows error ${applied}`);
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
			lremovexattr: {
				args: [FFIType.cstring, FFIType.cstring],
				returns: FFIType.i32,
			},
			__errno_location: { args: [], returns: FFIType.ptr },
		});
		const symbols = lib.symbols as unknown as {
			llistxattr: (path: string, buffer: Buffer | null, size: number) => number | bigint;
			lgetxattr: (path: string, name: string, buffer: Buffer | null, size: number) => number | bigint;
			lsetxattr: (path: string, name: string, buffer: Buffer | null, size: number, flags: number) => number;
			lremovexattr: (path: string, name: string) => number;
			__errno_location: () => ErrnoPointer;
		};
		const errnoPointer = symbols.__errno_location();
		xattrOpsCache = {
			listXattr: (path, buffer, size) => Number(symbols.llistxattr(path, buffer, size)),
			getXattr: (path, name, buffer, size) => Number(symbols.lgetxattr(path, name, buffer, size)),
			setXattr: (path, name, buffer, size) => symbols.lsetxattr(path, name, buffer, size, 0),
			removeXattr: (path, name) => symbols.lremovexattr(path, name),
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
			removexattr: {
				args: [FFIType.cstring, FFIType.cstring, FFIType.i32],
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
			removexattr: (path: string, name: string, options: number) => number;
			__error: () => ErrnoPointer;
		};
		const errnoPointer = symbols.__error();
		xattrOpsCache = {
			listXattr: (path, buffer, size) => Number(symbols.listxattr(path, buffer, size, 1)),
			getXattr: (path, name, buffer, size) => Number(symbols.getxattr(path, name, buffer, size, 0, 1)),
			setXattr: (path, name, buffer, size) => symbols.setxattr(path, name, buffer, size, 0, 1),
			removeXattr: (path, name) => symbols.removexattr(path, name, 1),
			errno: () => read.i32(errnoPointer),
		};
		return xattrOpsCache;
	}
	throw new Error(`cannot preserve destination access control metadata on ${process.platform}`);
}

function fdXattrOps(): FdXattrOps {
	if (fdXattrOpsCache) return fdXattrOpsCache;
	if (process.platform === "linux") {
		const lib = dlopen("libc.so.6", {
			flistxattr: {
				args: [FFIType.i32, FFIType.ptr, FFIType.u64],
				returns: FFIType.i64,
			},
			fgetxattr: {
				args: [FFIType.i32, FFIType.cstring, FFIType.ptr, FFIType.u64],
				returns: FFIType.i64,
			},
			fsetxattr: {
				args: [FFIType.i32, FFIType.cstring, FFIType.ptr, FFIType.u64, FFIType.i32],
				returns: FFIType.i32,
			},
			fremovexattr: {
				args: [FFIType.i32, FFIType.cstring],
				returns: FFIType.i32,
			},
			__errno_location: { args: [], returns: FFIType.ptr },
		});
		const symbols = lib.symbols as unknown as {
			flistxattr: (fd: number, buffer: Buffer | null, size: number) => number | bigint;
			fgetxattr: (fd: number, name: string, buffer: Buffer | null, size: number) => number | bigint;
			fsetxattr: (fd: number, name: string, buffer: Buffer | null, size: number, flags: number) => number;
			fremovexattr: (fd: number, name: string) => number;
			__errno_location: () => ErrnoPointer;
		};
		const errnoPointer = symbols.__errno_location();
		fdXattrOpsCache = {
			flistxattr: (fd, buffer, size) => Number(symbols.flistxattr(fd, buffer, size)),
			fgetxattr: (fd, name, buffer, size) => Number(symbols.fgetxattr(fd, name, buffer, size)),
			fsetxattr: (fd, name, buffer, size) => symbols.fsetxattr(fd, name, buffer, size, 0),
			fremovexattr: (fd, name) => symbols.fremovexattr(fd, name),
			errno: () => read.i32(errnoPointer),
		};
		return fdXattrOpsCache;
	}
	if (process.platform === "darwin") {
		const lib = dlopen("/usr/lib/libSystem.B.dylib", {
			flistxattr: {
				args: [FFIType.i32, FFIType.ptr, FFIType.u64, FFIType.i32],
				returns: FFIType.i64,
			},
			fgetxattr: {
				args: [FFIType.i32, FFIType.cstring, FFIType.ptr, FFIType.u64, FFIType.u32, FFIType.i32],
				returns: FFIType.i64,
			},
			fsetxattr: {
				args: [FFIType.i32, FFIType.cstring, FFIType.ptr, FFIType.u64, FFIType.u32, FFIType.i32],
				returns: FFIType.i32,
			},
			fremovexattr: {
				args: [FFIType.i32, FFIType.cstring, FFIType.i32],
				returns: FFIType.i32,
			},
			__error: { args: [], returns: FFIType.ptr },
		});
		const symbols = lib.symbols as unknown as {
			flistxattr: (fd: number, buffer: Buffer | null, size: number, options: number) => number | bigint;
			fgetxattr: (
				fd: number,
				name: string,
				buffer: Buffer | null,
				size: number,
				position: number,
				options: number,
			) => number | bigint;
			fsetxattr: (
				fd: number,
				name: string,
				buffer: Buffer | null,
				size: number,
				position: number,
				options: number,
			) => number;
			fremovexattr: (fd: number, name: string, options: number) => number;
			__error: () => ErrnoPointer;
		};
		const errnoPointer = symbols.__error();
		fdXattrOpsCache = {
			flistxattr: (fd, buffer, size) => Number(symbols.flistxattr(fd, buffer, size, 0)),
			fgetxattr: (fd, name, buffer, size) => Number(symbols.fgetxattr(fd, name, buffer, size, 0, 0)),
			fsetxattr: (fd, name, buffer, size) => symbols.fsetxattr(fd, name, buffer, size, 0, 0),
			fremovexattr: (fd, name) => symbols.fremovexattr(fd, name, 0),
			errno: () => read.i32(errnoPointer),
		};
		return fdXattrOpsCache;
	}
	throw new Error(`cannot preserve destination access control metadata on ${process.platform}`);
}

function pathXattrAccessor(ops: XattrOps, target: string): XattrAccessor {
	return {
		listXattr: (buffer, size) => ops.listXattr(target, buffer, size),
		getXattr: (name, buffer, size) => ops.getXattr(target, name, buffer, size),
		setXattr: (name, buffer, size) => ops.setXattr(target, name, buffer, size),
		removeXattr: name => ops.removeXattr(target, name),
		errno: () => ops.errno(),
	};
}

function fdXattrAccessor(fd: number): XattrAccessor {
	const ops = fdXattrOps();
	return {
		listXattr: (buffer, size) => ops.flistxattr(fd, buffer, size),
		getXattr: (name, buffer, size) => ops.fgetxattr(fd, name, buffer, size),
		setXattr: (name, buffer, size) => ops.fsetxattr(fd, name, buffer, size),
		removeXattr: name => ops.fremovexattr(fd, name),
		errno: () => ops.errno(),
	};
}

function readPosixXattrsForDigest(sourceAccessor: XattrAccessor): Array<{ name: string; value: Buffer }> {
	let listSize = sourceAccessor.listXattr(null, 0);
	let names: string[] = [];
	if (listSize < 0) {
		const err = sourceAccessor.errno();
		if (!NO_XATTR_ERRNOS.has(err)) {
			throw new Error(`failed to read destination extended attributes: errno ${err}`);
		}
	} else if (listSize > 0) {
		const listBuffer = Buffer.alloc(listSize);
		listSize = sourceAccessor.listXattr(listBuffer, listSize);
		if (listSize < 0) {
			const err = sourceAccessor.errno();
			if (!NO_XATTR_ERRNOS.has(err)) {
				throw new Error(`failed to read destination extended attributes: errno ${err}`);
			}
		} else {
			names = listBuffer.subarray(0, listSize).toString("utf8").split("\0").filter(Boolean).sort();
		}
	}
	const result: Array<{ name: string; value: Buffer }> = [];
	for (const name of names) {
		let valueSize = sourceAccessor.getXattr(name, null, 0);
		if (valueSize < 0) {
			const err = sourceAccessor.errno();
			throw new Error(`failed to read destination extended attribute "${name}": errno ${err}`);
		}
		const value = Buffer.alloc(valueSize);
		if (valueSize > 0) {
			valueSize = sourceAccessor.getXattr(name, value, valueSize);
			if (valueSize < 0) {
				const err = sourceAccessor.errno();
				throw new Error(`failed to read destination extended attribute "${name}": errno ${err}`);
			}
		}
		result.push({ name, value: value.subarray(0, valueSize) });
	}
	return result;
}

/**
 * Digest the POSIX metadata that staged replacement copies from the destination
 * (ownership, mode, extended attributes/ACLs, and the Darwin ACL). Transaction
 * markers record this publication state so recovery can detect later metadata
 * edits on the successor instead of overwriting them with predecessor metadata.
 */
export function posixFileMetadataSha256(file: string): string {
	if (process.platform !== "linux" && process.platform !== "darwin") {
		throw new Error(`cannot snapshot POSIX metadata on ${process.platform}`);
	}
	const stat = fsSync.lstatSync(file, { bigint: true });
	const hash = nodeCrypto.createHash("sha256");
	hash.update(`uid:${stat.uid.toString()}\0gid:${stat.gid.toString()}\0mode:${(stat.mode & 0o7777n).toString(8)}\0`);
	const ops = FsMetadataTestHooks.xattrOps ?? xattrOps();
	const sourceAccessor = pathXattrAccessor(ops, file);
	for (const { name, value } of readPosixXattrsForDigest(sourceAccessor)) {
		hash.update(`xattr:${Buffer.byteLength(name)}:${name}:${value.length}:`);
		hash.update(value);
		hash.update("\0");
	}
	if (process.platform === "darwin") {
		const aclOps = darwinAclOps();
		const fd = fsSync.openSync(file, fsSync.constants.O_RDONLY | fsSync.constants.O_NOFOLLOW);
		try {
			const acl = aclOps.getFd(fd);
			if (acl) {
				try {
					const text = aclOps.toText(acl) ?? "";
					hash.update(`acl:${Buffer.byteLength(text)}:${text}\0`);
				} finally {
					aclOps.free(acl);
				}
			} else {
				const err = aclOps.errno();
				if (err !== ACL_ERRNO_NO_ACL && err !== ACL_ERRNO_UNSUPPORTED) {
					throw new Error(`failed to read destination ACL: errno ${err}`);
				}
				hash.update("acl:none\0");
			}
		} finally {
			fsSync.closeSync(fd);
		}
	}
	return hash.digest("hex");
}

/**
 * Copy the destination's extended attributes (including POSIX ACLs) onto a
 * replacement inode before publication. Fails closed when security metadata
 * cannot be read or applied. When targetFd is supplied, target mutations are
 * bound to that descriptor rather than resolved through the target pathname.
 */
export interface CopyExtendedAttributesOptions {
	/**
	 * Leave the target's `system.posix_acl_access` untouched. Callers that replay
	 * a predecessor's metadata must use this when the predecessor ACL grants
	 * access the live target does not, so non-ACL attributes can still be
	 * reconciled without widening access.
	 */
	skipPosixAccessAcl?: boolean;
}

export function copyExtendedAttributes(
	source: string,
	target: string,
	targetFd?: number,
	options?: CopyExtendedAttributesOptions,
): void {
	if (process.platform === "win32") {
		preflightWindowsEncryption(source);
		copyWindowsSecurityDescriptor(source, target);
		copyWindowsNamedDataStreams(source, target);
		copyWindowsFileAttributes(source, target);
		return;
	}
	const ops = FsMetadataTestHooks.xattrOps ?? xattrOps();
	const sourceAccessor = pathXattrAccessor(ops, source);
	const targetAccessor = targetFd === undefined ? pathXattrAccessor(ops, target) : fdXattrAccessor(targetFd);

	let names: string[] = [];
	let listSize = sourceAccessor.listXattr(null, 0);
	if (listSize < 0) {
		const err = sourceAccessor.errno();
		if (!NO_XATTR_ERRNOS.has(err)) {
			throw new Error(`failed to read destination extended attributes: errno ${err}`);
		}
	} else if (listSize > 0) {
		const listBuffer = Buffer.alloc(listSize);
		listSize = sourceAccessor.listXattr(listBuffer, listSize);
		if (listSize < 0) {
			const err = sourceAccessor.errno();
			if (!NO_XATTR_ERRNOS.has(err)) {
				throw new Error(`failed to read destination extended attributes: errno ${err}`);
			}
		} else {
			names = listBuffer.subarray(0, listSize).toString("utf8").split("\0");
		}
	}
	for (const name of names) {
		if (!name) continue;
		if (options?.skipPosixAccessAcl && process.platform === "linux" && name === POSIX_ACCESS_ACL_XATTR) continue;
		let valueSize = sourceAccessor.getXattr(name, null, 0);
		if (valueSize < 0) {
			const err = sourceAccessor.errno();
			throw new Error(`failed to read destination extended attribute "${name}": errno ${err}`);
		}
		const value = valueSize === 0 ? null : Buffer.alloc(valueSize);
		if (valueSize > 0) {
			valueSize = sourceAccessor.getXattr(name, value, valueSize);
			if (valueSize < 0) {
				const err = sourceAccessor.errno();
				throw new Error(`failed to read destination extended attribute "${name}": errno ${err}`);
			}
		}
		if (xattrMatchesTarget(targetAccessor, name, value, valueSize)) continue;
		if (targetAccessor.setXattr(name, value, valueSize) < 0) {
			const err = targetAccessor.errno();
			throw new Error(`failed to preserve destination extended attribute "${name}": errno ${err}`);
		}
		if (!xattrMatchesTarget(targetAccessor, name, value, valueSize)) {
			throw new Error(`failed to verify destination extended attribute "${name}": value mismatch`);
		}
	}
	if (process.platform === "linux" && !options?.skipPosixAccessAcl && !names.includes(POSIX_ACCESS_ACL_XATTR)) {
		removeInheritedPosixAccessAcl(targetAccessor);
	}
	if (process.platform === "darwin") copyDarwinAcl(source, target, targetFd);
}

interface PosixAclEntry {
	tag: number;
	perm: number;
	id: number;
}

function parsePosixAccessAcl(value: Buffer): PosixAclEntry[] {
	if (value.length < 4 || (value.length - 4) % 8 !== 0) {
		throw new Error("invalid POSIX access control list length");
	}
	if (value.readUInt32LE(0) !== POSIX_ACL_VERSION) {
		throw new Error("unsupported POSIX access control list version");
	}
	const entries: PosixAclEntry[] = [];
	for (let offset = 4; offset < value.length; offset += 8) {
		entries.push({
			tag: value.readUInt16LE(offset),
			perm: value.readUInt16LE(offset + 2),
			id: value.readUInt32LE(offset + 4),
		});
	}
	return entries;
}

function readPosixAccessAcl(accessor: XattrAccessor): PosixAclEntry[] | undefined {
	const size = accessor.getXattr(POSIX_ACCESS_ACL_XATTR, null, 0);
	if (size < 0) {
		const err = accessor.errno();
		if (NO_XATTR_ERRNOS.has(err)) return undefined;
		throw new Error(`failed to read POSIX access control list: errno ${err}`);
	}
	const buffer = Buffer.alloc(size);
	const actual = size === 0 ? 0 : accessor.getXattr(POSIX_ACCESS_ACL_XATTR, buffer, size);
	if (actual < 0) {
		const err = accessor.errno();
		throw new Error(`failed to read POSIX access control list: errno ${err}`);
	}
	return parsePosixAccessAcl(buffer.subarray(0, actual));
}

/**
 * Named-user and named-group POSIX ACL entries grant access independently of
 * the mode bits, and the ACL mask can re-enable those grants after the mode
 * group bits were narrowed. Replaying such an ACL over a successor would widen
 * access even though the intersecting mode bits looked safe, so recovery only
 * authorizes the copy when every effective predecessor grant already exists on
 * the live successor. Fails closed when the ACL cannot be read.
 */
export function posixAccessAclGrantsAreSubset(source: string, target: string): boolean {
	if (process.platform !== "linux") return true;
	const ops = FsMetadataTestHooks.xattrOps ?? xattrOps();
	const sourceEntries = readPosixAccessAcl(pathXattrAccessor(ops, source));
	if (!sourceEntries) return true;
	const targetEntries = readPosixAccessAcl(pathXattrAccessor(ops, target)) ?? [];
	const sourceMask = sourceEntries.find(entry => entry.tag === POSIX_ACL_MASK)?.perm ?? 0o7;
	const targetMask = targetEntries.find(entry => entry.tag === POSIX_ACL_MASK)?.perm ?? 0o7;
	if ((sourceMask & ~targetMask) !== 0) return false;
	for (const entry of sourceEntries) {
		if (entry.tag === POSIX_ACL_MASK) continue;
		// The mask gates everything except the owner and other entries.
		const unmasked = entry.tag === POSIX_ACL_USER_OBJ || entry.tag === POSIX_ACL_OTHER;
		const effective = unmasked ? entry.perm : entry.perm & sourceMask;
		const match = targetEntries.find(
			candidate =>
				candidate.tag === entry.tag &&
				(entry.tag === POSIX_ACL_USER || entry.tag === POSIX_ACL_GROUP ? candidate.id === entry.id : true),
		);
		const targetEffective = match
			? match.tag === POSIX_ACL_USER_OBJ || match.tag === POSIX_ACL_OTHER
				? match.perm
				: match.perm & targetMask
			: 0;
		if ((effective & ~targetEffective) !== 0) return false;
	}
	return true;
}

function removeInheritedPosixAccessAcl(targetAccessor: XattrAccessor): void {
	const size = targetAccessor.getXattr(POSIX_ACCESS_ACL_XATTR, null, 0);
	if (size < 0) {
		const err = targetAccessor.errno();
		if (NO_XATTR_ERRNOS.has(err)) return;
		throw new Error(`failed to inspect staged access control list: errno ${err}`);
	}
	if (targetAccessor.removeXattr(POSIX_ACCESS_ACL_XATTR) < 0) {
		const err = targetAccessor.errno();
		if (!NO_XATTR_ERRNOS.has(err)) {
			throw new Error(`failed to remove inherited access control list: errno ${err}`);
		}
	}
	const remaining = targetAccessor.getXattr(POSIX_ACCESS_ACL_XATTR, null, 0);
	if (remaining >= 0) {
		throw new Error("staged inode retained an inherited access control list");
	}
	const err = targetAccessor.errno();
	if (!NO_XATTR_ERRNOS.has(err)) {
		throw new Error(`failed to verify staged access control list removal: errno ${err}`);
	}
}

function xattrMatchesTarget(
	targetAccessor: XattrAccessor,
	name: string,
	value: Buffer | null,
	valueSize: number,
): boolean {
	const targetSize = targetAccessor.getXattr(name, null, 0);
	if (targetSize !== valueSize) return false;
	if (targetSize === 0) return true;
	if (targetSize < 0) return false;
	const targetValue = Buffer.alloc(targetSize);
	const actualSize = targetAccessor.getXattr(name, targetValue, targetSize);
	if (actualSize !== valueSize) return false;
	const sourceValue = value === null ? Buffer.alloc(0) : value.subarray(0, valueSize);
	return sourceValue.equals(targetValue.subarray(0, actualSize));
}
