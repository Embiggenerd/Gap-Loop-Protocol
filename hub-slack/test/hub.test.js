import { afterEach, describe, expect, it } from 'vitest';
import { createServer } from 'node:http';
import { createHubController, parseGlpApps } from '../src/index.js';
import { buildEditModal, parseModalValues, validateAndParseModalValues } from '../src/slack-blocks.js';

/** Minimal in-process GLP v0.2 mock app to test the entire Slack Hub end-to-end. */
async function startMockGlpApp() {
	const applied = [];
	const gaps = [
		{
			id: 'gap_01test',
			signature: 'concept:caste-forgiveness',
			title: 'Why does low forgiveness create caste systems?',
			summary: 'Cache miss',
			status: 'open',
			suggestedAction: 'canonical_answer',
			demandCount: 4,
			firstSeenAt: '2026-11-29T10:00:00Z',
			lastSeenAt: '2026-11-29T11:00:00Z',
			tags: ['cache-miss']
		}
	];
	const manifest = {
		protocolVersion: '0.2',
		app: { id: 'envelopment', name: 'Envelopment' },
		actions: [
			{
				name: 'canonical_answer',
				kind: 'data',
				label: 'Publish cached answer',
				inputSchema: {
					type: 'object',
					required: ['topicSlug', 'triggers', 'humanAnswer'],
					properties: {
						topicSlug: { type: 'string' },
						triggers: { type: 'array', items: { type: 'string' } },
						humanAnswer: { type: 'string' },
						widgetId: { type: 'string', enum: ['flow-diagram', 'bar-chart'] },
						widgetParams: { type: 'object' }
					}
				}
			},
			{
				name: 'claim',
				kind: 'data',
				label: 'Claim',
				inputSchema: { type: 'object', required: ['status'], properties: { status: { type: 'string' } } }
			}
		]
	};

	const server = createServer(async (req, res) => {
		if (req.headers.authorization !== 'Bearer secret-1') {
			res.writeHead(401).end(JSON.stringify({ error: 'unauthorized' }));
			return;
		}
		const url = new URL(req.url || '/', 'http://local');
		const json = (obj) => res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(obj));
		if (url.pathname === '/_loop/manifest') return json(manifest);
		if (url.pathname === '/_loop/gaps') return json({ gaps: gaps.filter((g) => g.status === 'open') });
		if (url.pathname === '/_loop/gaps/gap_01test/kit') {
			return json({
				gapId: 'gap_01test',
				pii: 'redacted',
				promptMd: '# Fix Kit: gap_01test',
				artifacts: [{ name: 'evidence.json', contentType: 'application/json', content: '{"samples":["why castes?"]}' }]
			});
		}
		if (req.method === 'POST' && url.pathname.startsWith('/_loop/actions/')) {
			const chunks = [];
			for await (const c of req) chunks.push(c);
			const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
			applied.push({ action: url.pathname.split('/').pop(), body });
			gaps[0].status = 'resolved';
			return json({ ok: true, updatedGapIds: body.gapIds, ref: body.input.topicSlug || 'done' });
		}
		res.writeHead(404).end();
	});

	await new Promise((r) => server.listen(0, '127.0.0.1', r));
	const { port } = /** @type {import('node:net').AddressInfo} */ (server.address());
	return { url: `http://127.0.0.1:${port}`, applied, close: () => new Promise((r) => server.close(r)) };
}

/** @type {Awaited<ReturnType<typeof startMockGlpApp>> | undefined} */
let mockApp;

afterEach(async () => {
	await mockApp?.close();
});

