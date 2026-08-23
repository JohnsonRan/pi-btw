import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { type Message, uuidv7 } from "@earendil-works/pi-ai";
import {
	BorderedLoader,
	convertToLlm,
	getMarkdownTheme,
	serializeConversation,
	type ExtensionAPI,
	type ExtensionCommandContext,
	type SessionEntry,
	type Theme,
} from "@earendil-works/pi-coding-agent";
import {
	Markdown,
	matchesKey,
	truncateToWidth,
	type Focusable,
	type TUI,
	visibleWidth,
	wrapTextWithAnsi,
} from "@earendil-works/pi-tui";

const SYSTEM_PROMPT = `You answer one quick side question about an ongoing coding session.

Use only the supplied conversation snapshot. You have no tools and must not claim to inspect files, run commands, or change anything. Answer the side question directly and concisely, in the user's language. Do not continue the main task. If the answer is not available from the snapshot, say so.`;
const MAX_HISTORY = 20;
const MAX_VISIBLE_LINES = 18;

interface BtwAnswer {
	question: string;
	answer: string;
	model: string;
	timestamp: number;
	promoted?: boolean;
}

interface BtwOverlayAction {
	type: "promote";
	answer: BtwAnswer;
}

interface CompletionResult {
	answer?: string;
	error?: string;
	aborted?: boolean;
}

function entryToMessages(entry: SessionEntry): AgentMessage[] {
	if (entry.type === "message") {
		return [entry.message];
	}
	if (entry.type === "custom_message") {
		return [
			{
				role: "custom",
				customType: entry.customType,
				content: entry.content,
				display: entry.display,
				details: entry.details,
				timestamp: new Date(entry.timestamp).getTime(),
			},
		];
	}
	if (entry.type === "compaction") {
		return [
			{
				role: "compactionSummary",
				summary: entry.summary,
				tokensBefore: entry.tokensBefore,
				timestamp: new Date(entry.timestamp).getTime(),
			},
		];
	}
	if (entry.type === "branch_summary") {
		return [
			{
				role: "branchSummary",
				summary: entry.summary,
				fromId: entry.fromId,
				timestamp: new Date(entry.timestamp).getTime(),
			},
		];
	}
	return [];
}

function buildConversationSnapshot(entries: SessionEntry[]): string {
	const messages = entries.flatMap(entryToMessages);
	return serializeConversation(convertToLlm(messages));
}

function extractText(response: { content: Array<{ type: string; text?: string }> }): string {
	return response.content
		.filter((part): part is { type: "text"; text: string } => part.type === "text" && typeof part.text === "string")
		.map((part) => part.text)
		.join("\n")
		.trim();
}

function formatPromotedAnswer(answer: BtwAnswer): string {
	return `The user promoted this BTW side discussion as relevant context. The side answer was generated without tools and may be unverified.\n\nQuestion:\n${answer.question}\n\nSide answer:\n${answer.answer}`;
}

class BtwAnswerOverlay implements Focusable {
	readonly width = 88;
	focused = false;

	private index: number;
	private scrollOffset = 0;
	private maxScroll = 0;

	constructor(
		private readonly tui: TUI,
		private readonly theme: Theme,
		private readonly history: BtwAnswer[],
		private readonly done: (action?: BtwOverlayAction) => void,
	) {
		this.index = history.length - 1;
	}

	invalidate(): void {
		// Rendering is derived from immutable answer history and local cursor state.
	}

	handleInput(data: string): void {
		if (
			matchesKey(data, "escape") ||
			matchesKey(data, "enter") ||
			matchesKey(data, "return") ||
			matchesKey(data, "space")
		) {
			this.done();
			return;
		}

		if (data === "p" || data === "P" || matchesKey(data, "p")) {
			this.done({ type: "promote", answer: this.history[this.index] });
			return;
		}

		if (matchesKey(data, "left") && this.index > 0) {
			this.index--;
			this.scrollOffset = 0;
			this.tui.requestRender();
		} else if (matchesKey(data, "right") && this.index < this.history.length - 1) {
			this.index++;
			this.scrollOffset = 0;
			this.tui.requestRender();
		} else if (matchesKey(data, "up")) {
			this.scrollOffset = Math.max(0, this.scrollOffset - 1);
			this.tui.requestRender();
		} else if (matchesKey(data, "down")) {
			this.scrollOffset = Math.min(this.maxScroll, this.scrollOffset + 1);
			this.tui.requestRender();
		}
	}

