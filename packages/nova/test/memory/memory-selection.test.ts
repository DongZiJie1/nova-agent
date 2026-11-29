import { describe, expect, it, vi } from "vitest";
import { selectMemoryCandidates } from "../../src/core/memory/memory-selection.ts";

const shown = { id: "fact_shown", text: "Already injected" };
const first = { id: "fact_first", text: "An older convention" };
const second = { id: "fact_second", text: "A recent decision" };
const options = {
	query: "What did we agree to in that discussion?",
	context: "[fact_shown] Already injected",
	candidates: [shown, first, second],
	limit: 2,
	timeoutMs: 50,
};

describe("memory selection", () => {
	it("sends context, request and eligible candidates to the model even for a small store", async () => {
		const complete = vi.fn(async () =>
			JSON.stringify({ ids: [shown.id, "fact_unknown", second.id, second.id, first.id] }),
		);
		expect(await selectMemoryCandidates({ ...options, complete })).toEqual([second, first]);
		expect(complete).toHaveBeenCalledWith(
			expect.objectContaining({
				systemPrompt: expect.stringContaining("relevant to the current request"),
				userPrompt: JSON.stringify({
					conversation: options.context,
					request: options.query,
					candidates: [first, second],
				}),
			}),
		);
	});

	it.each(['{"ids":[]}', "invalid output"])("returns nothing for %s", async (reply) => {
		expect(await selectMemoryCandidates({ ...options, complete: async () => reply })).toEqual([]);
	});

	it("does not call the model if all candidates are already present", async () => {
		const complete = vi.fn(async () => '{"ids":[]}');
		expect(await selectMemoryCandidates({ ...options, candidates: [shown], complete })).toEqual([]);
		expect(complete).not.toHaveBeenCalled();
	});

	it("aborts a timed-out request without selecting any facts", async () => {
		const complete = vi.fn<Parameters<typeof selectMemoryCandidates>[0]["complete"]>(
			() => new Promise<string>(() => {}),
		);
		expect(await selectMemoryCandidates({ ...options, timeoutMs: 5, complete })).toEqual([]);
		expect(complete.mock.calls[0][0].signal?.aborted).toBe(true);
	});
});