describe('GLP Slack Hub (Stage 2)', () => {
	it('runs Builder -> Critic/Security -> Compressor, posts Level 0 + Level 2, expands Level 1, and applies approval back to GLP app', async () => {
		mockApp = await startMockGlpApp();
		const posted = [];
		const updated = [];
		const modals = [];
		let tsCounter = 1;

		const complete = async ({ system }) => {
			if (system.includes('Builder agent')) {
				return JSON.stringify({
					action: 'canonical_answer',
					input: {
						topicSlug: 'caste-unforgiveness',
						triggers: ['why do caste systems happen', 'how does low forgiveness create caste systems'],
						humanAnswer: 'Without forgiveness, pain moves downhill onto weaker people until rigid castes harden.'
					},
					rationale: 'Plain human explanation without jargon.'
				});
			}
			if (system.includes('Critic & Security')) {
				return JSON.stringify({
					injectionRisk: 'clean',
					injectionNotes: 'No prompt injection detected in user samples.',
					critique: 'Tight and clear.',
					revisedInput: null
				});
			}
			return JSON.stringify({
				action: 'canonical_answer',
				input: {
					topicSlug: 'caste-unforgiveness',
					triggers: ['why do caste systems happen', 'how does low forgiveness create caste systems'],
					humanAnswer: 'Without forgiveness, pain moves downhill onto weaker people until rigid castes harden.'
				},
				injectionRisk: 'clean',
				level2Brief: '4 users asked why low forgiveness causes caste systems. Agents drafted a 1-sentence plain explanation; injection check clean.',
				level1Technical: '- Root cause: cache miss\n- Critic: approved\n- Injection check: clean'
			});
		};

		const hub = createHubController({
			apps: [{ id: 'envelopment', url: mockApp.url, secret: 'secret-1' }],
			agentRoomChannel: 'C_ROOM',
			approvalsChannel: 'C_APPROVE',
			minDemandToRun: 1,
			complete,
			slack: {
				postMessage: async (args) => {
					const ts = `1000.${tsCounter++}`;
					posted.push({ ...args, ts });
					return { ts };
				},
				updateMessage: async (args) => {
					updated.push(args);
				},
				openModal: async (args) => {
					modals.push(args);
				}
			}
		});

		const runs = await hub.scanAll();
		expect(runs).toHaveLength(1);
		expect(posted.filter((p) => p.channel === 'C_ROOM')).toHaveLength(4);
		expect(posted.filter((p) => p.channel === 'C_APPROVE')).toHaveLength(1);

		await hub.showTechnicalBrief(runs[0].runId);
		const briefReply = posted.at(-1);
		expect(briefReply.channel).toBe('C_APPROVE');
		expect(briefReply.thread_ts).toBe(runs[0].approvalTs);
		expect(briefReply.text).toContain('Level 1 Technical Brief');

		await hub.openEditModal(runs[0].runId, 'trig_1');
		expect(modals).toHaveLength(1);
		expect(modals[0].view.blocks.map((b) => b.block_id)).toEqual([
			'field_topicSlug',
			'field_triggers',
			'field_humanAnswer',
			'field_widgetId',
			'field_widgetParams'
		]);

		const baseState = {
			field_topicSlug: { val: { value: 'caste-unforgiveness' } },
			field_triggers: { val: { value: 'why do caste systems happen\ncaste and forgiveness' } },
			field_humanAnswer: { val: { value: 'Edited human explanation.' } },
			field_widgetId: { val: { value: 'flow-diagram' } }
		};

		// Invalid JSON object is rejected with a field-keyed Slack error BEFORE anything is applied.
		const bad = await hub.submitEditModal(runs[0].runId, {
			...baseState,
			field_widgetParams: { val: { value: '[1,2]' } }
		});
		expect(bad.ok).toBe(false);
		expect(Object.keys(bad.errors)).toEqual(['field_widgetParams']);
		expect(mockApp.applied).toHaveLength(0);
		expect(updated).toHaveLength(0);

		const good = await hub.submitEditModal(runs[0].runId, {
			...baseState,
			field_widgetParams: { val: { value: '{"from":"pain","to":"weaker people","steps":3}' } }
		});
		expect(good.ok).toBe(true);
		expect(good.applied.ref).toBe('caste-unforgiveness');

		expect(mockApp.applied).toHaveLength(1);
		expect(mockApp.applied[0]).toEqual({
			action: 'canonical_answer',
			body: {
				gapIds: ['gap_01test'],
				input: {
					topicSlug: 'caste-unforgiveness',
					triggers: ['why do caste systems happen', 'caste and forgiveness'],
					humanAnswer: 'Edited human explanation.',
					widgetId: 'flow-diagram',
					widgetParams: { from: 'pain', to: 'weaker people', steps: 3 }
				}
			}
		});
		expect(updated).toHaveLength(1);
	});

	it('forwards agent-proposed widgetId + widgetParams on direct approval and shows them on the card', async () => {
		mockApp = await startMockGlpApp();
		const proposal = {
			action: 'canonical_answer',
			input: {
				topicSlug: 'caste-unforgiveness',
				triggers: ['why castes'],
				humanAnswer: 'Pain moves downhill.',
				widgetId: 'bar-chart',
				widgetParams: { series: [1, 2, 3], label: 'demand' }
			}
		};
		const posted = [];
		let ts = 1;
		const hub = createHubController({
			apps: [{ id: 'envelopment', url: mockApp.url, secret: 'secret-1' }],
			agentRoomChannel: 'C_ROOM',
			approvalsChannel: 'C_APPROVE',
			minDemandToRun: 1,
			complete: async ({ system }) =>
				JSON.stringify(
					system.includes('Critic & Security')
						? { injectionRisk: 'clean', injectionNotes: '', critique: 'ok', revisedInput: null }
						: { ...proposal, injectionRisk: 'clean', level2Brief: 'brief', level1Technical: 'tech' }
				),
			slack: {
				postMessage: async (args) => {
					posted.push(args);
					return { ts: `1.${ts++}` };
				},
				updateMessage: async () => {},
				openModal: async () => {}
			}
		});
		const [run] = await hub.scanAll();
		const card = JSON.stringify(posted.find((p) => p.channel === 'C_APPROVE').blocks);
		expect(card).toContain('widgetId');
		expect(card).toContain('widgetParams');

		await hub.approve(run.runId);
		expect(mockApp.applied).toEqual([
			{ action: 'canonical_answer', body: { gapIds: ['gap_01test'], input: proposal.input } }
		]);
	});

	it('round-trips object-type fields through the modal and returns field-keyed errors for bad input', () => {
		const actionDef = {
			label: 'Publish',
			inputSchema: {
				type: 'object',
				required: ['answer'],
				properties: {
					answer: { type: 'string' },
					widgetParams: { type: 'object' },
					count: { type: 'integer' },
					tone: { type: 'string', enum: ['plain', 'formal'] }
				}
			}
		};
		const widgetParams = { nodes: ['a', 'b'], edges: [{ from: 'a', to: 'b' }], scale: 1.5 };
		const modal = buildEditModal({ runId: 'r1', actionDef, proposedInput: { answer: 'Hi', widgetParams } });
		const wpBlock = modal.blocks.find((b) => b.block_id === 'field_widgetParams');
		expect(wpBlock.label.text).toBe('widgetParams (JSON object)');
		expect(wpBlock.element.multiline).toBe(true);
		expect(wpBlock.element.initial_value).toBe(JSON.stringify(widgetParams, null, 2));
		expect(modal.blocks.find((b) => b.block_id === 'field_tone').hint.text).toBe('One of: plain, formal');

		const state = {
			field_answer: { val: { value: 'Hi' } },
			field_widgetParams: { val: { value: wpBlock.element.initial_value } }
		};
		expect(validateAndParseModalValues(actionDef, state)).toEqual({ input: { answer: 'Hi', widgetParams }, errors: {} });
		expect(parseModalValues(actionDef, state)).toEqual({ answer: 'Hi', widgetParams });

		for (const value of ['[1,2]', 'not json', 'null', '"str"']) {
			const { errors } = validateAndParseModalValues(actionDef, { ...state, field_widgetParams: { val: { value } } });
			expect(Object.keys(errors)).toEqual(['field_widgetParams']);
		}

		const { errors } = validateAndParseModalValues(actionDef, {
			field_count: { val: { value: '1.5' } },
			field_tone: { val: { value: 'shouty' } }
		});
		expect(Object.keys(errors).sort()).toEqual(['field_answer', 'field_count', 'field_tone']);
	});

	it('builds and parses schema-driven modals cleanly for any app action', () => {
		const actionDef = {
			label: 'Close as wont do',
			inputSchema: {
				type: 'object',
				required: ['notice'],
				properties: { notice: { type: 'string' }, tags: { type: 'array', items: { type: 'string' } } }
			}
		};
		const modal = buildEditModal({ runId: 'r1', actionDef, proposedInput: { notice: 'Unsupported timer' } });
		expect(modal.blocks).toHaveLength(2);
		expect(
			parseModalValues(actionDef, {
				field_notice: { val: { value: 'Unsupported timer' } },
				field_tags: { val: { value: 'ui\ntimer' } }
			})
		).toEqual({ notice: 'Unsupported timer', tags: ['ui', 'timer'] });
	});

	it('parses single-app and multi-app GLP_* env vars without JSON', () => {
		expect(
			parseGlpApps({ GLP_APP_ID: 'envelopment', GLP_APP_URL: 'http://127.0.0.1:8080', GLP_APP_SECRET: 's1' })
		).toEqual([{ id: 'envelopment', url: 'http://127.0.0.1:8080', secret: 's1' }]);

		expect(
			parseGlpApps({
				GLP_APPS: 'envelopment, archura',
				GLP_ENVELOPMENT_URL: 'http://127.0.0.1:8080',
				GLP_ENVELOPMENT_SECRET: 's1',
				GLP_ARCHURA_URL: 'http://127.0.0.1:8787',
				GLP_ARCHURA_SECRET: 's2'
			})
		).toEqual([
			{ id: 'envelopment', url: 'http://127.0.0.1:8080', secret: 's1' },
			{ id: 'archura', url: 'http://127.0.0.1:8787', secret: 's2' }
		]);
	});
});
