// The SDK: every engine command as a method that returns plain data.
//
//   import { ComputerUse } from "chatgpt-computer-use-mcp";
//   const pc = new ComputerUse();
//   const view = await pc.capture("Notepad");

import { readFile, rm } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { Engine } from "./engine.mjs";

const AUDIO = "computer-audio"; // what the engine calls the PC's sound when it asks
const round = (value, name) => {
	if (!Number.isFinite(value)) throw new Error(`${name} must be a number.`);
	return Math.round(value);
};

export class ComputerUse {
	#engine;
	#allowed;
	#screens = new Map(); // window id -> its latest main screenshot
	#queue = Promise.resolve();

	/**
	 * @param {{ apps?: string, log?: (text: string) => void }} [options]
	 * apps: a comma list such as "notepad,chrome". With it, nothing else can be seen or used.
	 */
	constructor({ apps = process.env.CUA_APPS || "", log } = {}) {
		this.#engine = new Engine({ log });
		this.#allowed = apps.toLowerCase().split(",").map((name) => name.trim()).filter(Boolean);
	}

	close() {
		this.#engine.close();
	}

	/** Open windows: [{ id, app, title }] */
	listWindows() {
		return this.#turn(() => this.#windows());
	}

	/** Installed apps: [{ id, displayName, windows, ... }] */
	listApps() {
		return this.#turn(async () => (await this.#engine.call("list_apps")).filter((app) => this.#mayUse(`${app.id} ${app.displayName}`)));
	}

	/** Opens an app by its id from listApps, or by the full path of an .exe. */
	launchApp(app) {
		return this.#turn(async () => {
			if (!app) throw new Error("app is required.");
			if (!this.#mayUse(app)) throw new Error("That app is not on the allowed list (CUA_APPS).");
			await this.#engine.call("launch_app", { app });
		});
	}

	/** { window, text, focused, selected, documentText, screenshots: [{ id, width, height, mimeType, data }] } */
	capture(window, { screenshot = true, text = true } = {}) {
		return this.#turn(async () => {
			if (!screenshot && !text) throw new Error("Ask for the screenshot, the text, or both.");
			const target = await this.#find(window);
			const state = await this.#engine.call("get_window_state", { window: target, include_screenshot: screenshot, include_text: text });
			const screenshots = (state.screenshots || []).map(({ url, ...shot }) => {
				const [, mimeType, data] = /^data:([^;]+);base64,(.*)$/s.exec(url) || [];
				return { ...shot, mimeType, data };
			});
			if (screenshots.length) this.#screens.set(target.id, screenshots[0].id);
			const seen = state.accessibility || {};
			return {
				window: { ...target, ...state.window },
				text: seen.tree || "",
				focused: seen.focused_element,
				selected: seen.selected_text,
				documentText: seen.document_text,
				screenshots,
			};
		});
	}

	/** Clicks { element } from the latest capture, or { x, y } in its screenshot. */
	click(window, { element, x, y, button = "left", count = 1, screenshotId } = {}) {
		const how = { mouse_button: button, click_count: count };
		if (element !== undefined) return this.#act(window, "click_element", { element_index: element, ...how });
		if (x === undefined || y === undefined) return Promise.reject(new Error("Pass an element (element_index), or both x and y."));
		return this.#actAt(window, "click", { x, y }, how, screenshotId);
	}

	typeText(window, text) {
		return this.#act(window, "type_text", { text });
	}

	/** "Return", "Tab", "Ctrl+s", "Ctrl+Shift+Left" */
	pressKey(window, key) {
		return this.#act(window, "press_key", { key });
	}

	setValue(window, element, value) {
		return this.#act(window, "set_value", { element_index: element, value });
	}

	/** Positive right scrolls right, positive down scrolls down. */
	scroll(window, { x, y, right = 0, down = 0, screenshotId }) {
		return this.#actAt(window, "scroll", { x, y, scrollX: right, scrollY: down }, {}, screenshotId);
	}

	/** Drags from one [x, y] to another. */
	drag(window, { from, to, screenshotId }) {
		return this.#actAt(window, "drag", { from_x: from?.[0], from_y: from?.[1], to_x: to?.[0], to_y: to?.[1] }, {}, screenshotId);
	}

	/** Runs an extra action the capture lists for an element, such as "Expand". */
	elementAction(window, element, action) {
		return this.#act(window, "perform_secondary_action", { element_index: element, action });
	}

	activateWindow(window) {
		return this.#act(window, "activate_window", {});
	}

	/** Records what the PC is playing and gives back WAV bytes. */
	recordAudio(seconds = 5) {
		return this.#turn(async () => {
			if (!(seconds > 0 && seconds <= 60)) throw new Error("seconds must be from 1 to 60.");
			if (!this.#mayUse(AUDIO)) throw new Error(`Sound is not on the allowed list. Add ${AUDIO} to CUA_APPS.`);
			await this.#engine.call("start_audio_recording", { max_duration_ms: Math.round(seconds * 1000) + 5000 });
			await sleep(seconds * 1000);
			const { filepath } = await this.#engine.call("stop_audio_recording");
			const wav = await readFile(filepath);
			await rm(filepath, { force: true });
			return wav;
		});
	}

	// ---- below: shared by the methods above

	// Calls take turns, so two never fight over the mouse.
	#turn(work) {
		const result = this.#queue.then(work);
		this.#queue = result.catch(() => {});
		return result;
	}

	#mayUse(app) {
		return !this.#allowed.length || this.#allowed.some((name) => String(app).toLowerCase().includes(name));
	}

	async #windows() {
		return (await this.#engine.call("list_windows")).filter((window) => this.#mayUse(window.app));
	}

	// A window can be its id, a window object, or part of its title or app name.
	async #find(wanted) {
		const windows = await this.#windows();
		const id = typeof wanted === "object" ? wanted?.id : wanted;
		const name = typeof id === "string" ? id.toLowerCase() : "";
		const window =
			typeof id === "number"
				? windows.find((item) => Number(item.id) === id)
				: name && (windows.find((item) => item.title?.toLowerCase().includes(name)) || windows.find((item) => item.app.toLowerCase().includes(name)));
		if (!window) throw new Error("No open window matches. Use list_windows to see them, then pass an id.");
		return { id: window.id, app: window.app, title: window.title };
	}

	#act(window, method, params) {
		return this.#turn(async () => {
			await this.#engine.call(method, { window: await this.#find(window), ...params });
		});
	}

	#actAt(window, method, points, params, screenshotId) {
		return this.#turn(async () => {
			const at = Object.fromEntries(Object.entries(points).map(([name, value]) => [name, round(value, name)]));
			const target = await this.#find(window);
			const screenshot = screenshotId || this.#screens.get(target.id);
			await this.#engine.call(method, { window: target, ...(screenshot ? { screenshotId: screenshot } : {}), ...at, ...params });
		});
	}
}
