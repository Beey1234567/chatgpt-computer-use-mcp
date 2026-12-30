// Runs the real server against a real window: look, fill, type, press, click, scroll, drag.
// It moves the mouse for a few seconds.

import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { after, before, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { ComputerUse } from "chatgpt-computer-use-mcp";
import { withLabel } from "../src/engine.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const folder = mkdtempSync(path.join(os.tmpdir(), "computer use ")); // the space is on purpose
const file = path.join(folder, "state.txt");
const compiler = path.join(process.env.WINDIR, "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe"); // part of Windows
const waiting = new Map();
let server, form, nextId = 1;

const rpc = (method, params) =>
	new Promise((resolve) => {
		const id = nextId++;
		waiting.set(id, resolve);
		server.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
	});
async function use(name, args, tries = 5) {
	const { result } = await rpc("tools/call", { name, arguments: args });
	const text = result.content.filter((part) => part.type === "text").map((part) => part.text).join("\n");
	if (/user input was detected/.test(text) && tries) {
		// Someone moved the mouse, so the engine wants a fresh look first.
		await use("capture", { app });
		return use(name, args, tries - 1);
	}
	if (result.isError) throw new Error(`${name}: ${text}`);
	return { text, picture: result.content.find((part) => part.type === "image") };
}
function state() {
	const [name, notes, size, saved, top, opened, column, chosen] = readFileSync(file, "utf8").split("\r\n");
	return { name, notes, size, saved: Number(saved), top: Number(top), opened, column, chosen };
}
async function until(check, what) {
	for (let i = 0; i < 50; i++) {
		try {
			if (check(state())) return;
		} catch {}
		await sleep(100);
	}
	assert.fail(`${what}: ${existsSync(file) ? readFileSync(file, "utf8") : "no window"}`);
}
const element = (tree, pattern) => {
	const row = tree.split("\n").find((line) => pattern.test(line));
	assert.ok(row, `no ${pattern} in:\n${tree}`);
	return Number(/\d+/.exec(row)[0]);
};
const app = "Computer use test";

before(async () => {
	server = spawn(process.execPath, [path.join(here, "..", "src", "index.mjs")], { cwd: folder, stdio: ["pipe", "pipe", "inherit"] });
	createInterface({ input: server.stdout }).on("line", (line) => {
		const message = JSON.parse(line);
		waiting.get(message.id)?.(message);
	});
	const window = path.join(folder, "test window.exe");
	execFileSync(compiler, ["/nologo", "/target:winexe", `/out:${window}`, path.join(here, "form.cs")]);
	form = spawn(window, [file], { stdio: "ignore" });
	await until((now) => now.name === "", "test window");
});
after(async () => {
	form?.kill();
	server?.stdin.end();
	await sleep(500);
	rmSync(folder, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
});

test("introduces itself and lists its tools", async () => {
	const hello = await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } });
	assert.equal(hello.result.protocolVersion, "2025-06-18");
	assert.ok((await rpc("tools/list")).result.tools.some((tool) => tool.name === "capture"));
	assert.equal((await rpc("no/such")).error.code, -32601);
});

test("finds the window, fills a field, types, presses a key and clicks", async () => {
	assert.match((await use("list_windows")).text, /Computer use test/);
	const look = await use("capture", { app });
	assert.ok(look.picture.data.length > 1000);
	await use("set_value", { app, element_index: element(look.text, /Name/), value: "Ada" });
	await until((now) => now.name === "Ada", "set_value");
	await use("click", { app, element_index: element(look.text, /Notes/) });
	await use("type_text", { app, text: "héllo wörld" });
	await until((now) => now.notes === "héllo wörld", "type_text");
	await use("press_key", { app, key: "Shift+Home" });
	await use("press_key", { app, key: "BackSpace" });
	await until((now) => now.notes === "", "press_key");
	const saved = await use("click", { app, element_index: element(look.text, /Save/), look: true });
	assert.ok(saved.picture, "look returns a new screenshot");
	await until((now) => now.saved === 1, "click");
});

test("drags a card into the other column", async () => {
	const { text } = await use("capture", { app, text: false });
	const [width, height] = /(\d+)x(\d+)/.exec(text).slice(1).map(Number);
	assert.equal(state().column, "To do");
	await use("drag", { app, from_x: width * 0.44, from_y: height * 0.42, to_x: width * 0.81, to_y: height * 0.6 });
	await until((now) => now.column === "Done", "drag");
});

