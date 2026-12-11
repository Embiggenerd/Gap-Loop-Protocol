// GLP Slack Hub (Socket Mode) — connects any GLP v0.2 app to #agent-room (Level 0)
// and #approvals (Level 2 + threaded Level 1 + dynamic Edit Modal).

import bolt from '@slack/bolt';
import { pathToFileURL } from 'node:url';
import { getKit, getManifest, listGaps, runAction } from './glp-client.js';
import { createAnthropicCompleter, createClaudeSdkCompleter, createOpenAICompleter, runAgentRoom } from './agent-room.js';
import { buildApprovalBlocks, buildEditModal, validateAndParseModalValues } from './slack-blocks.js';

const { App } = bolt;

/**
 * Parses connected GLP apps from plain env vars:
 *   - Multi-app: GLP_APPS=envelopment,archura + GLP_<ID>_URL + GLP_<ID>_SECRET
 *   - Single-app: GLP_APP_URL + GLP_APP_SECRET (+ optional GLP_APP_ID)
 *   - Fallback: GLP_APPS_JSON
 * @param {Record<string, string | undefined>} env
 * @returns {import('./glp-client.js').AppTarget[]}
 */
export function parseGlpApps(env) {
	if (env.GLP_APPS?.trim()) {
		return env.GLP_APPS.split(',')
			.map((id) => id.trim())
			.filter(Boolean)
			.map((id) => {
				const prefix = `GLP_${id.toUpperCase().replace(/[^A-Z0-9]+/g, '_')}`;
				const url = env[`${prefix}_URL`]?.trim() || '';
				const secret = env[`${prefix}_SECRET`]?.trim() || '';
				if (!url || !secret) throw new Error(`Set ${prefix}_URL and ${prefix}_SECRET for GLP app "${id}"`);
				return { id, url, secret };
			});
	}
	if (env.GLP_APP_URL?.trim()) {
		const secret = env.GLP_APP_SECRET?.trim() || '';
		if (!secret) throw new Error('Set GLP_APP_SECRET alongside GLP_APP_URL');
		return [{ id: env.GLP_APP_ID?.trim() || 'default', url: env.GLP_APP_URL.trim(), secret }];
	}
	if (env.GLP_APPS_JSON?.trim()) {
		return JSON.parse(env.GLP_APPS_JSON);
	}
	return [];
}

/**
 * Loads hub config from environment variables.
 * @param {Record<string, string | undefined>} env
 */
export function loadHubConfig(env = process.env) {
	const apps = parseGlpApps(env);
	return {
		slackBotToken: env.SLACK_BOT_TOKEN || '',
		slackAppToken: env.SLACK_APP_TOKEN || '',
		agentRoomChannel: env.SLACK_AGENT_ROOM_CHANNEL || '',
		approvalsChannel: env.SLACK_APPROVALS_CHANNEL || '',
		apps,
		llmProvider: (env.LLM_PROVIDER || '').trim().toLowerCase(),
		claudeSdkModel: env.CLAUDE_SDK_MODEL || 'claude-opus-5-5',
		claudeSdkEffort: env.CLAUDE_SDK_EFFORT || 'medium',
		llmBaseUrl: env.LLM_BASE_URL || 'https://openrouter.ai/api/v1',
		llmApiKey: env.LLM_API_KEY || env.OPENROUTER_API_KEY || '',
		llmModel: env.LLM_MODEL || 'deepseek/deepseek-v4.1-flash-1017',
		anthropicApiKey: env.ANTHROPIC_API_KEY || '',
		anthropicModel: env.ANTHROPIC_MODEL || 'claude-haiku-5-5',
		pollIntervalSeconds: Number(env.POLL_INTERVAL_SECONDS || 30),
		minDemandToRun: Number(env.MIN_DEMAND_TO_RUN || 1)
	};
}

