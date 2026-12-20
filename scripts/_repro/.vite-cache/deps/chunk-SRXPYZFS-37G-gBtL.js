import { r as __toESM } from "./rolldown-runtime-nwr4M8im.js";
// node_modules/@electric-sql/pglite/dist/chunk-QY3QWFKW.js
var p$2 = Object.create;
var i = Object.defineProperty;
var c$2 = Object.getOwnPropertyDescriptor;
var f$2 = Object.getOwnPropertyNames;
var l = Object.getPrototypeOf;
var s$2 = Object.prototype.hasOwnProperty;
var a$1 = (t) => {
	throw TypeError(t);
};
var _$2 = (t, e, o) => e in t ? i(t, e, {
	enumerable: !0,
	configurable: !0,
	writable: !0,
	value: o
}) : t[e] = o;
var d$1 = (t, e) => () => (t && (e = t(t = 0)), e);
var D$1 = (t, e) => () => (e || t((e = { exports: {} }).exports, e), e.exports);
var F$1 = (t, e) => {
	for (var o in e) i(t, o, {
		get: e[o],
		enumerable: !0
	});
};
var g$2 = (t, e, o, m) => {
	if (e && typeof e == "object" || typeof e == "function") for (let r of f$2(e)) !s$2.call(t, r) && r !== o && i(t, r, {
		get: () => e[r],
		enumerable: !(m = c$2(e, r)) || m.enumerable
	});
	return t;
};
var L$1 = (t, e, o) => (o = t != null ? p$2(l(t)) : {}, g$2(e || !t || !t.__esModule ? i(o, "default", {
	value: t,
	enumerable: !0
}) : o, t));
var P$2 = (t, e, o) => _$2(t, typeof e != "symbol" ? e + "" : e, o);
var n = (t, e, o) => e.has(t) || a$1("Cannot " + o);
var h$1 = (t, e, o) => (n(t, e, "read from private field"), o ? o.call(t) : e.get(t));
var R$1 = (t, e, o) => e.has(t) ? a$1("Cannot add the same private member more than once") : e instanceof WeakSet ? e.add(t) : e.set(t, o);
var x$1 = (t, e, o, m) => (n(t, e, "write to private field"), m ? m.call(t, o) : e.set(t, o), o);
var T$1 = (t, e, o) => (n(t, e, "access private method"), o);
var U = (t, e, o, m) => ({
	set _(r) {
		x$1(t, e, r, o);
	},
	get _() {
		return h$1(t, e, m);
	}
});
var u$1 = d$1(() => {
	"use strict";
});
// node_modules/@electric-sql/pglite/dist/chunk-VVBUWNGP.js
u$1();
var d = Object.defineProperty;
var f$1 = (t, e) => {
	for (var r in e) d(t, r, {
		get: e[r],
		enumerable: !0
	});
};
var p$1 = {};
f$1(p$1, {
	IN_NODE: () => s$1,
	WASM_PREFIX: () => m$1,
	getFsBundle: () => w$1,
	instantiateWasm: () => b$1,
	pgliteProc: () => y$2,
	rmdirRecursive: () => u,
	startArtifactDownload: () => c$1,
	toPostgresName: () => v$1,
	uuid: () => S$1
});
function h() {
	let t = process.type;
	return t === "renderer" || t === "worker" || t === "service-worker";
}
var s$1 = typeof process == "object" && typeof process.versions == "object" && typeof process.versions.node == "string" && !h();
var m$1 = "/pglite";
var a = /* @__PURE__ */ new Map();
async function c$1(t) {
	s$1 || a.has(t.toString()) || a.set(t.toString(), fetch(t));
}
var o$2 = /* @__PURE__ */ new Map();
var y$2 = globalThis && typeof globalThis.process < "u" ? globalThis.process : { exitCode: void 0 };
async function b$1(t, e, r) {
	if (r || o$2.has(e.toString())) {
		let i = r || o$2.get(e.toString());
		return {
			instance: await WebAssembly.instantiate(i, t),
			module: i
		};
	}
	if (s$1) {
		let i = await (await import("./__vite-browser-external-CqKv7M3t.js").then((m) => /* @__PURE__ */ __toESM(m.default, 1))).readFile(e), { module: n, instance: l } = await WebAssembly.instantiate(i, t);
		return o$2.set(e.toString(), n), {
			instance: l,
			module: n
		};
	} else {
		a.has(e.toString()) || c$1(e);
		let i = await a.get(e.toString()), { module: n, instance: l } = await WebAssembly.instantiateStreaming(i.clone(), t);
		return o$2.set(e.toString(), n), {
			instance: l,
			module: n
		};
	}
}
async function w$1(t) {
	return s$1 ? (await (await import("./__vite-browser-external-CqKv7M3t.js").then((m) => /* @__PURE__ */ __toESM(m.default, 1))).readFile(t)).buffer : (c$1(t), (await a.get(t.toString())).clone().arrayBuffer());
}
var S$1 = () => {
	if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID();
	let t = /* @__PURE__ */ new Uint8Array(16);
	if (globalThis.crypto?.getRandomValues) globalThis.crypto.getRandomValues(t);
	else for (let r = 0; r < t.length; r++) t[r] = Math.floor(Math.random() * 256);
	t[6] = t[6] & 15 | 64, t[8] = t[8] & 63 | 128;
	let e = [];
	return t.forEach((r) => {
		e.push(r.toString(16).padStart(2, "0"));
	}), e.slice(0, 4).join("") + "-" + e.slice(4, 6).join("") + "-" + e.slice(6, 8).join("") + "-" + e.slice(8, 10).join("") + "-" + e.slice(10).join("");
};
function v$1(t) {
	let e;
	return t.startsWith("\"") && t.endsWith("\"") ? e = t.substring(1, t.length - 1) : e = t.toLowerCase(), e;
}
function u(t, e) {
	try {
		let r = t.readdir(e).filter((i) => i !== "." && i !== "..");
		for (let i of r) {
			let n = e + "/" + i;
			try {
				t.readdir(n), u(t, n);
			} catch {
				t.unlink(n);
			}
		}
		t.rmdir(e);
	} catch {
		try {
			t.unlink(e);
		} catch {}
	}
}
// node_modules/@electric-sql/pglite/dist/chunk-2B24BK54.js
var dn = {};
F$1(dn, {
	ABSTIME: () => xt,
	ACLITEM: () => Lt,
	BIT: () => Vt,
	BOOL: () => fe,
	BPCHAR: () => Ge,
	BYTEA: () => me,
	CHAR: () => mt,
	CID: () => gt,
	CIDR: () => It,
	CIRCLE: () => Ct,
	DATE: () => _e,
	FLOAT4: () => Ve,
	FLOAT8: () => Fe,
	GTSVECTOR: () => Zt,
	INET: () => Pt,
	INT2: () => Oe,
	INT4: () => Ue,
	INT8: () => ye,
	INTERVAL: () => Ut,
	JSON: () => be,
	JSONB: () => He,
	MACADDR: () => Nt,
	MACADDR8: () => Et,
	MONEY: () => Tt,
	NUMERIC: () => Gt,
	OID: () => ke,
	PATH: () => Bt,
	PG_DEPENDENCIES: () => Jt,
	PG_LSN: () => Wt,
	PG_NDISTINCT: () => Kt,
	PG_NODE_TREE: () => At,
	POLYGON: () => Dt,
	REFCURSOR: () => Qt,
	REGCLASS: () => zt,
	REGCONFIG: () => en,
	REGDICTIONARY: () => tn,
	REGNAMESPACE: () => nn,
	REGOPER: () => vt,
	REGOPERATOR: () => Ht,
	REGPROC: () => yt,
	REGPROCEDURE: () => _t,
	REGROLE: () => rn,
	REGTYPE: () => qt,
	RELTIME: () => Mt,
	SMGR: () => St,
	TEXT: () => he,
	TID: () => ht,
	TIME: () => Ot,
	TIMESTAMP: () => ve,
	TIMESTAMPTZ: () => ge,
	TIMETZ: () => kt,
	TINTERVAL: () => Rt,
	TSQUERY: () => Xt,
	TSVECTOR: () => $t,
	TXID_SNAPSHOT: () => jt,
	UUID: () => Yt,
	VARBIT: () => Ft,
	VARCHAR: () => Qe,
	XID: () => bt,
	XML: () => wt,
	arrayParser: () => pn,
	arraySerializer: () => qe,
	parseType: () => se,
	parsers: () => sn,
	serializers: () => an,
	types: () => ze
});
u$1();
var dt = globalThis.JSON.parse;
var ft = globalThis.JSON.stringify;
var fe = 16;
var me = 17;
var mt = 18;
var ye = 20;
var Oe = 21;
var Ue = 23;
var yt = 24;
var he = 25;
var ke = 26;
var ht = 27;
var bt = 28;
var gt = 29;
var be = 114;
var wt = 142;
var At = 194;
var St = 210;
var Bt = 602;
var Dt = 604;
var It = 650;
var Ve = 700;
var Fe = 701;
var xt = 702;
var Mt = 703;
var Rt = 704;
var Ct = 718;
var Et = 774;
var Tt = 790;
var Nt = 829;
var Pt = 869;
var Lt = 1033;
var Ge = 1042;
var Qe = 1043;
var _e = 1082;
var Ot = 1083;
var ve = 1114;
var ge = 1184;
var Ut = 1186;
var kt = 1266;
var Vt = 1560;
var Ft = 1562;
var Gt = 1700;
var Qt = 1790;
var _t = 2202;
var vt = 2203;
var Ht = 2204;
var zt = 2205;
var qt = 2206;
var Yt = 2950;
var jt = 2970;
var Wt = 3220;
var Kt = 3361;
var Jt = 3402;
var $t = 3614;
var Xt = 3615;
var Zt = 3642;
var en = 3734;
var tn = 3769;
var He = 3802;
var nn = 4089;
var rn = 4096;
var ze = {
	string: {
		to: he,
		from: [
			he,
			Qe,
			Ge
		],
		serialize: (t) => t instanceof Date ? t.toISOString() : t.toString(),
		parse: (t) => t
	},
	number: {
		to: 0,
		from: [
			Oe,
			Ue,
			ke,
			Ve,
			Fe
		],
		serialize: (t) => t.toString(),
		parse: (t) => +t
	},
	bigint: {
		to: ye,
		from: [ye],
		serialize: (t) => t.toString(),
		parse: (t) => {
			let e = BigInt(t);
			return e < Number.MIN_SAFE_INTEGER || e > Number.MAX_SAFE_INTEGER ? e : Number(e);
		}
	},
	json: {
		to: be,
		from: [be, He],
		serialize: (t) => typeof t == "string" ? t : ft(t, (e, n) => typeof n == "bigint" ? n.toString() : n),
		parse: (t) => dt(t)
	},
	boolean: {
		to: fe,
		from: [fe],
		serialize: (t) => {
			if (typeof t == "boolean") return t ? "t" : "f";
			if (typeof t == "number") {
				if (t === 1) return "t";
				if (t === 0) return "f";
			} else if (typeof t == "string") {
				let e = t.trim().toLowerCase();
				if ([
					"true",
					"t",
					"yes",
					"y",
					"on",
					"1"
				].includes(e)) return "t";
				if ([
					"false",
					"f",
					"no",
					"n",
					"off",
					"0"
				].includes(e)) return "f";
			}
			throw new Error("Invalid input for boolean type");
		},
		parse: (t) => t === "t"
	},
	date: {
		to: ge,
		from: [
			_e,
			ve,
			ge
		],
		serialize: (t) => {
			if (typeof t == "string") return t;
			if (typeof t == "number") return new Date(t).toISOString();
			if (t instanceof Date) return t.toISOString();
			throw new Error("Invalid input for date type");
		},
		parse: (t) => new Date(t)
	},
	bytea: {
		to: me,
		from: [me],
		serialize: (t) => {
			if (!(t instanceof Uint8Array)) throw new Error("Invalid input for bytea type");
			return "\\x" + Array.from(t).map((e) => e.toString(16).padStart(2, "0")).join("");
		},
		parse: (t) => {
			let e = t.slice(2);
			return Uint8Array.from({ length: e.length / 2 }, (n, s) => parseInt(e.substring(s * 2, (s + 1) * 2), 16));
		}
	}
};
var we = on(ze);
var sn = we.parsers;
var an = we.serializers;
function se(t, e, n) {
	if (t === null) return null;
	let s = n?.[e] ?? we.parsers[e];
	return s ? s(t, e) : t;
}
function on(t) {
	return Object.keys(t).reduce(({ parsers: e, serializers: n }, s) => {
		let { to: i, from: a, serialize: u, parse: m } = t[s];
		return n[i] = u, n[s] = u, e[s] = m, Array.isArray(a) ? a.forEach((l) => {
			e[l] = m, n[l] = u;
		}) : (e[a] = m, n[a] = u), {
			parsers: e,
			serializers: n
		};
	}, {
		parsers: {},
		serializers: {}
	});
}
var un = /\\/g;
var cn = /"/g;
function ln(t) {
	return t.replace(un, "\\\\").replace(cn, "\\\"");
}
function qe(t, e, n) {
	if (Array.isArray(t) === !1) return t;
	if (!t.length) return "{}";
	let s = t[0], i = n === 1020 ? ";" : ",";
	return Array.isArray(s) ? `{${t.map((a) => qe(a, e, n)).join(i)}}` : `{${t.map((a) => (a === void 0 && (a = null), a === null ? "null" : "\"" + ln(e ? e(a) : a.toString()) + "\"")).join(i)}}`;
}
var de = {
	i: 0,
	char: null,
	str: "",
	quoted: !1,
	last: 0,
	p: null
};
function pn(t, e, n) {
	return de.i = de.last = 0, Ye(de, t, e, n)[0];
}
function Ye(t, e, n, s) {
	let i = [], a = s === 1020 ? ";" : ",";
	for (; t.i < e.length; t.i++) {
		if (t.char = e[t.i], t.quoted) t.char === "\\" ? t.str += e[++t.i] : t.char === "\"" ? (i.push(n ? n(t.str) : t.str), t.str = "", t.quoted = e[t.i + 1] === "\"", t.last = t.i + 2) : t.str += t.char;
		else if (t.char === "\"") t.quoted = !0;
		else if (t.char === "{") t.last = ++t.i, i.push(Ye(t, e, n, s));
		else if (t.char === "}") {
			if (t.last < t.i) {
				let u = e.slice(t.last, t.i);
				u === "NULL" && !t.quoted ? i.push(null) : i.push(n ? n(u) : u);
			}
			t.quoted = !1, t.last = t.i + 1;
			break;
		} else if (t.char === a && t.p !== "}" && t.p !== "\"") {
			let u = e.slice(t.last, t.i);
			u === "NULL" && !t.quoted ? i.push(null) : i.push(n ? n(u) : u), t.last = t.i + 1;
		}
		t.p = t.char;
	}
	return t.last < t.i && i.push(n ? n(e.slice(t.last, t.i + 1)) : e.slice(t.last, t.i + 1)), i;
}
var hn = {};
F$1(hn, {
	parseDescribeStatementResults: () => yn,
	parseResults: () => fn
});
u$1();
function fn(t, e, n, s) {
	let i = [], a = {
		rows: [],
		fields: []
	}, u = 0, m = {
		...e,
		...n?.parsers
	};
	return t.forEach((l) => {
		switch (l.name) {
			case "rowDescription":
				a.fields = l.fields.map((C) => ({
					name: C.name,
					dataTypeID: C.dataTypeID
				}));
				break;
			case "dataRow": {
				if (!a) break;
				let U = l;
				n?.rowMode === "array" ? a.rows.push(U.fields.map((C, te) => se(C, a.fields[te].dataTypeID, m))) : a.rows.push(Object.fromEntries(U.fields.map((C, te) => [a.fields[te].name, se(C, a.fields[te].dataTypeID, m)])));
				break;
			}
			case "commandComplete": u += mn(l), i.push({
				...a,
				affectedRows: u,
				...s ? { blob: s } : {}
			}), a = {
				rows: [],
				fields: []
			};
		}
	}), i.length === 0 && i.push({
		affectedRows: 0,
		rows: [],
		fields: []
	}), i;
}
function mn(t) {
	let e = t.text.split(" ");
	switch (e[0]) {
		case "INSERT": return parseInt(e[2], 10);
		case "UPDATE":
		case "DELETE":
		case "COPY":
		case "MERGE": return parseInt(e[1], 10);
		default: return 0;
	}
}
function yn(t) {
	let e = t.find((n) => n.name === "parameterDescription");
	return e ? e.dataTypeIDs : [];
}
var Ce = {};
F$1(Ce, {
	AuthenticationCleartextPassword: () => V,
	AuthenticationMD5Password: () => F,
	AuthenticationOk: () => k,
	AuthenticationSASL: () => G,
	AuthenticationSASLContinue: () => Q,
	AuthenticationSASLFinal: () => _$1,
	BackendKeyDataMessage: () => W,
	CommandCompleteMessage: () => $,
	CopyDataMessage: () => v,
	CopyResponse: () => H,
	DataRowMessage: () => X,
	DatabaseError: () => E$1,
	Field: () => z$1,
	NoticeMessage: () => Z,
	NotificationResponseMessage: () => K,
	ParameterDescriptionMessage: () => Y,
	ParameterStatusMessage: () => j,
	ReadyForQueryMessage: () => J,
	RowDescriptionMessage: () => q,
	bindComplete: () => Se,
	closeComplete: () => Be,
	copyDone: () => Re,
	emptyQuery: () => Me,
	noData: () => De,
	parseComplete: () => Ae,
	portalSuspended: () => Ie,
	replicationStart: () => xe
});
u$1();
var Ae = {
	name: "parseComplete",
	length: 5
};
var Se = {
	name: "bindComplete",
	length: 5
};
var Be = {
	name: "closeComplete",
	length: 5
};
var De = {
	name: "noData",
	length: 5
};
var Ie = {
	name: "portalSuspended",
	length: 5
};
var xe = {
	name: "replicationStart",
	length: 4
};
var Me = {
	name: "emptyQuery",
	length: 4
};
var Re = {
	name: "copyDone",
	length: 4
};
var k = class {
	constructor(e) {
		this.length = e;
		this.name = "authenticationOk";
	}
};
var V = class {
	constructor(e) {
		this.length = e;
		this.name = "authenticationCleartextPassword";
	}
};
var F = class {
	constructor(e, n) {
		this.length = e;
		this.salt = n;
		this.name = "authenticationMD5Password";
	}
};
var G = class {
	constructor(e, n) {
		this.length = e;
		this.mechanisms = n;
		this.name = "authenticationSASL";
	}
};
var Q = class {
	constructor(e, n) {
		this.length = e;
		this.data = n;
		this.name = "authenticationSASLContinue";
	}
};
var _$1 = class {
	constructor(e, n) {
		this.length = e;
		this.data = n;
		this.name = "authenticationSASLFinal";
	}
};
var E$1 = class extends Error {
	constructor(n, s, i) {
		super(n);
		this.length = s;
		this.name = i;
	}
};
var v = class {
	constructor(e, n) {
		this.length = e;
		this.chunk = n;
		this.name = "copyData";
	}
};
var H = class {
	constructor(e, n, s, i) {
		this.length = e;
		this.name = n;
		this.binary = s;
		this.columnTypes = new Array(i);
	}
};
var z$1 = class {
	constructor(e, n, s, i, a, u, m) {
		this.name = e;
		this.tableID = n;
		this.columnID = s;
		this.dataTypeID = i;
		this.dataTypeSize = a;
		this.dataTypeModifier = u;
		this.format = m;
	}
};
var q = class {
	constructor(e, n) {
		this.length = e;
		this.fieldCount = n;
		this.name = "rowDescription";
		this.fields = new Array(this.fieldCount);
	}
};
var Y = class {
	constructor(e, n) {
		this.length = e;
		this.parameterCount = n;
		this.name = "parameterDescription";
		this.dataTypeIDs = new Array(this.parameterCount);
	}
};
var j = class {
	constructor(e, n, s) {
		this.length = e;
		this.parameterName = n;
		this.parameterValue = s;
		this.name = "parameterStatus";
	}
};
var W = class {
	constructor(e, n, s) {
		this.length = e;
		this.processID = n;
		this.secretKey = s;
		this.name = "backendKeyData";
	}
};
var K = class {
	constructor(e, n, s, i) {
		this.length = e;
		this.processId = n;
		this.channel = s;
		this.payload = i;
		this.name = "notification";
	}
};
var J = class {
	constructor(e, n) {
		this.length = e;
		this.status = n;
		this.name = "readyForQuery";
	}
};
var $ = class {
	constructor(e, n) {
		this.length = e;
		this.text = n;
		this.name = "commandComplete";
	}
};
var X = class {
	constructor(e, n) {
		this.length = e;
		this.fields = n;
		this.name = "dataRow";
		this.fieldCount = n.length;
	}
};
var Z = class {
	constructor(e, n) {
		this.length = e;
		this.message = n;
		this.name = "notice";
	}
};
var vn = {};
F$1(vn, {
	Parser: () => pe,
	messages: () => Ce,
	serialize: () => We
});
u$1();
u$1();
u$1();
u$1();
function T(t) {
	let e = t.length;
	for (let n = t.length - 1; n >= 0; n--) {
		let s = t.charCodeAt(n);
		s > 127 && s <= 2047 ? e++ : s > 2047 && s <= 65535 && (e += 2), s >= 56320 && s <= 57343 && n--;
	}
	return e;
}
var b;
var g$1;
var P$1;
var ae;
var L;
var S;
var ie;
var N;
var je;
var R = class {
	constructor(e = 256) {
		this.size = e;
		R$1(this, S);
		R$1(this, b);
		R$1(this, g$1, 5);
		R$1(this, P$1, !1);
		R$1(this, ae, new TextEncoder());
		R$1(this, L, 0);
		x$1(this, b, T$1(this, S, ie).call(this, e));
	}
	addInt32(e) {
		return T$1(this, S, N).call(this, 4), h$1(this, b).setInt32(h$1(this, g$1), e, h$1(this, P$1)), x$1(this, g$1, h$1(this, g$1) + 4), this;
	}
	addInt16(e) {
		return T$1(this, S, N).call(this, 2), h$1(this, b).setInt16(h$1(this, g$1), e, h$1(this, P$1)), x$1(this, g$1, h$1(this, g$1) + 2), this;
	}
	addCString(e) {
		return e && this.addString(e), T$1(this, S, N).call(this, 1), h$1(this, b).setUint8(h$1(this, g$1), 0), U(this, g$1)._++, this;
	}
	addString(e = "") {
		let n = T(e);
		return T$1(this, S, N).call(this, n), h$1(this, ae).encodeInto(e, new Uint8Array(h$1(this, b).buffer, h$1(this, g$1))), x$1(this, g$1, h$1(this, g$1) + n), this;
	}
	add(e) {
		return T$1(this, S, N).call(this, e.byteLength), new Uint8Array(h$1(this, b).buffer).set(new Uint8Array(e), h$1(this, g$1)), x$1(this, g$1, h$1(this, g$1) + e.byteLength), this;
	}
	flush(e) {
		let n = T$1(this, S, je).call(this, e);
		return x$1(this, g$1, 5), x$1(this, b, T$1(this, S, ie).call(this, this.size)), new Uint8Array(n);
	}
};
b = /* @__PURE__ */ new WeakMap(), g$1 = /* @__PURE__ */ new WeakMap(), P$1 = /* @__PURE__ */ new WeakMap(), ae = /* @__PURE__ */ new WeakMap(), L = /* @__PURE__ */ new WeakMap(), S = /* @__PURE__ */ new WeakSet(), ie = function(e) {
	return new DataView(new ArrayBuffer(e));
}, N = function(e) {
	if (h$1(this, b).byteLength - h$1(this, g$1) < e) {
		let s = h$1(this, b).buffer, i = s.byteLength + (s.byteLength >> 1) + e;
		x$1(this, b, T$1(this, S, ie).call(this, i)), new Uint8Array(h$1(this, b).buffer).set(new Uint8Array(s));
	}
}, je = function(e) {
	if (e) {
		h$1(this, b).setUint8(h$1(this, L), e);
		let n = h$1(this, g$1) - (h$1(this, L) + 1);
		h$1(this, b).setInt32(h$1(this, L) + 1, n, h$1(this, P$1));
	}
	return h$1(this, b).buffer.slice(e ? 0 : 5, h$1(this, g$1));
};
var f = new R();
var bn = (t) => {
	f.addInt16(3).addInt16(0);
	for (let s of Object.keys(t)) f.addCString(s).addCString(t[s]);
	f.addCString("client_encoding").addCString("UTF8");
	let e = f.addCString("").flush(), n = e.byteLength + 4;
	return new R().addInt32(n).add(e).flush();
};
var gn = () => {
	let t = /* @__PURE__ */ new DataView(/* @__PURE__ */ new ArrayBuffer(8));
	return t.setInt32(0, 8, !1), t.setInt32(4, 80877103, !1), new Uint8Array(t.buffer);
};
var wn = (t) => f.addCString(t).flush(112);
var An = (t, e) => (f.addCString(t).addInt32(T(e)).addString(e), f.flush(112));
var Sn = (t) => f.addString(t).flush(112);
var Bn = (t) => f.addCString(t).flush(81);
var Dn = [];
var In = (t) => {
	let e = t.name ?? "";
	e.length > 63 && (console.error("Warning! Postgres only supports 63 characters for query names."), console.error("You supplied %s (%s)", e, e.length), console.error("This can cause conflicts and silent errors executing queries"));
	let n = f.addCString(e).addCString(t.text).addInt16(t.types?.length ?? 0);
	return t.types?.forEach((s) => n.addInt32(s)), f.flush(80);
};
var O = new R();
var xn = (t, e) => {
	for (let n = 0; n < t.length; n++) {
		let s = e ? e(t[n], n) : t[n];
		if (s === null) f.addInt16(0), O.addInt32(-1);
		else if (s instanceof ArrayBuffer || ArrayBuffer.isView(s)) {
			let i = ArrayBuffer.isView(s) ? s.buffer.slice(s.byteOffset, s.byteOffset + s.byteLength) : s;
			f.addInt16(1), O.addInt32(i.byteLength), O.add(i);
		} else f.addInt16(0), O.addInt32(T(s)), O.addString(s);
	}
};
var Mn = (t = {}) => {
	let e = t.portal ?? "", n = t.statement ?? "", s = t.binary ?? !1, i = t.values ?? Dn, a = i.length;
	return f.addCString(e).addCString(n), f.addInt16(a), xn(i, t.valueMapper), f.addInt16(a), f.add(O.flush()), f.addInt16(s ? 1 : 0), f.flush(66);
};
var Rn = new Uint8Array([
	69,
	0,
	0,
	0,
	9,
	0,
	0,
	0,
	0,
	0
]);
var Cn = (t) => {
	if (!t || !t.portal && !t.rows) return Rn;
	let e = t.portal ?? "", n = t.rows ?? 0, s = T(e), i = 4 + s + 1 + 4, a = new DataView(new ArrayBuffer(1 + i));
	return a.setUint8(0, 69), a.setInt32(1, i, !1), new TextEncoder().encodeInto(e, new Uint8Array(a.buffer, 5)), a.setUint8(s + 5, 0), a.setUint32(a.byteLength - 4, n, !1), new Uint8Array(a.buffer);
};
var En = (t, e) => {
	let n = /* @__PURE__ */ new DataView(/* @__PURE__ */ new ArrayBuffer(16));
	return n.setInt32(0, 16, !1), n.setInt16(4, 1234, !1), n.setInt16(6, 5678, !1), n.setInt32(8, t, !1), n.setInt32(12, e, !1), new Uint8Array(n.buffer);
};
var Ee = (t, e) => {
	let n = new R();
	return n.addCString(e), n.flush(t);
};
var Tn = f.addCString("P").flush(68);
var Nn = f.addCString("S").flush(68);
var Pn = (t) => t.name ? Ee(68, `${t.type}${t.name ?? ""}`) : t.type === "P" ? Tn : Nn;
var Ln = (t) => {
	return Ee(67, `${t.type}${t.name ?? ""}`);
};
var On = (t) => f.add(t).flush(100);
var Un = (t) => Ee(102, t);
var oe = (t) => new Uint8Array([
	t,
	0,
	0,
	0,
	4
]);
var kn = oe(72);
var Vn = oe(83);
var Fn = oe(88);
var Gn = oe(99);
var We = {
	startup: bn,
	password: wn,
	requestSsl: gn,
	sendSASLInitialResponseMessage: An,
	sendSCRAMClientFinalMessage: Sn,
	query: Bn,
	parse: In,
	bind: Mn,
	execute: Cn,
	describe: Pn,
	close: Ln,
	flush: () => kn,
	sync: () => Vn,
	end: () => Fn,
	copyData: On,
	copyDone: () => Gn,
	copyFail: Un,
	cancel: En
};
u$1();
u$1();
var Te = {
	text: 0,
	binary: 1
};
u$1();
var Qn = /* @__PURE__ */ new ArrayBuffer(0);
var M;
var w;
var ce;
var le;
var ee;
var ue = class {
	constructor(e = 0) {
		R$1(this, M, new DataView(Qn));
		R$1(this, w);
		R$1(this, ce, "utf-8");
		R$1(this, le, new TextDecoder(h$1(this, ce)));
		R$1(this, ee, !1);
		x$1(this, w, e);
	}
	setBuffer(e, n) {
		x$1(this, w, e), x$1(this, M, new DataView(n));
	}
	int16() {
		let e = h$1(this, M).getInt16(h$1(this, w), h$1(this, ee));
		return x$1(this, w, h$1(this, w) + 2), e;
	}
	byte() {
		let e = h$1(this, M).getUint8(h$1(this, w));
		return U(this, w)._++, e;
	}
	int32() {
		let e = h$1(this, M).getInt32(h$1(this, w), h$1(this, ee));
		return x$1(this, w, h$1(this, w) + 4), e;
	}
	string(e) {
		return h$1(this, le).decode(this.bytes(e));
	}
	cstring() {
		let e = h$1(this, w), n = e;
		for (; h$1(this, M).getUint8(n++) !== 0;);
		let s = this.string(n - e - 1);
		return x$1(this, w, n), s;
	}
	bytes(e) {
		let n = h$1(this, M).buffer.slice(h$1(this, w), h$1(this, w) + e);
		return x$1(this, w, h$1(this, w) + e), new Uint8Array(n);
	}
};
M = /* @__PURE__ */ new WeakMap(), w = /* @__PURE__ */ new WeakMap(), ce = /* @__PURE__ */ new WeakMap(), le = /* @__PURE__ */ new WeakMap(), ee = /* @__PURE__ */ new WeakMap();
var Ne = 1;
var Ke = Ne + 4;
var Je = /* @__PURE__ */ new ArrayBuffer(0);
var A;
var B;
var D;
var o$1;
var c;
var $e;
var Xe;
var Ze;
var et;
var tt;
var nt;
var rt;
var Pe;
var st;
var it;
var at;
var ot;
var ut;
var ct;
var lt;
var pt;
var Le;
var pe = class {
	constructor() {
		R$1(this, c);
		R$1(this, A, new DataView(Je));
		R$1(this, B, 0);
		R$1(this, D, 0);
		R$1(this, o$1, new ue());
	}
	parse(e, n) {
		T$1(this, c, $e).call(this, ArrayBuffer.isView(e) ? e.buffer.slice(e.byteOffset, e.byteOffset + e.byteLength) : e);
		let s = h$1(this, D) + h$1(this, B), i = h$1(this, D);
		for (; i + Ke <= s;) {
			let a = h$1(this, A).getUint8(i), u = h$1(this, A).getUint32(i + Ne, !1), m = Ne + u;
			if (m + i <= s && u > 0) n(T$1(this, c, Xe).call(this, i + Ke, a, u, h$1(this, A).buffer)), i += m;
			else break;
		}
		i === s ? (x$1(this, A, new DataView(Je)), x$1(this, B, 0), x$1(this, D, 0)) : (x$1(this, B, s - i), x$1(this, D, i));
	}
};
A = /* @__PURE__ */ new WeakMap(), B = /* @__PURE__ */ new WeakMap(), D = /* @__PURE__ */ new WeakMap(), o$1 = /* @__PURE__ */ new WeakMap(), c = /* @__PURE__ */ new WeakSet(), $e = function(e) {
	if (h$1(this, B) > 0) {
		let n = h$1(this, B) + e.byteLength;
		if (n + h$1(this, D) > h$1(this, A).byteLength) {
			let i;
			if (n <= h$1(this, A).byteLength && h$1(this, D) >= h$1(this, B)) i = h$1(this, A).buffer;
			else {
				let a = h$1(this, A).byteLength * 2;
				for (; n >= a;) a *= 2;
				i = new ArrayBuffer(a);
			}
			new Uint8Array(i).set(new Uint8Array(h$1(this, A).buffer, h$1(this, D), h$1(this, B))), x$1(this, A, new DataView(i)), x$1(this, D, 0);
		}
		new Uint8Array(h$1(this, A).buffer).set(new Uint8Array(e), h$1(this, D) + h$1(this, B)), x$1(this, B, n);
	} else x$1(this, A, new DataView(e)), x$1(this, D, 0), x$1(this, B, e.byteLength);
}, Xe = function(e, n, s, i) {
	switch (n) {
		case 50: return Se;
		case 49: return Ae;
		case 51: return Be;
		case 110: return De;
		case 115: return Ie;
		case 99: return Re;
		case 87: return xe;
		case 73: return Me;
		case 68: return T$1(this, c, ut).call(this, e, s, i);
		case 67: return T$1(this, c, et).call(this, e, s, i);
		case 90: return T$1(this, c, Ze).call(this, e, s, i);
		case 65: return T$1(this, c, st).call(this, e, s, i);
		case 82: return T$1(this, c, pt).call(this, e, s, i);
		case 83: return T$1(this, c, ct).call(this, e, s, i);
		case 75: return T$1(this, c, lt).call(this, e, s, i);
		case 69: return T$1(this, c, Le).call(this, e, s, i, "error");
		case 78: return T$1(this, c, Le).call(this, e, s, i, "notice");
		case 84: return T$1(this, c, it).call(this, e, s, i);
		case 116: return T$1(this, c, ot).call(this, e, s, i);
		case 71: return T$1(this, c, nt).call(this, e, s, i);
		case 72: return T$1(this, c, rt).call(this, e, s, i);
		case 100: return T$1(this, c, tt).call(this, e, s, i);
		default: return new E$1("received invalid response: " + n.toString(16), s, "error");
	}
}, Ze = function(e, n, s) {
	h$1(this, o$1).setBuffer(e, s);
	return new J(n, h$1(this, o$1).string(1));
}, et = function(e, n, s) {
	h$1(this, o$1).setBuffer(e, s);
	return new $(n, h$1(this, o$1).cstring());
}, tt = function(e, n, s) {
	let i = s.slice(e, e + (n - 4));
	return new v(n, new Uint8Array(i));
}, nt = function(e, n, s) {
	return T$1(this, c, Pe).call(this, e, n, s, "copyInResponse");
}, rt = function(e, n, s) {
	return T$1(this, c, Pe).call(this, e, n, s, "copyOutResponse");
}, Pe = function(e, n, s, i) {
	h$1(this, o$1).setBuffer(e, s);
	let a = h$1(this, o$1).byte() !== 0, u = h$1(this, o$1).int16(), m = new H(n, i, a, u);
	for (let l = 0; l < u; l++) m.columnTypes[l] = h$1(this, o$1).int16();
	return m;
}, st = function(e, n, s) {
	h$1(this, o$1).setBuffer(e, s);
	return new K(n, h$1(this, o$1).int32(), h$1(this, o$1).cstring(), h$1(this, o$1).cstring());
}, it = function(e, n, s) {
	h$1(this, o$1).setBuffer(e, s);
	let i = h$1(this, o$1).int16(), a = new q(n, i);
	for (let u = 0; u < i; u++) a.fields[u] = T$1(this, c, at).call(this);
	return a;
}, at = function() {
	return new z$1(h$1(this, o$1).cstring(), h$1(this, o$1).int32(), h$1(this, o$1).int16(), h$1(this, o$1).int32(), h$1(this, o$1).int16(), h$1(this, o$1).int32(), h$1(this, o$1).int16() === 0 ? Te.text : Te.binary);
}, ot = function(e, n, s) {
	h$1(this, o$1).setBuffer(e, s);
	let i = h$1(this, o$1).int16(), a = new Y(n, i);
	for (let u = 0; u < i; u++) a.dataTypeIDs[u] = h$1(this, o$1).int32();
	return a;
}, ut = function(e, n, s) {
	h$1(this, o$1).setBuffer(e, s);
	let i = h$1(this, o$1).int16(), a = new Array(i);
	for (let u = 0; u < i; u++) {
		let m = h$1(this, o$1).int32();
		a[u] = m === -1 ? null : h$1(this, o$1).string(m);
	}
	return new X(n, a);
}, ct = function(e, n, s) {
	h$1(this, o$1).setBuffer(e, s);
	return new j(n, h$1(this, o$1).cstring(), h$1(this, o$1).cstring());
}, lt = function(e, n, s) {
	h$1(this, o$1).setBuffer(e, s);
	return new W(n, h$1(this, o$1).int32(), h$1(this, o$1).int32());
}, pt = function(e, n, s) {
	h$1(this, o$1).setBuffer(e, s);
	let i = h$1(this, o$1).int32();
	switch (i) {
		case 0: return new k(n);
		case 3: return new V(n);
		case 5: return new F(n, h$1(this, o$1).bytes(4));
		case 10: {
			let a = [];
			for (;;) {
				let u = h$1(this, o$1).cstring();
				if (u.length === 0) return new G(n, a);
				a.push(u);
			}
		}
		case 11: return new Q(n, h$1(this, o$1).string(n - 8));
		case 12: return new _$1(n, h$1(this, o$1).string(n - 8));
		default: throw new Error("Unknown authenticationOk message type " + i);
	}
}, Le = function(e, n, s, i) {
	h$1(this, o$1).setBuffer(e, s);
	let a = {}, u = h$1(this, o$1).string(1);
	for (; u !== "\0";) a[u] = h$1(this, o$1).cstring(), u = h$1(this, o$1).string(1);
	let m = a.M, l = i === "notice" ? new Z(n, m) : new E$1(m, n, i);
	return l.severity = a.S, l.code = a.C, l.detail = a.D, l.hint = a.H, l.position = a.P, l.internalPosition = a.p, l.internalQuery = a.q, l.where = a.W, l.schema = a.s, l.table = a.t, l.column = a.c, l.dataType = a.d, l.constraint = a.n, l.file = a.F, l.line = a.L, l.routine = a.R, l;
};
// node_modules/@electric-sql/pglite/dist/chunk-F4GETNPB.js
u$1();
var o = {
	part: "part",
	container: "container"
};
function s(t, r, ...e) {
	let a = t.length - 1, p = e.length - 1;
	if (p !== -1) {
		if (p === 0) {
			t[a] = t[a] + e[0] + r;
			return;
		}
		t[a] = t[a] + e[0], t.push(...e.slice(1, p)), t.push(e[p] + r);
	}
}
function y$1(t, ...r) {
	let e = [t[0]];
	e.raw = [t.raw[0]];
	let a = [];
	for (let p = 0; p < r.length; p++) {
		let n = r[p], i = p + 1;
		if (n?._templateType === o.part) {
			s(e, t[i], n.str), s(e.raw, t.raw[i], n.str);
			continue;
		}
		if (n?._templateType === o.container) {
			s(e, t[i], ...n.strings), s(e.raw, t.raw[i], ...n.strings.raw), a.push(...n.values);
			continue;
		}
		e.push(t[i]), e.raw.push(t.raw[i]), a.push(n);
	}
	return {
		_templateType: "container",
		strings: e,
		values: a
	};
}
function g(t, ...r) {
	let { strings: e, values: a } = y$1(t, ...r);
	return {
		query: [e[0], ...a.flatMap((p, n) => [`$${n + 1}`, e[n + 1]])].join(""),
		params: a
	};
}
// node_modules/@electric-sql/pglite/dist/chunk-SRXPYZFS.js
u$1();
u$1();
function E(h) {
	let s = h.e;
	return s.query = h.query, s.params = h.params, s.queryOptions = h.options, s;
}
var P;
var p;
var t;
var y;
var x;
var m;
var _;
var z = class {
	constructor() {
		R$1(this, t);
		this.serializers = { ...an };
		this.parsers = { ...sn };
		R$1(this, P, !1);
		R$1(this, p, !1);
	}
	async _initArrayTypes({ force: s = !1 } = {}) {
		if (h$1(this, P) && !s) return;
		x$1(this, P, !0);
		let e = await this.query(`
      SELECT b.oid, b.typarray
      FROM pg_catalog.pg_type a
      LEFT JOIN pg_catalog.pg_type b ON b.oid = a.typelem
      WHERE a.typcategory = 'A'
      GROUP BY b.oid, b.typarray
      ORDER BY b.oid
    `);
		for (let r of e.rows) this.serializers[r.typarray] = (o) => qe(o, this.serializers[r.oid], r.typarray), this.parsers[r.typarray] = (o) => pn(o, this.parsers[r.oid], r.typarray);
	}
	async refreshArrayTypes() {
		await this._initArrayTypes({ force: !0 });
	}
	async query(s, e, r) {
		return await this._checkReady(), await this._runExclusiveTransaction(async () => await T$1(this, t, x).call(this, s, e, r));
	}
	async sql(s, ...e) {
		let { query: r, params: o } = g(s, ...e);
		return await this.query(r, o);
	}
	async exec(s, e) {
		return await this._checkReady(), await this._runExclusiveTransaction(async () => await T$1(this, t, m).call(this, s, e));
	}
	async describeQuery(s, e) {
		let r = [];
		try {
			await T$1(this, t, y).call(this, We.parse({
				text: s,
				types: e?.paramTypes
			}), e), r = await T$1(this, t, y).call(this, We.describe({ type: "S" }), e);
		} catch (n) {
			throw n instanceof E$1 ? E({
				e: n,
				options: e,
				params: void 0,
				query: s
			}) : n;
		} finally {
			r.push(...await T$1(this, t, y).call(this, We.sync(), e));
		}
		let o = r.find((n) => n.name === "parameterDescription"), i = r.find((n) => n.name === "rowDescription");
		return {
			queryParams: o?.dataTypeIDs.map((n) => ({
				dataTypeID: n,
				serializer: this.serializers[n]
			})) ?? [],
			resultFields: i?.fields.map((n) => ({
				name: n.name,
				dataTypeID: n.dataTypeID,
				parser: this.parsers[n.dataTypeID]
			})) ?? []
		};
	}
	async transaction(s) {
		return await this._checkReady(), await this._runExclusiveTransaction(async () => {
			await T$1(this, t, m).call(this, "BEGIN"), x$1(this, p, !0);
			let e = !1, r = () => {
				if (e) throw new Error("Transaction is closed");
			}, o = {
				query: async (i, c, u) => (r(), await T$1(this, t, x).call(this, i, c, u)),
				sql: async (i, ...c) => {
					let { query: u, params: n } = g(i, ...c);
					return await T$1(this, t, x).call(this, u, n);
				},
				exec: async (i, c) => (r(), await T$1(this, t, m).call(this, i, c)),
				rollback: async () => {
					r(), await T$1(this, t, m).call(this, "ROLLBACK"), e = !0;
				},
				listen: async (i, c) => (r(), await this.listen(i, c, o)),
				get closed() {
					return e;
				}
			};
			try {
				let i = await s(o);
				return e || (e = !0, await T$1(this, t, m).call(this, "COMMIT")), x$1(this, p, !1), i;
			} catch (i) {
				throw e || await T$1(this, t, m).call(this, "ROLLBACK"), x$1(this, p, !1), i;
			}
		});
	}
	async runExclusive(s) {
		return await this._runExclusiveQuery(s);
	}
};
P = /* @__PURE__ */ new WeakMap(), p = /* @__PURE__ */ new WeakMap(), t = /* @__PURE__ */ new WeakSet(), y = async function(s, e = {}) {
	return await this.execProtocolStream(s, {
		...e,
		syncToFs: !1
	});
}, x = async function(s, e = [], r) {
	return await this._runExclusiveQuery(async () => {
		T$1(this, t, _).call(this, "runQuery", s, e, r), await this._handleBlob(r?.blob);
		let o = [];
		try {
			let c = await T$1(this, t, y).call(this, We.parse({
				text: s,
				types: r?.paramTypes
			}), r), u = yn(await T$1(this, t, y).call(this, We.describe({ type: "S" }), r)), n = e.map((b, k) => {
				let D = u[k];
				if (b == null) return null;
				let v = r?.serializers?.[D] ?? this.serializers[D];
				return v ? v(b) : b.toString();
			});
			o = [
				...c,
				...await T$1(this, t, y).call(this, We.bind({ values: n }), r),
				...await T$1(this, t, y).call(this, We.describe({ type: "P" }), r),
				...await T$1(this, t, y).call(this, We.execute({}), r)
			];
		} catch (c) {
			throw c instanceof E$1 ? E({
				e: c,
				options: r,
				params: e,
				query: s
			}) : c;
		} finally {
			o.push(...await T$1(this, t, y).call(this, We.sync(), r));
		}
		await this._cleanupBlob(), h$1(this, p) || await this.syncToFs();
		let i = await this._getWrittenBlob();
		return fn(o, this.parsers, r, i)[0];
	});
}, m = async function(s, e) {
	return await this._runExclusiveQuery(async () => {
		T$1(this, t, _).call(this, "runExec", s, e), await this._handleBlob(e?.blob);
		let r = [];
		try {
			r = await T$1(this, t, y).call(this, We.query(s), e);
		} catch (i) {
			throw i instanceof E$1 ? E({
				e: i,
				options: e,
				params: void 0,
				query: s
			}) : i;
		} finally {
			r.push(...await T$1(this, t, y).call(this, We.sync(), e));
		}
		this._cleanupBlob(), h$1(this, p) || await this.syncToFs();
		let o = await this._getWrittenBlob();
		return fn(r, this.parsers, e, o);
	});
}, _ = function(...s) {
	this.debug > 0 && console.log(...s);
};
export { x$1 as S, R$1 as _, We as a, h$1 as b, he as c, vn as d, yn as f, P$2 as g, L$1 as h, K as i, hn as l, D$1 as m, Ce as n, Z as o, p$1 as p, E$1 as r, dn as s, z as t, pe as u, T$1 as v, u$1 as x, U as y };
