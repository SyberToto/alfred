/**
 * Alfred configuration.
 *
 * Each setting is resolved independently; the first source that defines it wins:
 *   1. CLI flags         --alfred-home, --alfred-memory-dir, --alfred-sessions-dir
 *   2. Environment       ALFRED_HOME, ALFRED_MEMORY_DIR, ALFRED_SESSIONS_DIR,
 *                        ALFRED_DISTILL_MODEL
 *   3. Project config    <cwd>/.pi/alfred.json   (only when the project is trusted)
 *   4. Global config     $XDG_CONFIG_HOME/alfred/config.json  (default ~/.config/alfred/config.json)
 *   5. Defaults          home = $XDG_CONFIG_HOME/alfred (default ~/.config/alfred),
 *                        memoryDir = <home>/memory, sessionsDir = <home>/sessions
 */
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";

export interface AlfredConfig {
	home: string;
	memoryDir: string;
	sessionsDir: string;
	distillModel?: string;
	/** Where each value came from, for /alfred config. */
	sources: Record<string, string>;
}

/**
 * Shape of a config file (global or project) and of the flag/env layers. All fields optional.
 * Example `~/.config/alfred/config.json` (illustrative values):
 *
 * ```json
 * { "memoryDir": "~/Projects/sybertoto/mine/alfred/memory", "sessionsDir": "~/.local/share/alfred/sessions" }
 * ```
 *
 * In config files, "~" expands to $HOME and relative paths resolve from the file's directory.
 */
interface RawConfig {
	/** Storage root; memoryDir/sessionsDir default to subfolders of it. */
	home?: string;
	/** Where note files live. */
	memoryDir?: string;
	/** Where raw session copies go. */
	sessionsDir?: string;
	/** `provider/modelId` for distilling; defaults to the current model. */
	distillModel?: string;
}

export interface ConfigInputs {
	flags: RawConfig;
	globalConfigPath?: string;
	projectConfigPath?: string;
	cwd: string;
}

/** $XDG_CONFIG_HOME, or ~/.config. Per the XDG spec, relative values are ignored. */
export function xdgConfigHome(): string {
	const v = process.env.XDG_CONFIG_HOME;
	return v && isAbsolute(v) ? v : join(homedir(), ".config");
}

export const defaultHome = () => join(xdgConfigHome(), "alfred");
export const globalConfigPath = () => join(defaultHome(), "config.json");

function expand(p: string, base: string): string {
	if (p === "~" || p.startsWith("~/")) p = join(homedir(), p.slice(1));
	return isAbsolute(p) ? p : resolve(base, p);
}

function readConfigFile(path: string | undefined): { raw: RawConfig; base: string } | undefined {
	if (!path || !existsSync(path)) return undefined;
	try {
		return { raw: JSON.parse(readFileSync(path, "utf8")) as RawConfig, base: dirname(path) };
	} catch (err) {
		console.error(`[alfred] ignoring invalid config ${path}: ${(err as Error).message}`);
		return undefined;
	}
}

export function resolveConfig(inputs: ConfigInputs): AlfredConfig {
	const env = process.env;
	const project = readConfigFile(inputs.projectConfigPath);
	const globalPath = inputs.globalConfigPath ?? globalConfigPath();
	const global = readConfigFile(globalPath);

	// Ordered layers: [label, values, base dir for relative paths]
	const layers: Array<[string, RawConfig, string]> = [
		["flag", inputs.flags, inputs.cwd],
		[
			"env",
			{
				home: env.ALFRED_HOME,
				memoryDir: env.ALFRED_MEMORY_DIR,
				sessionsDir: env.ALFRED_SESSIONS_DIR,
				distillModel: env.ALFRED_DISTILL_MODEL,
			},
			inputs.cwd,
		],
	];
	if (project) layers.push([inputs.projectConfigPath!, project.raw, project.base]);
	if (global) layers.push([globalPath, global.raw, global.base]);

	const sources: Record<string, string> = {};
	const pick = <K extends keyof RawConfig>(key: K, isPath: boolean): RawConfig[K] | undefined => {
		for (const [label, values, base] of layers) {
			const v = values[key];
			if (v === undefined || v === null || v === "" || (typeof v === "number" && !Number.isFinite(v))) continue;
			sources[key] = label;
			return (isPath ? expand(String(v), base) : v) as RawConfig[K];
		}
		return undefined;
	};

	const home = pick("home", true) ?? ((sources.home = "default"), defaultHome());
	const memoryDir = pick("memoryDir", true) ?? ((sources.memoryDir = "home"), join(home, "memory"));
	const sessionsDir = pick("sessionsDir", true) ?? ((sources.sessionsDir = "home"), join(home, "sessions"));
	const distillModel = pick("distillModel", false);

	return { home, memoryDir, sessionsDir, distillModel, sources };
}

// Active config, set by the extension on session_start. Defaults until then.
let active: AlfredConfig = resolveConfig({ flags: {}, cwd: process.cwd() });

export const getConfig = () => active;
export const setConfig = (c: AlfredConfig) => {
	active = c;
};
