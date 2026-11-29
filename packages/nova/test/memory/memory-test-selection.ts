export function selectMatchingTestMemories(userPrompt: string): string {
	const { request, candidates } = JSON.parse(userPrompt) as {
		request: string;
		candidates: Array<{ id: string; text: string }>;
	};
	return JSON.stringify({
		ids: candidates.filter(({ text }) => text.toLowerCase().includes(request.toLowerCase())).map(({ id }) => id),
	});
}
