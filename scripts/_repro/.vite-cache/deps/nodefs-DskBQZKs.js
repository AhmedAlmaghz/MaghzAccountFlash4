import { r as __toESM } from "./rolldown-runtime-nwr4M8im.js";
import { n as B, s as We } from "./chunk-TDKVRJ2S-wvmb0YIC.js";
import { x as u } from "./chunk-SRXPYZFS-37G-gBtL.js";
import { t as require___vite_browser_external } from "./__vite-browser-external-CqKv7M3t.js";
// node_modules/@electric-sql/pglite/dist/fs/nodefs.js
var import___vite_browser_external = /* @__PURE__ */ __toESM(require___vite_browser_external(), 1);
u();
var m = class extends We {
	constructor(t) {
		super(t), this.rootDir = import___vite_browser_external.resolve(t), import___vite_browser_external.existsSync(import___vite_browser_external.join(this.rootDir)) || import___vite_browser_external.mkdirSync(this.rootDir);
	}
	async init(t, e) {
		return this.pg = t, { emscriptenOpts: {
			...e,
			preRun: [...e.preRun || [], (r) => {
				let c = r.FS.filesystems.NODEFS;
				r.FS.mkdir(B), r.FS.mount(c, { root: this.rootDir }, B);
			}]
		} };
	}
	async closeFs() {
		this.pg.Module.FS.quit();
	}
};
export { m as NodeFS };
