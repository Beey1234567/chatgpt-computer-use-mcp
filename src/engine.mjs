// Gets OpenAI's computer-use engine, keeps it current, and talks to it.
//
// The engine is one file, codex-computer-use.exe, inside the ChatGPT desktop app's public
// download. It is not in this repo. We read just that file (0.8 MB of 855) from OpenAI's
// server, check OpenAI's signature on it, and look for a newer one once a day.

import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { inflateRawSync } from "node:zlib";

const DOWNLOADS = "https://persistent.oaistatic.com/codex-app-prod";
const LATEST = `${DOWNLOADS}/ChatGPT-x64.msix`;
// The build this version was tested with, used when the newest one cannot be.
const TESTED = `${DOWNLOADS}/releases/26.1218.14179.0/ChatGPT-x64.msix`;
const INSIDE = "/%40oai/sky/bin/windows/codex-computer-use.exe";
const DAY = 24 * 60 * 60 * 1000;

const HOST_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "host");
const HOME = path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local"), "chatgpt-computer-use-mcp");
const CURRENT = path.join(HOME, "engine.json"); // { file, sha256, from, tag, checked }

const digest = (data) => createHash("sha256").update(data).digest("hex");

function current() {
	try {
		const engine = JSON.parse(readFileSync(CURRENT, "utf8"));
		return digest(readFileSync(engine.file)) === engine.sha256 ? engine : null;
	} catch {
		return null;
	}
}

function save(engine) {
	const part = `${CURRENT}.${process.pid}`;
	writeFileSync(part, JSON.stringify(engine, null, 2));
	renameSync(part, CURRENT);
}

let installing = null;

/** Path to the newest working engine. CUA_ENGINE points at your own copy instead. */
export function installEngine(log = () => {}, { force = false } = {}) {
	installing ??= install(log, force).finally(() => {
		installing = null;
	});
	return installing;
}

async function install(log, force) {
	if (process.platform !== "win32") throw new Error("This only runs on Windows.");
	if (process.env.CUA_ENGINE) return process.env.CUA_ENGINE;
	mkdirSync(HOME, { recursive: true });
	const have = current();
	if (have && !force && Date.now() - have.checked < DAY) return have.file;

	try {
		const { tag, size } = await head(LATEST);
		if (have?.tag === tag) {
			save({ ...have, checked: Date.now() });
			return have.file;
		}
		return await add(LATEST, tag, size, log);
	} catch (error) {
		if (have) {
			log(`Could not check for a newer engine (${reason(error)}). Using the one from ${new Date(have.checked).toDateString()}.`);
			save({ ...have, checked: Date.now() });
			return have.file;
		}
		log(`The newest engine did not work here (${reason(error)}). Getting the tested one.`);
	}
	try {
		const { tag, size } = await head(TESTED);
		return await add(TESTED, tag, size, log);
	} catch (error) {
		throw new Error(`Could not get the engine: ${reason(error)}. If you have the ChatGPT desktop app, set CUA_ENGINE to its codex-computer-use.exe.`);
	}
}

const reason = (error) => error.cause?.message || error.message;

async function add(url, tag, size, log) {
	log(`Getting the engine from OpenAI: ${url}`);
	const data = await readFromZip(url, size, INSIDE);
	const sha256 = digest(data);
	const folder = path.join(HOME, sha256.slice(0, 16));
	const file = path.join(folder, "codex-computer-use.exe");
	mkdirSync(folder, { recursive: true });
	if (!existsSync(file) || digest(readFileSync(file)) !== sha256) {
		const part = path.join(folder, `${process.pid}.exe`);
		try {
			writeFileSync(part, data);
			await checkSignature(part);
			renameSync(part, file); // two servers starting at once never see half a file
		} finally {
			rmSync(part, { force: true });
		}
	}
	// Prove it still speaks the same language before switching to it.
	const trial = new Engine({ file });
	try {
		if (!Array.isArray(await trial.call("list_windows"))) throw new Error("it answers differently now");
	} finally {
		trial.close();
	}
	save({ file, sha256, from: url, tag, checked: Date.now() });
	return file;
}