	render(width: number): string[] {
		const answer = this.history[this.index];
		const innerWidth = Math.max(20, width - 2);
		const markdown = new Markdown(answer.answer, 0, 0, getMarkdownTheme());
		const questionLines = wrapTextWithAnsi(`${this.theme.fg("accent", "Q:")} ${answer.question}`, innerWidth - 2);
		const answerLines = markdown.render(innerWidth - 2);
		const content = [
			...questionLines,
			"",
			...answerLines,
			"",
			this.theme.fg("dim", `${answer.model} | ${new Date(answer.timestamp).toLocaleTimeString()}`),
		];

		this.maxScroll = Math.max(0, content.length - MAX_VISIBLE_LINES);
		this.scrollOffset = Math.min(this.scrollOffset, this.maxScroll);
		const visible = content.slice(this.scrollOffset, this.scrollOffset + MAX_VISIBLE_LINES);

		const row = (text: string) =>
			this.theme.fg("border", "|") +
			truncateToWidth(` ${text}`, innerWidth, "", true) +
			this.theme.fg("border", "|");
		const position = `${this.index + 1}/${this.history.length}`;
		const title = ` BTW ${position} `;
		const titlePadding = Math.max(0, innerWidth - visibleWidth(title));
		const lines = [
			this.theme.fg("border", "+") +
			this.theme.fg("accent", title) +
			this.theme.fg("border", `${"-".repeat(titlePadding)}+`),
		];

		for (const line of visible) {
			lines.push(row(line));
		}
		for (let i = visible.length; i < MAX_VISIBLE_LINES; i++) {
			lines.push(row(""));
		}

		const scroll = this.maxScroll > 0 ? ` | line ${this.scrollOffset + 1}/${this.maxScroll + 1}` : "";
		const promote = answer.promoted ? "P promoted" : "P promote to main context";
		lines.push(
			row(this.theme.fg("dim", `${promote} | Enter/Esc/Space close | Up/Down scroll | Left/Right history${scroll}`)),
		);
		lines.push(this.theme.fg("border", `+${"-".repeat(innerWidth)}+`));
		return lines;
	}
}

export default function (pi: ExtensionAPI) {
	const history: BtwAnswer[] = [];

	const promoteAnswer = (answer: BtwAnswer, ctx: ExtensionCommandContext) => {
		if (answer.promoted) {
			ctx.ui.notify("This BTW answer is already in the main context", "info");
			return;
		}

		pi.sendMessage(
			{
				customType: "btw-promoted",
				content: formatPromotedAnswer(answer),
				display: true,
				details: {
					question: answer.question,
					answer: answer.answer,
					model: answer.model,
					timestamp: answer.timestamp,
				},
			},
			{ triggerTurn: false, deliverAs: "nextTurn" },
		);
		answer.promoted = true;
		ctx.ui.notify("BTW discussion added to the main context", "info");
	};

	const showAnswer = async (ctx: ExtensionCommandContext) => {
		const action = await ctx.ui.custom<BtwOverlayAction | undefined>(
			(tui, theme, _keybindings, done) => new BtwAnswerOverlay(tui, theme, history, done),
			{ overlay: true },
		);
		if (action?.type === "promote") {
			promoteAnswer(action.answer, ctx);
		}
	};

	pi.registerCommand("btw", {
		description: "Ask a side question without interrupting the current task",
		handler: async (args, ctx) => {
			if (ctx.mode !== "tui") {
				ctx.ui.notify("btw requires interactive mode", "error");
				return;
			}

			const question = args.trim();
			if (!question) {
				if (history.length === 0) {
					ctx.ui.notify("Usage: /btw <question>", "info");
					return;
				}
				await showAnswer(ctx);
				return;
			}

			if (!ctx.model) {
				ctx.ui.notify("No model selected", "error");
				return;
			}
			if (!ctx.modelRegistry.hasConfiguredAuth(ctx.model)) {
				ctx.ui.notify(`No authentication configured for ${ctx.model.provider}/${ctx.model.id}`, "error");
				return;
			}

			const model = ctx.model;
			const conversation = buildConversationSnapshot(ctx.sessionManager.buildContextEntries());
			const prompt: Message = {
				role: "user",
				content: [
					{
						type: "text",
						text: `<conversation-snapshot>\n${conversation}\n</conversation-snapshot>\n\n<side-question>\n${question}\n</side-question>`,
					},
				],
				timestamp: Date.now(),
			};

			let failure: string | undefined;
			const result = await ctx.ui.custom<CompletionResult | null>(
				(tui, theme, _keybindings, done) => {
					const loader = new BorderedLoader(tui, theme, `Answering side question with ${model.id}...`);
					let settled = false;
					const finish = (value: CompletionResult) => {
						if (settled) return;
						settled = true;
						done(value);
					};
					loader.onAbort = () => finish({ aborted: true });

					ctx.modelRegistry
						.complete(
							model,
							{ systemPrompt: SYSTEM_PROMPT, messages: [prompt] },
							{
								maxTokens: 2048,
								reasoningEffort: "low",
								signal: loader.signal,
								cacheRetention: "none",
								sessionId: uuidv7(),
							},
						)
						.then((response) => {
							if (response.stopReason === "aborted") {
								finish({ aborted: true });
								return;
							}
							const answer = extractText(response);
							finish(answer ? { answer } : { error: "The model returned an empty answer" });
						})
						.catch((error) => {
							failure = error instanceof Error ? error.message : String(error);
							finish({ error: failure });
						});

					return loader;
				},
				{ overlay: true },
			);

			if (!result || result.aborted) {
				ctx.ui.notify("Side question cancelled", "info");
				return;
			}
			if (!result.answer) {
				ctx.ui.notify(`Side question failed: ${result.error ?? failure ?? "unknown error"}`, "error");
				return;
			}

			history.push({
				question,
				answer: result.answer,
				model: `${model.provider}/${model.id}`,
				timestamp: Date.now(),
			});
			if (history.length > MAX_HISTORY) {
				history.splice(0, history.length - MAX_HISTORY);
			}

			await showAnswer(ctx);
		},
	});
}
