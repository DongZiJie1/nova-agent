import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export interface ExperimentRun {
	id: string;
	name: string;
	model: string;
	params: string;
	metrics: string;
	notes: string;
	config?: { type: "LoRA"; values: Record<string, string> };
	results?: unknown;
}

export interface ExperimentVersion {
	id: string;
	name: string;
	background?: string;
	conclusion?: string;
	train: string | string[];
	validation: string | string[];
	runs: ExperimentRun[];
}

export interface ExperimentProject {
	id: string;
	name: string;
	versions: ExperimentVersion[];
}

function isNamed(value: unknown): value is { id: string; name: string } {
	return (
		!!value &&
		typeof value === "object" &&
		"id" in value &&
		typeof value.id === "string" &&
		"name" in value &&
		typeof value.name === "string"
	);
}

export function readExperiments(agentDir: string): ExperimentProject[] {
	let raw: string;
	try {
		raw = readFileSync(join(agentDir, "experiments.json"), "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
		throw error;
	}
	const projects: ExperimentProject[] = JSON.parse(raw);
	if (
		!Array.isArray(projects) ||
		!projects.every(
			(project) =>
				isNamed(project) &&
				Array.isArray(project.versions) &&
				project.versions.every(
					(version) => isNamed(version) && Array.isArray(version.runs) && version.runs.every(isNamed),
				),
		)
	) {
		throw new Error("Invalid experiment catalog");
	}
	return projects;
}

export function experimentNames(projects: ExperimentProject[]) {
	return projects.map((project) => ({
		name: project.name,
		versions: project.versions.map((version) => version.name),
	}));
}

export function experimentPrompt(agentDir: string): string | undefined {
	try {
		const names = experimentNames(readExperiments(agentDir));
		return names.length
			? `<user_experiments>\n${JSON.stringify(names).replaceAll("<", "\\u003c")}\n</user_experiments>`
			: undefined;
	} catch {
		// The experiment tool reports storage errors when the user asks about the catalog.
		return undefined;
	}
}

/** Studio uses the same lock directory and atomic replacement protocol. */
export function updateExperiments<T>(agentDir: string, update: (projects: ExperimentProject[]) => T): T {
	mkdirSync(agentDir, { recursive: true });
	const lock = join(agentDir, "experiments.lock");
	mkdirSync(lock);
	const temp = join(agentDir, `.experiments-${randomUUID()}.tmp`);
	try {
		const projects = readExperiments(agentDir);
		const result = update(projects);
		writeFileSync(temp, JSON.stringify(projects), { flag: "wx", mode: 0o600 });
		renameSync(temp, join(agentDir, "experiments.json"));
		return result;
	} finally {
		try {
			rmSync(temp, { force: true });
		} finally {
			rmdirSync(lock);
		}
	}
}
