//#region ../exact/host/web/navigation/network.js
let documentOrigin;
function browserOrigin() {
	if (!globalThis.document) return void 0;
	if (documentOrigin === void 0) {
		const url = URL.createObjectURL(new Blob());
		try {
			documentOrigin = new URL(url).origin;
		} finally {
			URL.revokeObjectURL(url);
		}
	}
	return documentOrigin;
}
const renderAdmitsPage = import.meta.exactPageAdmits;
const hasPageOrigin = () => renderAdmitsPage ? renderAdmitsPage() : /^https?:\/\//.test(browserOrigin() ?? "");
const matchesPage = (url) => (url.protocol === "http:" || url.protocol === "https:") && (renderAdmitsPage ? renderAdmitsPage(url.origin) : url.origin === browserOrigin());
const ipv4 = (text) => {
	const parts = text.split(".");
	if (parts.length !== 4) return null;
	const octets = [];
	for (const part of parts) {
		if (!/^(?:0|[1-9]\d{0,2})$/.test(part)) return null;
		const n = Number(part);
		if (n > 255) return null;
		octets.push(n);
	}
	return octets;
};
const hextets = (text) => {
	if (text.includes(".")) {
		const colon = text.lastIndexOf(":");
		if (colon < 0) return null;
		const octets = ipv4(text.slice(colon + 1));
		if (!octets) return null;
		text = `${text.slice(0, colon + 1)}${(octets[0] << 8 | octets[1]).toString(16)}:${(octets[2] << 8 | octets[3]).toString(16)}`;
	}
	const halves = text.split("::");
	if (halves.length > 2) return null;
	const h = halves[0] === "" ? [] : halves[0].split(":");
	const t = halves.length === 2 ? halves[1] === "" ? [] : halves[1].split(":") : null;
	if (t === null ? h.length !== 8 : h.length + t.length >= 8) return null;
	const parts = t === null ? h : [
		...h,
		...Array(8 - h.length - t.length).fill("0"),
		...t
	];
	if (!parts.every((x) => /^[0-9a-f]{1,4}$/.test(x))) return null;
	return parts.map((x) => parseInt(x, 16));
};
const address = (host) => {
	if (typeof host !== "string") return null;
	host = host.toLowerCase();
	if (!host.startsWith("[")) return ipv4(host);
	if (!host.endsWith("]")) return null;
	const s = hextets(host.slice(1, -1));
	if (!s) return null;
	return s.slice(0, 5).every((x) => x === 0) && s[5] === 65535 ? [
		s[6] >> 8,
		s[6] & 255,
		s[7] >> 8,
		s[7] & 255
	] : s;
};
const isLoopback = (host) => {
	if (typeof host !== "string") return false;
	host = host.toLowerCase();
	const a = address(host);
	if (a?.length === 4) return a[0] === 127;
	if (a) return a.slice(0, 7).every((x) => x === 0) && a[7] === 1;
	return host.replace(/\.$/, "") === "localhost";
};
const isCloudMetadata = (host) => {
	if (typeof host !== "string") return false;
	const a = address(host.toLowerCase());
	return a?.length === 4 ? a.join(".") === "169.254.169.254" : a?.map((x) => x.toString(16)).join(":") === "fd00:ec2:0:0:0:0:0:254";
};
const isLocalNetwork = (host, loopback) => {
	if (typeof host !== "string") return false;
	if (loopback && isLoopback(host)) return true;
	host = host.toLowerCase();
	if (isCloudMetadata(host)) return false;
	const a = address(host), name = host.replace(/\.$/, "");
	if (a?.length === 4) return a[0] === 10 || a[0] === 172 && a[1] >= 16 && a[1] <= 31 || a[0] === 192 && a[1] === 168 || a[0] === 169 && a[1] === 254;
	if (a) return (a[0] & 65024) === 64512 || (a[0] & 65472) === 65152;
	return /.\.local$/.test(name);
};
const networkGrants = new Set([
	"fetch",
	"fetch-subdomains",
	"websocket",
	"websocket-subdomains"
]);
const schemeGrants = {
	"fetch-scheme": ["http", "https"],
	"websocket-scheme": ["ws", "wss"]
};
const localGrants = new Set(["fetch-local-network", "websocket-local-network"]);
const loopbackGrants = new Set(["fetch-loopback", "websocket-loopback"]);
function validNetworkGrant(grant) {
	if (globalThis.__exactFetchSelf !== false && grant[0] === "fetch-self") return grant.length === 1;
	if (networkGrants.has(grant[0])) {
		const [kind, scheme, host, port] = grant;
		if (grant.length !== 4 || typeof host !== "string" || !host || host !== host.toLowerCase() || !/^[a-z][a-z0-9+.-]*$/.test(scheme) || !Number.isInteger(port) || port < 0 || port > 65535) return false;
		if (!kind.endsWith("-subdomains")) return true;
		const address = host.startsWith("[") || /^(?:https?|wss?|ftp)$/.test(scheme) && /^[\d.]+$/.test(host);
		return (kind !== "websocket-subdomains" || /^(ws|wss)$/.test(scheme)) && !address && !host.endsWith(".") && host.split(".").filter(Boolean).length >= 2;
	}
	if (Object.hasOwn(schemeGrants, grant[0])) return grant.length === 2 && schemeGrants[grant[0]].includes(grant[1]);
	if (localGrants.has(grant[0])) return grant.length === 1 || grant.length === 2 && grant[1] === "development";
	if (loopbackGrants.has(grant[0])) return grant.length === 1;
	return false;
}
const networkTuple = (kind, target) => {
	const wildcard = kind.endsWith("-subdomains");
	if (wildcard && !target.includes("://*.")) return null;
	if (target.includes("@") || (wildcard ? target.replace("://*.", "://") : target).includes("*")) return null;
	try {
		const url = new URL(wildcard ? target.replace("://*.", "://") : target);
		const port = Number(url.port || {
			"http:": 80,
			"https:": 443,
			"ws:": 80,
			"wss:": 443,
			"ftp:": 21
		}[url.protocol]);
		if (!url.hostname || !Number.isInteger(port)) return null;
		if (wildcard && (!["", "/"].includes(url.pathname) || url.search || url.hash)) return null;
		return [
			kind,
			url.protocol.slice(0, -1).toLowerCase(),
			url.hostname.toLowerCase(),
			port
		];
	} catch {
		return null;
	}
};
function networkGrantTuple(words) {
	const [capability, target] = words;
	if (capability !== "net.fetch" && capability !== "net.websocket") return null;
	if (target === "local-network") return words.length === 2 || words.length === 3 && words[2] === "development" ? [capability === "net.fetch" ? "fetch-local-network" : "websocket-local-network", ...words.slice(2)] : null;
	if (target === "loopback") return words.length === 2 ? [capability === "net.fetch" ? "fetch-loopback" : "websocket-loopback"] : null;
	if (words.length !== 2) return null;
	const scheme = /^[a-z][a-z0-9+.-]*:$/i.test(target) ? target.slice(0, -1).toLowerCase() : null;
	if (scheme != null) {
		const kind = capability === "net.fetch" ? "fetch-scheme" : "websocket-scheme";
		return schemeGrants[kind].includes(scheme) ? [kind, scheme] : null;
	}
	if (capability === "net.fetch") {
		if (globalThis.__exactFetchSelf !== false && target === "self") return ["fetch-self"];
		return networkTuple(target.includes("://*.") ? "fetch-subdomains" : "fetch", target);
	}
	return networkTuple(target.includes("://*.") ? "websocket-subdomains" : "websocket", target);
}
//#endregion
//#region ../exact/host/web/grant-admission.js
const INVALID_GRANTS = "the grant set was not validated";
const grantFNV = (text) => new TextEncoder().encode(text).reduce((hash, byte) => BigInt.asUintN(64, (hash ^ BigInt(byte)) * 1099511628211n), 14695981039346656037n).toString(16).padStart(16, "0");
const grantBody = (set) => JSON.stringify({
	version: 1,
	entries: set.entries,
	error: set.error
}).replaceAll("\u2028", "\\u2028").replaceAll("\u2029", "\\u2029");
const pathGrants = new Set([
	"fs-read",
	"fs-write",
	"sqlite-open"
]);
const nameGrants = new Set([
	"env-read",
	"secret-keep",
	"storage-kv"
]);
const validGrantName = (name) => typeof name === "string" && name.length >= 1 && name.length <= 64 && /^[a-z0-9._-]+$/.test(name) && !/^\.+$/.test(name);
const trimGrant = (value) => String(value).replace(/^\p{White_Space}+|\p{White_Space}+$/gu, "");
const grantWords = (value) => String(value).split(/\p{White_Space}+/u).filter(Boolean);
const nativeNamespace = (value) => typeof value === "string" && /^win:[A-Z]$/.test(value);
const nativeLeaf = (value) => {
	if (typeof value !== "string" || !value || value.length > 255 || value === "." || value === ".." || /[\\/:*?"<>|\u0000-\u001f\u007f-\u009f]/.test(value) || /[. ]$/.test(value) || /[\ud800-\udfff]/u.test(value)) return false;
	const base = value.split(".")[0].replace(/[a-z]/g, (char) => char.toUpperCase());
	return !/^(?:CON|PRN|AUX|NUL|CLOCK\$|(?:COM|LPT)[1-9¹²³])$/.test(base);
};
const grantTupleValid = (grant) => {
	if (!Array.isArray(grant) || typeof grant[0] !== "string") return false;
	if (validNetworkGrant(grant)) return true;
	if (pathGrants.has(grant[0])) return grant.length >= 2 && ([
		"",
		"app:",
		"doc:",
		"home:",
		"bundle:",
		"desktop:",
		"documents:",
		"downloads:",
		"music:",
		"pictures:",
		"videos:",
		"screenshots:"
	].includes(grant[1]) || nativeNamespace(grant[1])) && grant.slice(2).every((component) => nativeNamespace(grant[1]) ? nativeLeaf(component) : typeof component === "string" && component && component !== "." && component !== ".." && !component.includes("/"));
	if (!nameGrants.has(grant[0]) || grant.length !== 2 || typeof grant[1] !== "string") return false;
	return grant[0] === "env-read" || validGrantName(grant[1]);
};
const knownFolderPath = (path) => typeof path === "string" && /^(desktop|documents|downloads|music|pictures|videos|screenshots):\//.test(path);
const pathTuple = (kind, target) => {
	if (knownFolderPath(target) && kind !== "fs-write") return null;
	const native = target.startsWith("\\\\?\\") ? target.slice(4) : target;
	if (/^[a-z]:[/\\]/i.test(native)) {
		const parts = native.slice(3).split(/[/\\]/).filter(Boolean);
		return parts.every(nativeLeaf) ? [
			kind,
			`win:${native[0].toUpperCase()}`,
			...parts
		] : null;
	}
	const at = target.indexOf(":/");
	const namespace = at < 0 ? target.startsWith("/") ? "" : null : target.slice(0, at) + ":";
	if (namespace == null || ![
		"",
		"app:",
		"doc:",
		"home:",
		"bundle:",
		"desktop:",
		"documents:",
		"downloads:",
		"music:",
		"pictures:",
		"videos:",
		"screenshots:"
	].includes(namespace)) return null;
	const parts = (at < 0 ? target.slice(1) : target.slice(at + 2)).split("/").filter(Boolean);
	return parts.some((part) => part === "." || part === "..") ? null : [
		kind,
		namespace,
		...parts
	];
};
const sourceTuple = (source) => {
	const words = grantWords(source);
	const capability = words[0];
	if (capability === "fs.read" || capability === "fs.write") {
		const rest = trimGrant(source.slice(capability.length));
		if (rest.startsWith("\"")) try {
			const target = JSON.parse(rest);
			if (typeof target !== "string" || /[\u0000-\u001f\u007f-\u009f]/.test(target) || /[\ud800-\udfff]/u.test(target)) return null;
			return pathTuple(capability === "fs.read" ? "fs-read" : "fs-write", target);
		} catch {
			return null;
		}
	}
	if (capability === "net.fetch" || capability === "net.websocket") return networkGrantTuple(words);
	if (words.length !== 2 && !(capability === "secret.keep" && /^(user-presence|biometry-any|biometry-current-set|device-credential)( optional)?( (apple\.accessible=when(PasscodeSet|Unlocked)ThisDeviceOnly|apple\.or(Watch|Companion)|android\.strongBox))*$/.test(words.slice(2).join(" ")))) return null;
	const target = words[1];
	if (capability === "fs.read") return pathTuple("fs-read", target);
	if (capability === "fs.write") return pathTuple("fs-write", target);
	if (capability === "sqlite.open") return pathTuple("sqlite-open", target);
	if (capability === "env.read") return ["env-read", target];
	if (capability === "secret.keep") return ["secret-keep", target];
	if (capability === "storage.kv") return ["storage-kv", target];
	return null;
};
const exactOnly = (source) => /^(#|surface\.read |surface\.write |device\.|runtime\.|auth\.|net\.dns-sd |process\.spawn |secret\.hold |env\.read login:|env\.launch |doc\.keep$|clipboard\.(read|probe)$|browser\.automation$|payment\.google-pay$|payment\.apple-pay )/.test(source);
const entryMatchesSource = ([, source, grant, error]) => {
	if (grant === null) return error !== null || exactOnly(source);
	return error === null && JSON.stringify(sourceTuple(source)) === JSON.stringify(grant);
};
function validateGrantSet(set) {
	if (!set || set.version !== 1 || !Array.isArray(set.entries) || set.error !== null && typeof set.error !== "string" || !/^[0-9a-f]{16}$/.test(set.seal ?? "")) return false;
	let last = 0, hasError = false;
	for (const entry of set.entries) {
		if (!Array.isArray(entry) || entry.length !== 4 || !Number.isInteger(entry[0]) || entry[0] <= last || typeof entry[1] !== "string" || !entry[1] || trimGrant(entry[1]) !== entry[1] || entry[2] !== null && !grantTupleValid(entry[2]) || entry[3] !== null && typeof entry[3] !== "string" || !entryMatchesSource(entry)) return false;
		last = entry[0];
		hasError ||= entry[3] !== null;
	}
	return (!hasError || set.error !== null) && grantFNV(grantBody(set)) === set.seal;
}
const freezeGrantSet = (set) => {
	for (const entry of set.entries) {
		if (entry[2]) Object.freeze(entry[2]);
		Object.freeze(entry);
	}
	Object.freeze(set.entries);
	return Object.freeze(set);
};
function createGrantSet(value) {
	if (!validateGrantSet(value)) return freezeGrantSet(makeGrantSet([], INVALID_GRANTS));
	return freezeGrantSet(value);
}
function makeGrantSet(entries, error) {
	const set = {
		version: 1,
		entries,
		error,
		seal: ""
	};
	set.seal = grantFNV(grantBody(set));
	return freezeGrantSet(set);
}
function grantError(set) {
	return validateGrantSet(set) ? set.error : INVALID_GRANTS;
}
const rawGrantText = (set) => validateGrantSet(set) ? set.entries.map((entry) => entry[1]).join("\n") : "";
const hasGrant = (set, kind) => validateGrantSet(set) && !set.error && set.entries.some((entry) => entry[2]?.[0] === kind);
const normalizedDeclaration = (set) => validateGrantSet(set) ? set.entries.map(([, source, grant, error]) => JSON.stringify([
	source,
	grant,
	error
])) : [];
function sameGrantDeclaration(set, source) {
	if (typeof source !== "string" || !validateGrantSet(set)) return false;
	const child = scopedGrantSet(set, source);
	const parentLines = normalizedDeclaration(set), childLines = normalizedDeclaration(child);
	return parentLines.length === childLines.length && parentLines.every((line, index) => line === childLines[index]);
}
function scopedGrantSet(parent, source) {
	if (source == null) return parent;
	if (!validateGrantSet(parent) || typeof source !== "string") return makeGrantSet([], "source scope exceeds the app's admitted grants");
	const available = new Map(parent.entries.map((entry) => [entry[1], entry]));
	const entries = [], errors = [];
	for (const [index, raw] of source.split("\n").entries()) {
		const line = trimGrant(raw);
		if (!line) continue;
		const found = available.get(line);
		if (!found) return makeGrantSet([], "source scope exceeds the app's admitted grants");
		entries.push([
			index + 1,
			line,
			found[2],
			found[3]
		]);
		if (found[3]) errors.push(`line ${index + 1}: ${found[3]}`);
	}
	return makeGrantSet(entries, errors.length ? `the app's grants did not parse: ${errors.join("; ")}` : null);
}
function unionGrantSets(...sets) {
	if (sets.some((set) => !validateGrantSet(set))) return makeGrantSet([], INVALID_GRANTS);
	const entries = [], seen = new Set();
	for (const set of sets) for (const entry of set.entries) if (!seen.has(entry[1])) {
		seen.add(entry[1]);
		entries.push([
			entries.length + 1,
			entry[1],
			entry[2],
			entry[3]
		]);
	}
	return makeGrantSet(entries, sets.map((set) => set.error).find(Boolean) ?? null);
}
const grantPort = (url) => Number(url.port || {
	"http:": 80,
	"https:": 443,
	"ws:": 80,
	"wss:": 443,
	"ftp:": 21
}[url.protocol]);
function bundledAsset(path, initial, target) {
	if (target !== void 0) {
		const prefix = initial.slice(0, -path.length);
		if (!initial.endsWith(path) || !target.startsWith(prefix + "/assets/")) return false;
		path = target.slice(prefix.length);
	}
	return typeof path === "string" && /^\/assets\/(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_-]+\.[A-Za-z0-9]+$/.test(path);
}
function admittingGrant(set, value, operation = "fetch", render = globalThis.__exactRender, allowSelf = true) {
	if (grantError(set)) return null;
	let target;
	try {
		target = new URL(value);
	} catch {
		return null;
	}
	const kind = operation === "websocket" ? "websocket" : "fetch";
	const scheme = target.protocol.slice(0, -1).toLowerCase(), host = target.hostname.toLowerCase(), port = grantPort(target);
	const other = set.entries.find(([, , grant]) => {
		if (!grant) return false;
		if (render && grant[0] !== "fetch" && grant[0] !== "fetch-subdomains") return false;
		if (grant[0] === kind + "-local-network") return schemeGrants[kind + "-scheme"].includes(scheme) && isLocalNetwork(host, grant[1] === "development");
		if (grant[0] === kind + "-loopback") return schemeGrants[kind + "-scheme"].includes(scheme) && isLoopback(host);
		if (grant[0] === kind + "-scheme") return grant[1] === scheme && (kind !== "fetch" || !isCloudMetadata(host));
		return grant[1] === scheme && grant[3] === port && (grant[0] === kind && grant[2] === host || grant[0] === kind + "-subdomains" && host.endsWith("." + grant[2]) && host.length > grant[2].length + 1);
	});
	if (other) return other[1];
	const page = allowSelf && kind === "fetch" && selfEntry(set);
	return page && matchesPage(target) ? page[1] : null;
}
const selfEntry = (set) => globalThis.__exactFetchSelf !== false && set?.entries?.find(([, , grant]) => grant?.[0] === "fetch-self");
const isSelfGrant = (set, line) => !!line && selfEntry(set)?.[1] === line;
function admitsFetchHop(set, url, self, render, initial) {
	if (self && !(globalThis.__exactRender && render === false && admittingGrant(set, initial, "fetch", false, false))) return !!selfEntry(set) && !grantError(set) && matchesPage(new URL(url));
	return admittingGrant(set, url, "fetch", render, false) !== null;
}
const sameOriginRequest = (request) => new Request(request, {
	mode: "same-origin",
	referrer: request.referrer,
	referrerPolicy: request.referrerPolicy,
	keepalive: request.keepalive
});
const isCspHost = (host) => {
	const body = host.endsWith(".") ? host.slice(0, -1) : host;
	return body.length > 0 && body.split(".").every((label) => /^[a-z0-9-]+$/.test(label));
};
function fetchConnectSrc(set, self) {
	if (grantError(set)) return null;
	if (self) return selfEntry(set) ? "'self'" : null;
	const sources = [];
	for (const [, , grant] of set.entries) {
		if (!grant) continue;
		const kind = grant[0];
		if (kind === "fetch-local-network" || kind === "fetch-loopback") return null;
		if (kind === "fetch-scheme") {
			sources.push(`${grant[1]}:`);
			continue;
		}
		if (kind !== "fetch" && kind !== "fetch-subdomains") continue;
		const [, scheme, host, port] = grant;
		if (scheme !== "http" && scheme !== "https" || !isCspHost(host)) return null;
		const wildcard = kind === "fetch-subdomains" ? "*." : "";
		const defaultPort = scheme === "http" ? 80 : 443;
		sources.push(port === defaultPort ? `${scheme}://${wildcard}${host}` : `${scheme}://${wildcard}${host}:${port}`);
	}
	return sources.length ? [...new Set(sources)].join(" ") : null;
}
const selfWithoutPage = (set, url) => selfEntry(set) && /^https?:\/\//i.test(url) && !hasPageOrigin();
const admitsNetwork = (set, value, operation, render) => admittingGrant(set, value, operation, render) !== null;
function admitsSecret(set, name) {
	return !String(name).startsWith("exact.kept.") && !grantError(set) && set.entries.some(([, , grant]) => grant?.[0] === "secret-keep" && grant[1] === String(name));
}
function grantPathParts(path) {
	if (typeof path !== "string") return null;
	const at = path.indexOf(":/");
	const namespace = at < 0 ? path.startsWith("/") ? "" : null : path.slice(0, at) + ":";
	if (namespace == null || ![
		"",
		"app:",
		"doc:",
		"home:",
		"bundle:",
		"desktop:",
		"documents:",
		"downloads:",
		"music:",
		"pictures:",
		"videos:",
		"screenshots:"
	].includes(namespace)) return null;
	const parts = (at < 0 ? path.slice(1) : path.slice(at + 2)).split("/").filter(Boolean);
	return parts.some((part) => part === "." || part === ".." || part.includes("\0")) ? null : [namespace, ...parts];
}
function coversPath(set, capability, path) {
	if (grantError(set)) return false;
	const target = grantPathParts(path), kind = {
		"fs.read": "fs-read",
		"fs.write": "fs-write",
		"sqlite.open": "sqlite-open"
	}[capability];
	return !!target && set.entries.some(([, , grant]) => grant?.[0] === kind && grant.slice(1).every((part, index) => target[index] === part));
}
function socketProtocols(value, socket = true) {
	if (value === void 0) return [];
	if (!socket) throw new TypeError("exactProtocols: only a WebSocket stream takes protocols");
	if (!Array.isArray(value)) throw new TypeError("exactProtocols must be an array of protocol names");
	const names = [];
	for (const name of value) {
		if (typeof name !== "string" || !/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(name)) throw new TypeError(`invalid WebSocket protocol ${JSON.stringify(name)}: expected a non-empty RFC 7230 token`);
		if (names.includes(name)) throw new TypeError(`duplicate WebSocket protocol ${JSON.stringify(name)}`);
		names.push(name);
	}
	return names;
}
function timeoutRefusal(req, url = req.url ?? "") {
	if (req.idleTimeoutMs !== void 0) {
		if (!Number.isInteger(req.idleTimeoutMs) || req.idleTimeoutMs < 1 || req.idleTimeoutMs > 36e5) return "an idle timeout must be 1 to 3600000 ms";
		if (!req.stream || req.storage != null || req.canvas || req.surface || req.longPoll || req.upload || /^[a-z][a-z0-9+.-]*:/i.test(url) && !/^(wss?|https?):/i.test(url)) return "only a WebSocket, event or byte stream takes an idle timeout";
	}
	if (req.timeoutMs !== void 0) {
		if (!Number.isInteger(req.timeoutMs) || req.timeoutMs < 1 || req.timeoutMs > 36e5) return "a request timeout must be 1 to 3600000 ms";
		if (req.stream && !req.upload) return "a stream has no timeout";
		if (req.storage != null || req.canvas || req.surface || [
			"exact-native:",
			"exact-auth:",
			"exact-share-ack:"
		].includes(url)) return "only HTTP takes a timeout";
	}
	return null;
}
function keepaliveRefusal(req, url = req.url ?? "") {
	if (!req.keepalive) return null;
	if (req.storage != null || req.canvas || req.surface || req.listen || [
		"exact-native:",
		"exact-auth:",
		"exact-share-ack:",
		"exact-process:"
	].includes(url)) return "keepalive: only HTTP takes keepalive";
	if (req.stream || req.socket || req.bytes || req.streamOpen || req.upload || req.longPoll) return "keepalive: a stream cannot use keepalive";
	if (/^[a-z][a-z0-9+.-]*:/i.test(url) && !/^https?:/i.test(url)) return "keepalive: only HTTP takes keepalive";
	if (req.bodyFrom != null) return "keepalive: cannot be combined with exactBodyFrom";
	if (req.bodyTo != null) return "keepalive: cannot be combined with exactBodyTo";
	if ((req.raw?.byteLength ?? req.bodyBytes?.byteLength ?? (typeof req.body === "string" && req.body ? req.body.length > 65536 ? req.body.length : new TextEncoder().encode(req.body).byteLength : 0)) > 65536) return "keepalive: request body exceeds 64 KiB";
	return null;
}
//#endregion
export { admitsFetchHop, admitsNetwork, admitsSecret, admittingGrant, bundledAsset, coversPath, createGrantSet, fetchConnectSrc, grantError, grantWords, hasGrant, isCloudMetadata, isLocalNetwork, isLoopback, isSelfGrant, keepaliveRefusal, knownFolderPath, rawGrantText, sameGrantDeclaration, sameOriginRequest, scopedGrantSet, selfWithoutPage, socketProtocols, timeoutRefusal, trimGrant, unionGrantSets };
