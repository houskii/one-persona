/**
 * Interaction Gateway /api/v1/* zero-build ES Module client.
 */

function dashboardToken() {
  const meta = document.querySelector('meta[name="persona-dashboard-token"]');
  return meta ? meta.getAttribute("content") || "" : "";
}

async function request(path, { method = "GET", body = null } = {}) {
  const headers = {
    "X-Persona-Dashboard": dashboardToken(),
  };
  const init = { method, headers, credentials: "same-origin" };
  if (body !== null) {
    headers["Content-Type"] = "application/json";
    init.body = JSON.stringify(body);
  }
  const resp = await fetch(path, init);
  const data = await resp.json().catch(() => ({ ok: false, error: `http_${resp.status}` }));
  if (!resp.ok && data.ok !== true) {
    const err = new Error(data.message || data.error || `http_${resp.status}`);
    err.status = resp.status;
    err.payload = data;
    throw err;
  }
  return data;
}

export const v1Api = {
  health: () => request("/api/v1/health"),
  plugins: () => request("/api/v1/plugins"),
  togglePlugin: (id, enabled) =>
    request(`/api/v1/plugins/${encodeURIComponent(id)}/toggle`, { method: "POST", body: { enabled } }),
  conversations: ({ source = "all", q = "", limit = 50, offset = 0 } = {}) => {
    const params = new URLSearchParams({ limit: String(limit), offset: String(offset) });
    if (source) params.set("source", source);
    if (q) params.set("q", q);
    return request(`/api/v1/conversations?${params.toString()}`);
  },
  messages: ({ source, conversation, limit = 50, offset = 0 }) => {
    const params = new URLSearchParams({ limit: String(limit), offset: String(offset) });
    return request(
      `/api/v1/conversations/${encodeURIComponent(source)}/${encodeURIComponent(conversation)}/messages?${params.toString()}`
    );
  },
  memoryRecall: ({ q = "", limit = 20 } = {}) => {
    const params = new URLSearchParams({ q, limit: String(limit) });
    return request(`/api/v1/memory?${params.toString()}`);
  },
  approvals: (status = "") => {
    const qs = status ? `?status=${encodeURIComponent(status)}` : "";
    return request(`/api/v1/approvals${qs}`);
  },
  runtimes: () => request("/api/v1/agents/runtimes"),
  schedules: () => request("/api/v1/scenarios/schedules"),
};