test("scrolls, double-clicks, and picks from a menu and a dropdown", async () => {
	const { text } = await use("capture", { app, text: false });
	const [width, height] = /(\d+)x(\d+)/.exec(text).slice(1).map(Number);
	const at = { app, x: width * 0.1, y: height * 0.5 };
	await use("scroll", { ...at, scroll_y: 600 });
	await until((now) => now.top > 0, "scroll");
	await use("click", { ...at, click_count: 2 });
	await until((now) => /^Row \d+$/.test(now.opened), "double click");

	await use("click", { app, x: width * 0.81, y: height * 0.6, mouse_button: "right" });
	await use("press_key", { app, key: "Down" });
	await use("press_key", { app, key: "Down" });
	await use("press_key", { app, key: "Return" });
	await until((now) => now.chosen === "Archive", "right-click menu");

	// An open dropdown is a second screenshot, with its own x and y.
	const look = await use("capture", { app });
	const open = await use("click", { app, element_index: element(look.text, /Size/), look: true });
	const [, id, wide, high] = /(screenshot-1) (\d+)x(\d+)/.exec(open.text);
	await use("click", { app, screenshot_id: id, x: wide / 2, y: (high * 5) / 6 });
	await until((now) => now.size === "Large", "dropdown");
});

test("explains mistakes instead of crashing", async () => {
	await assert.rejects(use("capture", { app: "no such window anywhere" }), /list_windows/);
	await assert.rejects(use("click", { app }), /element_index/);
	await assert.rejects(use("nope", {}), /Unknown tool/);
});

test("maps every tool, and answers each one", async () => {
	const { tools } = (await rpc("tools/list")).result;
	const names = tools.map((tool) => tool.name).sort();
	assert.deepEqual(names, [
		"activate_window", "capture", "click", "drag", "element_action", "launch_app", "list_apps",
		"list_windows", "press_key", "record_audio", "scroll", "set_value", "type_text",
	]);
	await use("activate_window", { app });
	assert.match((await use("list_apps")).text, /\t/);
	assert.equal((await use("list_apps", { search: "no such app anywhere" })).text, "No app matches.");
	const opened = path.join(folder, "opened.exe"); // launch_app takes a full path too
	execFileSync(compiler, ["/nologo", "/target:winexe", `/out:${opened}`, path.join(here, "opened.cs")]);
	await use("launch_app", { app: opened });
	for (let i = 0; i < 30 && !(await use("list_windows")).text.includes("Opened by the test"); i++) await sleep(200);
	assert.match((await use("list_windows")).text, /Opened by the test/);
	await use("press_key", { app: "Opened by the test", key: "Alt+F4" });
	const look = await use("capture", { app });
	await use("element_action", { app, element_index: element(look.text, /list/i), action: "Raise" }).catch((error) =>
		assert.match(error.message, /action/i), // the engine names the actions this element has
	);
});

test("records the PC's sound", async (t) => {
	const { result } = await rpc("tools/call", { name: "record_audio", arguments: { seconds: 1 } });
	if (result.isError && process.env.CI) return t.skip(result.content[0].text); // no sound card there
	assert.equal(result.content[0].type, "audio");
	assert.equal(Buffer.from(result.content[0].data, "base64").toString("latin1", 0, 4), "RIFF");
});

test("the SDK works on its own, and an app list is a hard limit", async () => {
	const pc = new ComputerUse();
	const only = new ComputerUse({ apps: "some-other-app" });
	try {
		const steady = async (step) => {
			for (let left = 5; ; left--) {
				try {
					return await step();
				} catch (error) {
					if (!left || !/user input was detected/.test(error.message)) throw error;
					await pc.capture(app); // someone moved the mouse; look again
				}
			}
		};
		const view = await pc.capture(app);
		assert.ok(view.text.includes("Save") && view.screenshots[0].width > 100);
		await steady(() => pc.setValue(app, element(view.text, /Notes/), "from the SDK"));
		await until((now) => now.notes === "from the SDK", "SDK setValue");
		await steady(() => pc.click(app, { element: element(view.text, /Save/) }));
		await until((now) => now.saved === 2, "SDK click");
		assert.deepEqual(await only.listWindows(), []);
		await assert.rejects(only.capture(app), /No open window/);
		await assert.rejects(only.launchApp("notepad.exe"), /allowed list/);
	} finally {
		pc.close();
		only.close();
	}
});

test("puts your own words in the on-screen note, on a copy", () => {
	const dir = mkdtempSync(path.join(os.tmpdir(), "cua-label-"));
	try {
		const file = path.join(dir, "engine.exe");
		writeFileSync(file, "[Codex is using your computer]Esc to cancel");
		assert.equal(withLabel(file, undefined), file);
		assert.equal(withLabel(file, "x".repeat(29)), file);
		assert.equal(readFileSync(withLabel(file, "My bot"), "utf8"), `[${" ".repeat(11)}My bot${" ".repeat(11)}]Esc to cancel`);
		assert.match(readFileSync(file, "utf8"), /Codex is using/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
