import { S as x$1, _ as R$1, b as h, p, t as z$1, v as T$1, x as u } from "./chunk-SRXPYZFS-37G-gBtL.js";
// node_modules/@electric-sql/pglite/dist/worker/index.js
u();
var W;
var T;
var C;
var M;
var B;
var w;
var x;
var L;
var P;
var A;
var _;
var O;
var R;
var v;
var G;
var k;
var E;
var D;
var S;
var i;
var H;
var U;
var g;
var K;
var q = class q extends z$1 {
	constructor(e, r) {
		super();
		R$1(this, i);
		R$1(this, W);
		R$1(this, T, 0);
		R$1(this, C, !1);
		R$1(this, M, !1);
		R$1(this, B, !1);
		R$1(this, w, new EventTarget());
		R$1(this, x);
		R$1(this, L, !1);
		R$1(this, P);
		R$1(this, A);
		R$1(this, _);
		R$1(this, O);
		R$1(this, R);
		R$1(this, v);
		R$1(this, G);
		R$1(this, k, /* @__PURE__ */ new Map());
		R$1(this, E, /* @__PURE__ */ new Set());
		R$1(this, D);
		R$1(this, S, []);
		x$1(this, P, e), x$1(this, x, p.uuid()), x$1(this, D, r?.extensions ?? {}), x$1(this, _, new Promise((o) => {
			h(this, P).addEventListener("message", (s) => {
				if (s.data.type === "here") o();
				else throw new Error("Invalid message");
			}, { once: !0 });
		})), x$1(this, O, new Promise((o) => {
			let s = (a) => {
				a.data.type === "ready" && (x$1(this, A, a.data.id), h(this, P).removeEventListener("message", s), o());
			};
			h(this, P).addEventListener("message", s);
		})), x$1(this, W, T$1(this, i, H).call(this, r));
	}
	static async create(e, r) {
		let o = new q(e, r);
		return await h(o, W), o;
	}
	get waitReady() {
		return new Promise((e) => {
			h(this, W).then(() => {
				h(this, L) ? e() : e(new Promise((r) => {
					h(this, w).addEventListener("connected", () => {
						r();
					});
				}));
			});
		});
	}
	get debug() {
		return h(this, T);
	}
	get ready() {
		return h(this, C);
	}
	get closed() {
		return h(this, M);
	}
	get isLeader() {
		return h(this, B);
	}
	async close() {
		var e;
		h(this, M) || (x$1(this, M, !0), h(this, R)?.close(), h(this, v)?.close(), (e = h(this, G)) == null || e.call(this), h(this, P).terminate());
	}
	async [Symbol.asyncDispose]() {
		await this.close();
	}
	async execProtocolRaw(e) {
		return await T$1(this, i, g).call(this, "execProtocolRaw", e);
	}
	async execProtocol(e) {
		return await T$1(this, i, g).call(this, "execProtocol", e);
	}
	async execProtocolStream(e) {
		return await T$1(this, i, g).call(this, "execProtocolStream", e);
	}
	async execProtocolRawStream(e, r) {
		await T$1(this, i, g).call(this, "execProtocolRawStream", e, r);
	}
	async syncToFs() {
		await T$1(this, i, g).call(this, "syncToFs");
	}
	async listen(e, r, o) {
		let s = p.toPostgresName(e), a = o ?? this;
		return h(this, k).has(s) || h(this, k).set(s, /* @__PURE__ */ new Set()), h(this, k).get(s).add(r), await a.exec(`LISTEN ${e}`), async (l) => {
			await this.unlisten(s, r, l);
		};
	}
	async unlisten(e, r, o) {
		await this.waitReady;
		let s = o ?? this;
		r ? h(this, k).get(e)?.delete(r) : h(this, k).delete(e), h(this, k).get(e)?.size === 0 && await s.exec(`UNLISTEN ${e}`);
	}
	onNotification(e) {
		return h(this, E).add(e), () => {
			h(this, E).delete(e);
		};
	}
	offNotification(e) {
		h(this, E).delete(e);
	}
	async dumpDataDir(e) {
		return await T$1(this, i, g).call(this, "dumpDataDir", e);
	}
	onLeaderChange(e) {
		return h(this, w).addEventListener("leader-change", e), () => {
			h(this, w).removeEventListener("leader-change", e);
		};
	}
	offLeaderChange(e) {
		h(this, w).removeEventListener("leader-change", e);
	}
	async _handleBlob(e) {
		await T$1(this, i, g).call(this, "_handleBlob", e);
	}
	async _getWrittenBlob() {
		return await T$1(this, i, g).call(this, "_getWrittenBlob");
	}
	async _cleanupBlob() {
		await T$1(this, i, g).call(this, "_cleanupBlob");
	}
	async _checkReady() {
		await this.waitReady;
	}
	async _runExclusiveQuery(e) {
		await T$1(this, i, g).call(this, "_acquireQueryLock");
		try {
			return await e();
		} finally {
			await T$1(this, i, g).call(this, "_releaseQueryLock");
		}
	}
	async _runExclusiveTransaction(e) {
		await T$1(this, i, g).call(this, "_acquireTransactionLock");
		try {
			return await e();
		} finally {
			await T$1(this, i, g).call(this, "_releaseTransactionLock");
		}
	}
};
W = /* @__PURE__ */ new WeakMap(), T = /* @__PURE__ */ new WeakMap(), C = /* @__PURE__ */ new WeakMap(), M = /* @__PURE__ */ new WeakMap(), B = /* @__PURE__ */ new WeakMap(), w = /* @__PURE__ */ new WeakMap(), x = /* @__PURE__ */ new WeakMap(), L = /* @__PURE__ */ new WeakMap(), P = /* @__PURE__ */ new WeakMap(), A = /* @__PURE__ */ new WeakMap(), _ = /* @__PURE__ */ new WeakMap(), O = /* @__PURE__ */ new WeakMap(), R = /* @__PURE__ */ new WeakMap(), v = /* @__PURE__ */ new WeakMap(), G = /* @__PURE__ */ new WeakMap(), k = /* @__PURE__ */ new WeakMap(), E = /* @__PURE__ */ new WeakMap(), D = /* @__PURE__ */ new WeakMap(), S = /* @__PURE__ */ new WeakMap(), i = /* @__PURE__ */ new WeakSet(), H = async function(e = {}) {
	for (let [c, y] of Object.entries(h(this, D))) {
		if (y instanceof URL) throw new Error("URL extensions are not supported on the client side of a worker");
		{
			let d = await y.setup(this, {}, !0);
			if (d.emscriptenOpts && console.warn(`PGlite extension ${c} returned emscriptenOpts, these are not supported on the client side of a worker`), d.namespaceObj) {
				let b = this;
				b[c] = d.namespaceObj;
			}
			d.bundlePath && console.warn(`PGlite extension ${c} returned bundlePath, this is not supported on the client side of a worker`), d.init && await d.init(), d.close && h(this, S).push(d.close);
		}
	}
	await h(this, _);
	let { extensions: r, ...o } = e;
	h(this, P).postMessage({
		type: "init",
		options: o
	}), await h(this, O);
	let s = `pglite-tab-close:${h(this, x)}`;
	x$1(this, G, await N(s));
	let a = `pglite-broadcast:${h(this, A)}`;
	x$1(this, R, new BroadcastChannel(a));
	let l = `pglite-tab:${h(this, x)}`;
	x$1(this, v, new BroadcastChannel(l)), h(this, R).addEventListener("message", async (c) => {
		c.data.type === "leader-here" ? (x$1(this, L, !1), h(this, w).dispatchEvent(new Event("leader-change")), T$1(this, i, U).call(this)) : c.data.type === "notify" && T$1(this, i, K).call(this, c.data.channel, c.data.payload);
	}), h(this, v).addEventListener("message", async (c) => {
		c.data.type === "connected" && (x$1(this, L, !0), h(this, w).dispatchEvent(new Event("connected")), x$1(this, T, await T$1(this, i, g).call(this, "getDebugLevel")), x$1(this, C, !0));
	}), h(this, P).addEventListener("message", async (c) => {
		c.data.type === "leader-now" && (x$1(this, B, !0), h(this, w).dispatchEvent(new Event("leader-change")));
	}), T$1(this, i, U).call(this), this._initArrayTypes();
}, U = async function() {
	h(this, L) || (h(this, R).postMessage({
		type: "tab-here",
		id: h(this, x)
	}), setTimeout(() => T$1(this, i, U).call(this), 16));
}, g = async function(e, ...r) {
	let o = p.uuid(), s = {
		type: "rpc-call",
		callId: o,
		method: e,
		args: r
	};
	return h(this, v).postMessage(s), await new Promise((a, l) => {
		let c = (b) => {
			if (b.data.callId !== o) return;
			d();
			let f = b.data;
			if (f.type === "rpc-return") a(f.result);
			else if (f.type === "rpc-error") {
				let F = new Error(f.error.message);
				Object.assign(F, f.error), l(F);
			} else l(/* @__PURE__ */ new Error("Invalid message"));
		}, y = () => {
			d(), l(new $());
		}, d = () => {
			h(this, v).removeEventListener("message", c), h(this, w).removeEventListener("leader-change", y);
		};
		h(this, w).addEventListener("leader-change", y), h(this, v).addEventListener("message", c);
	});
}, K = function(e, r) {
	let o = h(this, k).get(e);
	if (o) for (let s of o) queueMicrotask(() => s(r));
	for (let s of h(this, E)) queueMicrotask(() => s(e, r));
};
var z = q;
async function te({ init: m }) {
	postMessage({ type: "here" });
	let n = await new Promise((y) => {
		addEventListener("message", (d) => {
			d.data.type === "init" && y(d.data.options);
		}, { once: !0 });
	}), e = n.id ?? `${import.meta.url}:${n.dataDir ?? ""}`;
	postMessage({
		type: "ready",
		id: e
	});
	let r = `pglite-election-lock:${e}`, o = `pglite-broadcast:${e}`, s = new BroadcastChannel(o), a = /* @__PURE__ */ new Set();
	await N(r);
	let l = m(n);
	s.onmessage = async (y) => {
		let d = y.data;
		switch (d.type) {
			case "tab-here": J(d.id, await l, a);
		}
	}, s.postMessage({
		type: "leader-here",
		id: e
	}), postMessage({ type: "leader-now" }), (await l).onNotification((y, d) => {
		s.postMessage({
			type: "notify",
			channel: y,
			payload: d
		});
	});
}
function J(m, n, e) {
	if (e.has(m)) return;
	e.add(m);
	let r = `pglite-tab:${m}`, o = `pglite-tab-close:${m}`, s = new BroadcastChannel(r);
	navigator.locks.request(o, () => new Promise((l) => {
		s.close(), e.delete(m), l();
	}));
	let a = V(m, n);
	s.addEventListener("message", async (l) => {
		let c = l.data;
		switch (c.type) {
			case "rpc-call": {
				await n.waitReady;
				let { callId: y, method: d, args: b } = c;
				try {
					let f = await a[d](...b);
					s.postMessage({
						type: "rpc-return",
						callId: y,
						result: f
					});
				} catch (f) {
					console.error(f), s.postMessage({
						type: "rpc-error",
						callId: y,
						error: { message: f.message }
					});
				}
				break;
			}
		}
	}), s.postMessage({ type: "connected" });
}
function V(m, n) {
	let e = null, r = null;
	return N(`pglite-tab-close:${m}`).then(() => {
		r && n.exec("ROLLBACK"), e?.(), r?.();
	}), {
		async getDebugLevel() {
			return n.debug;
		},
		async close() {
			await n.close();
		},
		async execProtocol(s) {
			let { messages: a, data: l } = await n.execProtocol(s);
			if (l.byteLength !== l.buffer.byteLength) {
				let c = new ArrayBuffer(l.byteLength), y = new Uint8Array(c);
				return y.set(l), {
					messages: a,
					data: y
				};
			} else return {
				messages: a,
				data: l
			};
		},
		async execProtocolStream(s) {
			return await n.execProtocolStream(s);
		},
		async execProtocolRawStream(s, a) {
			return await n.execProtocolRawStream(s, a);
		},
		async execProtocolRaw(s) {
			let a = await n.execProtocolRaw(s);
			if (a.byteLength !== a.buffer.byteLength) {
				let l = new ArrayBuffer(a.byteLength), c = new Uint8Array(l);
				return c.set(a), c;
			} else return a;
		},
		async dumpDataDir(s) {
			return await n.dumpDataDir(s);
		},
		async syncToFs() {
			return await n.syncToFs();
		},
		async _handleBlob(s) {
			return await n._handleBlob(s);
		},
		async _getWrittenBlob() {
			return await n._getWrittenBlob();
		},
		async _cleanupBlob() {
			return await n._cleanupBlob();
		},
		async _checkReady() {
			return await n._checkReady();
		},
		async _acquireQueryLock() {
			return new Promise((s) => {
				n._runExclusiveQuery(() => new Promise((a) => {
					e = a, s();
				}));
			});
		},
		async _releaseQueryLock() {
			e?.(), e = null;
		},
		async _acquireTransactionLock() {
			return new Promise((s) => {
				n._runExclusiveTransaction(() => new Promise((a) => {
					r = a, s();
				}));
			});
		},
		async _releaseTransactionLock() {
			r?.(), r = null;
		}
	};
}
var $ = class extends Error {
	constructor() {
		super("Leader changed, pending operation in indeterminate state");
	}
};
async function N(m) {
	let n;
	return await new Promise((e) => {
		navigator.locks.request(m, () => new Promise((r) => {
			n = r, e();
		}));
	}), n;
}
export { $ as LeaderChangedError, z as PGliteWorker, te as worker };
