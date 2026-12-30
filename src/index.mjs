#!/usr/bin/env node
// MCP server over stdio: one JSON-RPC message per line. No packages to install.

import { createInterface } from "node:readline";
import { installEngine } from "./engine.mjs";
import { ComputerUse } from "./sdk.mjs";
import { INSTRUCTIONS, TOOLS, runTool } from "./tools.mjs";

const NAME = "chatgpt-computer-use-mcp";
const VERSION = "1.0.0";
const PROTOCOLS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];

const log = (message) => process.stderr.write(`[${NAME}] ${message}\n`);
const pc = new ComputerUse({ log });

if (process.argv.includes("--check")) await check();
else serve();

/** Proves the setup works: gets the engine, lists windows, captures one. Clicks nothing. */
async function check() {
	try {
		console.log(`engine   ${await installEngine(console.log, { force: true })}`);
		const windows = await pc.listWindows();
		console.log(`windows  ${windows.length} open`);
		for (const window of windows) {
			const view = await pc.capture(window).catch(() => null);
			const picture = view?.screenshots[0];
			if (!picture?.data) continue;
			console.log(`capture  ${picture.width}x${picture.height} picture`);
			console.log("Ready. Add it to your agent.");
			return;
		}
		if (windows.length) throw new Error("none of the open windows could be captured. Open Notepad and try again.");
		console.log("Ready, but no window is open to try it on. Open one and run this again.");
	} catch (error) {
		console.error(`Not working: ${error.message}`);
		process.exitCode = 1;
	} finally {
		pc.close();
	}
}

function serve() {
	const send = (message) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);

	async function answer({ method, params }) {
		if (method === "initialize") {
			const asked = params?.protocolVersion;
			return {
				protocolVersion: PROTOCOLS.includes(asked) ? asked : PROTOCOLS[0],
				capabilities: { tools: {} },
				serverInfo: { name: NAME, version: VERSION },
				instructions: INSTRUCTIONS,
			};
		}
		if (method === "ping") return {};
		if (method === "tools/list") return { tools: TOOLS };
		if (method === "tools/call") {
			try {
				return { content: await runTool(pc, params?.name, params?.arguments) };
			} catch (error) {
				// A tool error goes to the model, so it can correct itself.
				return { content: [{ type: "text", text: `Error: ${error.message}` }], isError: true };
			}
		}
		return null;
	}

	const lines = createInterface({ input: process.stdin });
	lines.on("line", async (row) => {
		let message;
		try {
			message = JSON.parse(row);
		} catch {
			return;
		}
		if (message?.id === undefined) return; // a notification
		const result = await answer(message);
		send(result ? { id: message.id, result } : { id: message.id, error: { code: -32601, message: `method not found: ${message.method}` } });
	});
	lines.on("close", () => {
		pc.close();
		process.exit(0);
	});
	installEngine(log).catch((error) => log(error.message)); // so the first call is quick
}