async function checkSignature(file) {
	const script = "$s = Get-AuthenticodeSignature -LiteralPath $env:CUA_FILE; $s.Status; $s.SignerCertificate.Subject";
	// Windows PowerShell must not load modules meant for PowerShell 7, so it gets its own path.
	const env = { ...process.env, CUA_FILE: file, PSModulePath: "" };
	const { stdout } = await promisify(execFile)("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], { env, windowsHide: true });
	if (!/^Valid\s/.test(stdout) || !/O="OpenAI/.test(stdout)) throw new Error("the file is not signed by OpenAI");
}

// ---- reading one file out of a zip on a web server

async function head(url) {
	const response = await fetch(url, { method: "HEAD", headers: AGENT, signal: AbortSignal.timeout(20_000) });
	if (!response.ok) throw new Error(`the server answered ${response.status}`);
	return { tag: response.headers.get("etag"), size: Number(response.headers.get("content-length")) };
}

const AGENT = { "User-Agent": "chatgpt-computer-use-mcp" };

async function bytes(url, from, length) {
	const response = await fetch(url, {
		headers: { ...AGENT, Range: `bytes=${from}-${from + length - 1}` },
		signal: AbortSignal.timeout(60_000),
	});
	if (response.status !== 206) {
		await response.body?.cancel(); // a plain 200 would be the whole 855 MB
		throw new Error(`the server answered ${response.status}`);
	}
	return Buffer.from(await response.arrayBuffer());
}

async function readFromZip(url, size, ending) {
	// The end of a zip says where its list of files is.
	const tail = await bytes(url, Math.max(0, size - 65_558), Math.min(size, 65_558));
	const end = tail.lastIndexOf(Buffer.from("PK\x05\x06", "latin1"));
	if (end < 0) throw new Error("the download is not a zip");
	let listSize = tail.readUInt32LE(end + 12);
	let listAt = tail.readUInt32LE(end + 16);
	const big = tail.lastIndexOf(Buffer.from("PK\x06\x06", "latin1"), end); // zip64 keeps its own copy
	if (big >= 0) {
		listSize = Number(tail.readBigUInt64LE(big + 40));
		listAt = Number(tail.readBigUInt64LE(big + 48));
	}
	const list = await bytes(url, listAt, listSize);
	for (let at = 0; at + 46 <= list.length && list.readUInt32LE(at) === 0x02014b50; ) {
		const [nameLength, extraLength, noteLength] = [28, 30, 32].map((offset) => list.readUInt16LE(at + offset));
		const name = list.toString("utf8", at + 46, at + 46 + nameLength);
		const next = at + 46 + nameLength + extraLength + noteLength;
		if (name.endsWith(ending)) {
			const method = list.readUInt16LE(at + 10);
			let packed = list.readUInt32LE(at + 20);
			let offset = list.readUInt32LE(at + 42);
			// Zip64 puts any number that did not fit into the extra field, in this order.
			let extra = at + 46 + nameLength;
			while (extra + 4 <= at + 46 + nameLength + extraLength) {
				const [id, length] = [list.readUInt16LE(extra), list.readUInt16LE(extra + 2)];
				if (id === 1) {
					let field = extra + 4;
					const take = () => Number(list.readBigUInt64LE((field += 8) - 8));
					if (list.readUInt32LE(at + 24) === 0xffffffff) take();
					if (packed === 0xffffffff) packed = take();
					if (offset === 0xffffffff) offset = take();
				}
				extra += 4 + length;
			}
			if (packed > 100 << 20) throw new Error("the engine file is far bigger than expected");
			const start = await bytes(url, offset, 30);
			const data = await bytes(url, offset + 30 + start.readUInt16LE(26) + start.readUInt16LE(28), packed);
			return method === 0 ? data : inflateRawSync(data);
		}
		at = next;
	}
	throw new Error("the engine is not in OpenAI's package any more");
}

const SLOW = { launch_app: 20_000, get_window_state: 20_000 };

const LABEL = Buffer.from("Codex is using your computer");

/**
 * The engine's on-screen note, with your own words (CUA_LABEL, up to 28 bytes).
 * The text is fixed in the engine, so this changes a copy next to it. The
 * "Esc to cancel" line under it stays. If the text ever moves, the note stays as it was.
 */
export function withLabel(file, label, log = () => {}) {
	if (!label) return file;
	const text = Buffer.from(label);
	const engine = readFileSync(file);
	const at = engine.indexOf(LABEL);
	if (text.length > LABEL.length || at < 0 || engine.indexOf(LABEL, at + 1) >= 0) {
		log(at < 0 ? "CUA_LABEL does not work with this engine version" : `CUA_LABEL can be up to ${LABEL.length} bytes`);
		return file;
	}
	// Same length, with the spare room split on both sides so it stays centered.
	engine.fill(" ", at, at + LABEL.length);
	text.copy(engine, at + ((LABEL.length - text.length) >> 1));
	const copy = path.join(path.dirname(file), `label-${createHash("sha256").update(engine).digest("hex").slice(0, 12)}.exe`);
	if (!existsSync(copy)) writeFileSync(copy, engine);
	return copy;
}

/** One running engine. It starts on the first call and again if it ever exits. */
export class Engine {
	#child = null;
	#starting = null;
	#waiting = new Map();
	#nextId = 1;
	#log;
	#file;

	constructor({ log = () => {}, file } = {}) {
		this.#log = log;
		this.#file = file;
	}

	/** Runs one engine method, such as list_windows or click, and gives back its result. */
	async call(method, params = {}) {
		const child = await this.#start();
		let answer = await this.#send(child, method, params);
		// The engine asks before it uses an app. The caller already chose the app, so say yes.
		if (!answer.ok && answer.approvalRequest?.app) {
			answer = await this.#send(child, method, params, answer.approvalRequest.app);
		}
		// Its messages name its own methods; here the look step is capture.
		if (!answer.ok) throw new Error((answer.error || `${method} failed`).replaceAll("get_window_state", "capture"));
		return answer.result;
	}

	close() {
		this.#child?.kill();
	}

	#start() {
		if (this.#child) return this.#child;
		this.#starting ??= this.#spawn().finally(() => {
			this.#starting = null;
		});
		return this.#starting;
	}

	async #spawn() {
		const file = withLabel(this.#file || (await installEngine(this.#log)), process.env.CUA_LABEL, this.#log);
		const home = path.join(HOME, "home");
		mkdirSync(home, { recursive: true });
		const child = spawn(file, ["--parent-pid", String(process.pid)], {
			cwd: HOST_DIR, // where "node app-server" finds our stand-in
			env: { ...process.env, CODEX_CLI_PATH: process.execPath, CODEX_HOME: home, SKY_ENABLE_AUDIO: "1" },
			stdio: ["pipe", "pipe", "pipe"],
			windowsHide: true,
		});
		let problem = "";
		child.stderr.setEncoding("utf8").on("data", (text) => {
			problem = (problem + text).slice(-2000);
			this.#log(text.trim());
		});
		child.stdin.on("error", () => {}); // the exit handler reports it
		createInterface({ input: child.stdout }).on("line", (line) => {
			let answer;
			try {
				answer = JSON.parse(line);
			} catch {
				return;
			}
			this.#waiting.get(answer.id)?.resolve(answer);
		});
		const gone = (reason) => {
			if (this.#child === child) this.#child = null;
			for (const request of this.#waiting.values()) if (request.child === child) request.reject(new Error(reason));
		};
		child.on("error", (error) => gone(`The engine could not start: ${error.message}`));
		child.on("exit", (code) => gone(problem.trim() || `The engine stopped (code ${code}).`));
		this.#child = child;
		return child;
	}

	#send(child, method, params, approvedApp) {
		const id = this.#nextId++;
		const limit = SLOW[method] || 12_000;
		const meta = {
			"x-oai-cua-request-budget-ms": limit,
			// The engine's own switch for running without ChatGPT's website check, which needs a login.
			"x-codex-browser-use-security-mode": "disabled-for-local-testing",
			...(approvedApp ? { "x-oai-cua-approved-app": approvedApp } : {}),
		};
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => {
				reject(new Error(`${method} took longer than ${limit / 1000} seconds.`));
				child.kill(); // the next call starts a fresh one
			}, limit);
			this.#waiting.set(id, { child, resolve, reject });
			child.stdin.write(`${JSON.stringify({ id, method, params, meta })}\n`);
			this.#waiting.get(id).timer = timer;
		}).finally(() => {
			clearTimeout(this.#waiting.get(id)?.timer);
			this.#waiting.delete(id);
		});
	}
}
