// Slack Block Kit builders for Level 2 approval cards, Level 1 technical briefs,
// and dynamic JSON-Schema modals derived from any GLP app's manifest.

/** @param {string} risk */
function riskBadge(risk) {
	if (risk === 'clean') return ':white_check_mark: Injection check: *clean*';
	if (risk === 'high') return ':rotating_light: Injection check: *HIGH RISK — inspect before approving*';
	return ':warning: Injection check: *suspicious — inspect before approving*';
}

/**
 * Builds the Level 2 approval message posted in #approvals.
 * @param {{ runId: string, appName: string, gap: any, result: any, statusLine?: string }} opts
 */
export function buildApprovalBlocks({ runId, appName, gap, result, statusLine }) {
	const preview = JSON.stringify(result.input, null, 2).slice(0, 2500);
	/** @type {any[]} */
	const blocks = [
		{
			type: 'header',
			text: { type: 'plain_text', text: `${appName} · ${gap.title}`.slice(0, 150) }
		},
		{
			type: 'context',
			elements: [
				{
					type: 'mrkdwn',
					text: `Gap \`${gap.id}\` · Demand: *${gap.demandCount}* · Action: \`${result.action}\` · ${riskBadge(result.injectionRisk)}`
				}
			]
		},
		{
			type: 'section',
			text: { type: 'mrkdwn', text: result.level2Brief }
		},
		{
			type: 'section',
			text: { type: 'mrkdwn', text: `*Proposed payload:*\n\`\`\`${preview}\`\`\`` }
		}
	];

	if (statusLine) {
		blocks.push({ type: 'section', text: { type: 'mrkdwn', text: statusLine } });
	} else {
		blocks.push({
			type: 'actions',
			elements: [
				{
					type: 'button',
					text: { type: 'plain_text', text: 'Approve' },
					style: 'primary',
					action_id: 'glp_approve',
					value: runId
				},
				{
					type: 'button',
					text: { type: 'plain_text', text: 'Edit & Approve' },
					action_id: 'glp_edit',
					value: runId
				},
				{
					type: 'button',
					text: { type: 'plain_text', text: 'Technical Brief' },
					action_id: 'glp_brief',
					value: runId
				},
				{
					type: 'button',
					text: { type: 'plain_text', text: 'Dismiss' },
					style: 'danger',
					action_id: 'glp_dismiss',
					value: runId
				}
			]
		});
	}
	return blocks;
}

/**
 * Dynamically generates a Slack Modal from any GLP manifest action's JSON Schema,
 * pre-filled with the agent's proposed input.
 * @param {{ runId: string, actionDef: any, proposedInput: Record<string, any> }} opts
 */
export function buildEditModal({ runId, actionDef, proposedInput }) {
	const props = actionDef?.inputSchema?.properties || {};
	const required = new Set(actionDef?.inputSchema?.required || []);

	const blocks = Object.entries(props).map(([key, schema]) => {
		const isArray = schema.type === 'array';
		const isObject = schema.type === 'object';
		const rawVal = proposedInput?.[key];
		const initial = isObject
			? rawVal != null
				? JSON.stringify(rawVal, null, 2)
				: ''
			: Array.isArray(rawVal)
				? rawVal.join('\n')
				: rawVal != null
					? String(rawVal)
					: '';
		const multiline = isArray || isObject || /answer|notes|reason|question|notice/i.test(key);
		const suffix = isArray ? ' (one per line)' : isObject ? ' (JSON object)' : '';
		const hint = Array.isArray(schema.enum) ? `One of: ${schema.enum.join(', ')}` : schema.description;
		return {
			type: 'input',
			block_id: `field_${key}`,
			optional: !required.has(key),
			label: {
				type: 'plain_text',
				text: `${key}${suffix}`.slice(0, 75)
			},
			...(hint ? { hint: { type: 'plain_text', text: String(hint).slice(0, 2000) } } : {}),
			element: {
				type: 'plain_text_input',
				action_id: 'val',
				multiline,
				...(initial ? { initial_value: initial.slice(0, 2900) } : {})
			}
		};
	});

	return {
		type: 'modal',
		callback_id: 'glp_edit_submit',
		private_metadata: runId,
		title: { type: 'plain_text', text: (actionDef?.label || 'Edit Action').slice(0, 24) },
		submit: { type: 'plain_text', text: 'Approve & Apply' },
		close: { type: 'plain_text', text: 'Cancel' },
		blocks
	};
}

/**
 * Parses and validates submitted Slack Modal values against the action's JSON Schema.
 * `errors` is keyed by block_id, ready for `ack({ response_action: 'errors', errors })`.
 * @param {any} actionDef
 * @param {Record<string, any>} stateValues
 * @returns {{ input: Record<string, any>, errors: Record<string, string> }}
 */
export function validateAndParseModalValues(actionDef, stateValues) {
	const props = actionDef?.inputSchema?.properties || {};
	const required = new Set(actionDef?.inputSchema?.required || []);
	/** @type {Record<string, any>} */
	const input = {};
	/** @type {Record<string, string>} */
	const errors = {};
	for (const [key, schema] of Object.entries(props)) {
		const blockId = `field_${key}`;
		const raw = stateValues?.[blockId]?.val?.value;
		if (raw == null || String(raw).trim() === '') {
			if (required.has(key)) errors[blockId] = `${key} is required.`;
			continue;
		}
		if (schema.type === 'array') {
			input[key] = String(raw)
				.split('\n')
				.map((s) => s.trim())
				.filter(Boolean);
		} else if (schema.type === 'number' || schema.type === 'integer') {
			const n = Number(raw);
			if (!Number.isFinite(n) || (schema.type === 'integer' && !Number.isInteger(n))) {
				errors[blockId] = `${key} must be a valid ${schema.type}.`;
				continue;
			}
			input[key] = n;
		} else if (schema.type === 'object') {
			let parsed;
			try {
				parsed = JSON.parse(String(raw));
			} catch {
				errors[blockId] = `${key} must be valid JSON.`;
				continue;
			}
			if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
				errors[blockId] = `${key} must be a JSON object ({ ... }).`;
				continue;
			}
			input[key] = parsed;
		} else {
			input[key] = String(raw).trim();
		}
		if (Array.isArray(schema.enum) && !schema.enum.includes(input[key])) {
			errors[blockId] = `${key} must be one of: ${schema.enum.join(', ')}.`;
			delete input[key];
		}
	}
	return { input, errors };
}

/**
 * Parses submitted Slack Modal values back into a JSON-Schema-compliant GLP input object
 * (invalid fields are dropped; use validateAndParseModalValues to surface errors).
 * @param {any} actionDef
 * @param {Record<string, any>} stateValues
 */
export function parseModalValues(actionDef, stateValues) {
	return validateAndParseModalValues(actionDef, stateValues).input;
}
