const API = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:4000/api';
export async function api(path: string, options: RequestInit = {}) {
  const token = typeof window !== 'undefined' ? localStorage.getItem('token') : null;
  const headers = new Headers(options.headers); if (!headers.has('content-type')) headers.set('content-type', 'application/json'); if (token) headers.set('authorization', `Bearer ${token}`);
  const r = await fetch(API + path, { ...options, headers }); const data = await r.json().catch(() => ({}));
  if (r.status === 401 && typeof window !== 'undefined') { localStorage.removeItem('token'); localStorage.removeItem('user'); window.location.href = '/login'; }
  if (!r.ok) { const e = new Error(data.message ?? 'Request failed') as Error & { details?: unknown }; e.details = data.errors; throw e; } return data;
}
export const json = (method: string, body: unknown) => ({ method, body: JSON.stringify(body) });
