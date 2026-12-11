// Pure GLP v0.2 HTTP client. Works against any GLP-compliant app.

/**
 * @typedef {{ id: string, url: string, secret: string }} AppTarget
 */

/**
 * @param {AppTarget} app
 * @param {string} path
 * @param {{ method?: string, body?: object, fetchImpl?: typeof fetch }} [opts]
 */
async function request(app, path, opts = {}) {
	const doFetch = opts.fetchImpl || fetch;
	const url = new URL(path, app.url.endsWith('/') ? app.url : `${app.url}/`);
	const res = await doFetch(url, {
		method: opts.method || (opts.body ? 'POST' : 'GET'),
		headers: {
			'content-type': 'application/json',
			authorization: `Bearer ${app.secret}`
		},
		body: opts.body ? JSON.stringify(opts.body) : undefined
	});
	const data = await res.json().catch(() => null);
	if (!res.ok) {
		throw new Error(`GLP ${app.id} ${path} failed (${res.status}): ${data?.message || res.statusText}`);
	}
	return data;
}

/** @param {AppTarget} app @param {typeof fetch} [fetchImpl] */
export function getManifest(app, fetchImpl) {
	return request(app, '/_loop/manifest', { fetchImpl });
}

/**
 * @param {AppTarget} app
 * @param {{ status?: string, sort?: string, limit?: number }} [query]
 * @param {typeof fetch} [fetchImpl]
 */
export function listGaps(app, query = {}, fetchImpl) {
	const params = new URLSearchParams();
	if (query.status) params.set('status', query.status);
	if (query.sort) params.set('sort', query.sort);
	if (query.limit) params.set('limit', String(query.limit));
	const qs = params.toString();
	return request(app, `/_loop/gaps${qs ? `?${qs}` : ''}`, { fetchImpl });
}

/** @param {AppTarget} app @param {string} gapId @param {typeof fetch} [fetchImpl] */
export function getKit(app, gapId, fetchImpl) {
	return request(app, `/_loop/gaps/${encodeURIComponent(gapId)}/kit`, { fetchImpl });
}

/**
 * @param {AppTarget} app
 * @param {string} action
 * @param {{ gapIds: string[], input: object }} payload
 * @param {typeof fetch} [fetchImpl]
 */
export function runAction(app, action, payload, fetchImpl) {
	return request(app, `/_loop/actions/${encodeURIComponent(action)}`, {
		method: 'POST',
		body: payload,
		fetchImpl
	});
}
