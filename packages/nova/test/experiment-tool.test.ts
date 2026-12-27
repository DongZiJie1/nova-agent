import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { experimentPrompt } from "../src/core/experiment-store.ts";
import type { ExtensionContext } from "../src/core/extensions/types.ts";
import { createExperimentToolDefinition } from "../src/core/tools/experiment.ts";

let directory: string;
let tool: ReturnType<typeof createExperimentToolDefinition>;

beforeEach(() => {
	directory = mkdtempSync(join(tmpdir(), "nova-experiment-"));
	const train = join(directory, "train");
	mkdirSync(train);
	writeFileSync(join(train, "samples.jsonl"), "training sample");
	writeFileSync(join(directory, "validation.jsonl"), "validation sample");
	writeFileSync(
		join(directory, "experiments.json"),
		JSON.stringify([
			{
				id: "p1",
				name: "LoRA",
				versions: [
					{
						id: "v1",
						name: "Baseline",
						background: "Background text",
						train: [train],
						validation: join(directory, "validation.jsonl"),
						runs: [{ id: "r1", name: "Run 1", metrics: "0.8", created: 0 }],
					},
				],
			},
			{ id: "p2", name: "Empty", versions: [] },
		]),
	);
	tool = createExperimentToolDefinition(directory);
});

afterEach(() => rmSync(directory, { recursive: true, force: true }));

async function call(input: Parameters<typeof tool.execute>[1]) {
	const result = await tool.execute("experiment-test", input, undefined, undefined, {} as ExtensionContext);
	const content = result.content[0];
	if (content?.type !== "text") throw new Error("Expected text tool output");
	return JSON.parse(content.text);
}

describe("experiment catalog", () => {
	it("creates projects and versions in the shared catalog for Studio and future prompts", async () => {
		rmSync(join(directory, "experiments.json"));
		const project = await call({ action: "create_project", changes: { name: " New project " } });
		expect(project).toMatchObject({ name: "New project", created: true });
		await expect(call({ action: "create_project", changes: { name: "New project" } })).rejects.toThrow("unique");

		const changes = {
			name: "v1",
			background: "Compare LoRA against the baseline",
			train: [join(directory, "train")],
			validation: [join(directory, "validation.jsonl")],
		};
		const create = { action: "create_version", project: project.id } as const;
		await expect(call({ ...create, changes: { ...changes, background: " " } })).rejects.toThrow("background");
		await expect(call({ ...create, changes: { ...changes, validation: ["relative.jsonl"] } })).rejects.toThrow(
			"absolute validation",
		);
		const version = await call({ ...create, changes });
		expect(version).toMatchObject({ name: "v1", project: "New project", created: true });
		await expect(call({ ...create, changes })).rejects.toThrow("unique");
		expect(await call({ action: "get", project: project.id, version: version.id })).toEqual({
			id: version.id,
			name: "v1",
			background: changes.background,
			runs: [],
		});
		expect(
			await call({
				action: "open_dataset",
				project: project.id,
				version: version.id,
				dataset: "validation",
				index: 1,
			}),
		).toMatchObject({ text: "validation sample" });
		expect(experimentPrompt(directory)).toBe(
			'<user_experiments>\n[{"name":"New project","versions":["v1"]}]\n</user_experiments>',
		);
	});

	it("puts only names in the prompt and opens dataset contents on demand", async () => {
		const names = [
			{ name: "LoRA", versions: ["Baseline"] },
			{ name: "Empty", versions: [] },
		];
		expect(experimentPrompt(directory)).toBe(`<user_experiments>\n${JSON.stringify(names)}\n</user_experiments>`);
		const version = await call({ action: "get", project: "LoRA", version: "Baseline" });
		expect(version.background).toBe("Background text");
		expect(version).not.toHaveProperty("train");
		expect(version).not.toHaveProperty("validation");
		const target = { action: "open_dataset", project: "p1", version: "v1", index: 1 } as const;
		expect(await call({ ...target, dataset: "train" })).toEqual({
			entries: [{ name: "samples.jsonl", directory: false }],
		});
		expect(await call({ ...target, dataset: "train", entry: "samples.jsonl" })).toMatchObject({
			text: "training sample",
		});
		expect(await call({ ...target, dataset: "validation" })).toMatchObject({ text: "validation sample" });
		await expect(call({ ...target, dataset: "train", entry: "../validation.jsonl" })).rejects.toThrow(
			"relative path",
		);
		if (process.platform !== "win32") {
			symlinkSync(join(directory, "validation.jsonl"), join(directory, "train", "outside"));
			await expect(call({ ...target, dataset: "train", entry: "outside" })).rejects.toThrow("outside");
		}
	});

	it("patches fields, preserves Studio data, and refreshes the names snapshot", async () => {
		await call({ action: "update", project: "p1", version: "v1", changes: { name: "v2", conclusion: "Conclusion" } });
		await call({ action: "update", project: "p1", version: "v1", run: "Run 1", changes: { notes: "My notes" } });
		expect(experimentPrompt(directory)).toContain('"versions":["v2"]');
		const [project] = JSON.parse(readFileSync(join(directory, "experiments.json"), "utf8"));
		expect(project.versions[0]).toMatchObject({
			background: "Background text",
			conclusion: "Conclusion",
			runs: [{ name: "Run 1", metrics: "0.8", created: 0, notes: "My notes" }],
		});
		await expect(call({ action: "update", project: "p1", changes: { name: "Empty" } })).rejects.toThrow("unique");
	});
});