/**
 * Core Hub controller (transport-testable without a live Slack connection).
 * @param {{
 *   apps: import('./glp-client.js').AppTarget[],
 *   agentRoomChannel: string,
 *   approvalsChannel: string,
 *   minDemandToRun: number,
 *   slack: {
 *     postMessage: (args: any) => Promise<{ ts: string }>,
 *     updateMessage: (args: any) => Promise<any>,
 *     openModal: (args: any) => Promise<any>
 *   },
 *   complete: (args: { system: string, user: string }) => Promise<string>,
 *   fetchImpl?: typeof fetch
 * }} deps
 */
export function createHubController(deps) {
	/** @type {Map<string, any>} */
	const runs = new Map();
	/** @type {Map<string, string>} approvalTs -> runId (for threaded redirects) */
	const byApprovalTs = new Map();
	/** @type {Set<string>} `${appId}:${gapId}` already posted */
	const seen = new Set();
	/** @type {Set<string>} `${appId}:${gapId}` currently running */
	const inFlight = new Set();

	/**
	 * Runs the agent room for a single gap and posts Level 0 (#agent-room) + Level 2 (#approvals).
	 * @param {import('./glp-client.js').AppTarget} appTarget
	 * @param {any} manifest
	 * @param {any} gap
	 * @param {string} [humanRedirect]
	 */
	async function processGap(appTarget, manifest, gap, humanRedirect) {
		const kit = await getKit(appTarget, gap.id, deps.fetchImpl);
		const result = await runAgentRoom({ manifest, gap, kit, humanRedirect, complete: deps.complete });

		// Level 0: post full agent debate in #agent-room under one thread
		const roomRoot = await deps.slack.postMessage({
			channel: deps.agentRoomChannel,
			text: `[${manifest.app.name}] Agent room for \`${gap.id}\`: ${gap.title} (demand: ${gap.demandCount})`
		});
		for (const msg of result.level0Messages) {
			await deps.slack.postMessage({
				channel: deps.agentRoomChannel,
				thread_ts: roomRoot.ts,
				username: msg.role,
				icon_emoji: msg.emoji,
				text: msg.text.slice(0, 3500)
			});
		}

		// Level 2: post compressed approval card in #approvals
		const runId = `${appTarget.id}:${gap.id}:${Date.now()}`;
		const blocks = buildApprovalBlocks({ runId, appName: manifest.app.name, gap, result });
		const approval = await deps.slack.postMessage({
			channel: deps.approvalsChannel,
			text: `${manifest.app.name}: ${gap.title} — ${result.level2Brief}`,
			blocks
		});

		const run = {
			runId,
			appTarget,
			manifest,
			gap,
			result,
			roomThreadTs: roomRoot.ts,
			approvalTs: approval.ts
		};
		runs.set(runId, run);
		byApprovalTs.set(approval.ts, runId);
		return run;
	}

	/** Scans all registered GLP apps for unseen open gaps meeting minDemandToRun. */
	async function scanAll() {
		const created = [];
		for (const appTarget of deps.apps) {
			const manifest = await getManifest(appTarget, deps.fetchImpl);
			const { gaps } = await listGaps(appTarget, { status: 'open', sort: 'demand', limit: 20 }, deps.fetchImpl);
			for (const gap of gaps) {
				const key = `${appTarget.id}:${gap.id}`;
				if (seen.has(key) || inFlight.has(key) || gap.demandCount < deps.minDemandToRun) continue;
				inFlight.add(key);
				try {
					created.push(await processGap(appTarget, manifest, gap));
					seen.add(key);
				} finally {
					inFlight.delete(key);
				}
			}
		}
		return created;
	}

	/** @param {string} runId @param {Record<string, any>} [overrideInput] */
	async function approve(runId, overrideInput) {
		const run = runs.get(runId);
		if (!run) throw new Error(`Unknown run ${runId}`);
		const input = overrideInput || run.result.input;
		const applied = await runAction(
			run.appTarget,
			run.result.action,
			{ gapIds: [run.gap.id], input },
			deps.fetchImpl
		);
		const blocks = buildApprovalBlocks({
			runId,
			appName: run.manifest.app.name,
			gap: run.gap,
			result: { ...run.result, input },
			statusLine: `:white_check_mark: *Approved & applied* via \`${run.result.action}\` (ref: \`${applied.ref}\`)`
		});
		await deps.slack.updateMessage({
			channel: deps.approvalsChannel,
			ts: run.approvalTs,
			text: `Approved ${run.gap.id}`,
			blocks
		});
		return applied;
	}

	/** @param {string} runId */
	async function showTechnicalBrief(runId) {
		const run = runs.get(runId);
		if (!run) return;
		await deps.slack.postMessage({
			channel: deps.approvalsChannel,
			thread_ts: run.approvalTs,
			text:
				`*Level 1 Technical Brief (\`${run.gap.id}\`):*\n${run.result.level1Technical}\n\n` +
				`_Full Level 0 debate logged in <#${deps.agentRoomChannel}> (thread \`${run.roomThreadTs}\`). Reply in this thread to redirect the agents._`
		});
	}

	/** @param {string} runId @param {string} triggerId */
	async function openEditModal(runId, triggerId) {
		const run = runs.get(runId);
		if (!run) return;
		const actionDef = run.manifest.actions.find((/** @type {any} */ a) => a.name === run.result.action);
		const view = buildEditModal({ runId, actionDef, proposedInput: run.result.input });
		await deps.slack.openModal({ trigger_id: triggerId, view });
	}

	/**
	 * Validates Edit Modal values against the run's manifest action schema (no side effects).
	 * @param {string} runId @param {Record<string, any>} stateValues
	 * @returns {{ ok: boolean, input?: Record<string, any>, errors?: Record<string, string> }}
	 */
	function validateEditModal(runId, stateValues) {
		const run = runs.get(runId);
		if (!run) return { ok: false };
		const actionDef = run.manifest.actions.find((/** @type {any} */ a) => a.name === run.result.action);
		const { input, errors } = validateAndParseModalValues(actionDef, stateValues);
		if (Object.keys(errors).length > 0) return { ok: false, errors };
		return { ok: true, input };
	}

	/**
	 * Validates then applies Edit Modal values; never applies when any field is invalid.
	 * @param {string} runId @param {Record<string, any>} stateValues
	 * @returns {Promise<{ ok: boolean, errors?: Record<string, string>, applied?: any }>}
	 */
	async function submitEditModal(runId, stateValues) {
		const v = validateEditModal(runId, stateValues);
		if (!v.ok) return { ok: false, ...(v.errors ? { errors: v.errors } : {}) };
		return { ok: true, applied: await approve(runId, v.input) };
	}

	/** @param {string} runId */
	async function dismiss(runId) {
		const run = runs.get(runId);
		if (!run) return;
		await runAction(
			run.appTarget,
			'claim',
			{ gapIds: [run.gap.id], input: { status: 'dismissed', reason: 'Dismissed in Slack Hub' } },
			deps.fetchImpl
		);
		const blocks = buildApprovalBlocks({
			runId,
			appName: run.manifest.app.name,
			gap: run.gap,
			result: run.result,
			statusLine: ':no_entry_sign: *Dismissed*'
		});
		await deps.slack.updateMessage({
			channel: deps.approvalsChannel,
			ts: run.approvalTs,
			text: `Dismissed ${run.gap.id}`,
			blocks
		});
	}

	/** @param {string} threadTs @param {string} redirectText */
	async function handleThreadRedirect(threadTs, redirectText) {
		const runId = byApprovalTs.get(threadTs);
		if (!runId) return null;
		const prev = runs.get(runId);
		return processGap(prev.appTarget, prev.manifest, prev.gap, redirectText);
	}

	return {
		runs,
		scanAll,
		processGap,
		approve,
		showTechnicalBrief,
		openEditModal,
		validateEditModal,
		submitEditModal,
		dismiss,
		handleThreadRedirect
	};
}

async function main() {
	const cfg = loadHubConfig();
	if (!cfg.slackBotToken || !cfg.slackAppToken) {
		throw new Error('Set SLACK_BOT_TOKEN and SLACK_APP_TOKEN in .env');
	}
	const slackApp = new App({
		token: cfg.slackBotToken,
		appToken: cfg.slackAppToken,
		socketMode: true
	});

	const complete =
		cfg.llmProvider === 'claude-sdk' || (!cfg.llmApiKey && !cfg.anthropicApiKey)
			? createClaudeSdkCompleter({ model: cfg.claudeSdkModel, effort: cfg.claudeSdkEffort })
			: cfg.llmApiKey
				? createOpenAICompleter({ baseUrl: cfg.llmBaseUrl, apiKey: cfg.llmApiKey, model: cfg.llmModel })
				: createAnthropicCompleter({ apiKey: cfg.anthropicApiKey, model: cfg.anthropicModel });

	const controller = createHubController({
		apps: cfg.apps,
		agentRoomChannel: cfg.agentRoomChannel,
		approvalsChannel: cfg.approvalsChannel,
		minDemandToRun: cfg.minDemandToRun,
		complete,
		slack: {
			postMessage: (args) => /** @type {any} */ (slackApp.client.chat.postMessage(args)),
			updateMessage: (args) => slackApp.client.chat.update(args),
			openModal: (args) => slackApp.client.views.open(args)
		}
	});

	slackApp.action('glp_approve', async ({ ack, body }) => {
		await ack();
		const runId = /** @type {any} */ (body).actions?.[0]?.value;
		await controller.approve(runId);
	});

	slackApp.action('glp_brief', async ({ ack, body }) => {
		await ack();
		const runId = /** @type {any} */ (body).actions?.[0]?.value;
		await controller.showTechnicalBrief(runId);
	});

	slackApp.action('glp_edit', async ({ ack, body }) => {
		await ack();
		const runId = /** @type {any} */ (body).actions?.[0]?.value;
		await controller.openEditModal(runId, /** @type {any} */ (body).trigger_id);
	});

	slackApp.action('glp_dismiss', async ({ ack, body }) => {
		await ack();
		const runId = /** @type {any} */ (body).actions?.[0]?.value;
		await controller.dismiss(runId);
	});

	slackApp.view('glp_edit_submit', async ({ ack, view }) => {
		// Validate BEFORE ack so Slack can highlight the offending field inside the modal.
		const v = controller.validateEditModal(view.private_metadata, view.state.values);
		if (v.errors) {
			await ack({ response_action: 'errors', errors: v.errors });
			return;
		}
		await ack();
		if (v.ok) await controller.approve(view.private_metadata, v.input);
	});

	slackApp.command('/glp', async ({ ack, respond }) => {
		await ack();
		const runs = await controller.scanAll();
		await respond(`Scanned ${cfg.apps.length} app(s); opened ${runs.length} new approval card(s).`);
	});

	slackApp.message(async ({ message }) => {
		const m = /** @type {any} */ (message);
		if (m.bot_id || !m.thread_ts || m.channel !== cfg.approvalsChannel || !m.text) return;
		await controller.handleThreadRedirect(m.thread_ts, m.text);
	});

	await slackApp.start();
	console.log(`GLP Slack Hub running in Socket Mode (${cfg.apps.length} app(s) configured)`);
	const runScan = () => {
		controller
			.scanAll()
			.then((runs) => {
				if (runs.length > 0) console.log(`Posted ${runs.length} gap approval card(s) to Slack.`);
			})
			.catch((err) => console.error('poll error:', err?.stack || err?.message || err));
	};
	if (cfg.pollIntervalSeconds > 0) {
		runScan();
		setInterval(runScan, cfg.pollIntervalSeconds * 1000);
	}
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
	await main();
}
