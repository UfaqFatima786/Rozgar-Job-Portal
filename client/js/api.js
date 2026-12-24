let accessToken = null;
let refreshToken = null;
const API_BASE_URL = typeof __ROZGAAR_API_BASE_URL__ === 'string'
  ? __ROZGAAR_API_BASE_URL__.replace(/\/+$/, '')
  : '/api/v1';

export const apiUrl = (path) => API_BASE_URL + path;

try {
  accessToken = localStorage.getItem('token');
  refreshToken = localStorage.getItem('refreshToken');
} catch (e) {}

export const hasToken = () => !!accessToken;
export const getToken = () => accessToken;

export function setTokens(access, refresh) {
  accessToken = access || null;
  if (refresh !== undefined) refreshToken = refresh || null;
  try {
    if (accessToken) localStorage.setItem('token', accessToken);
    else localStorage.removeItem('token');
    if (refresh !== undefined) {
      if (refreshToken) localStorage.setItem('refreshToken', refreshToken);
      else localStorage.removeItem('refreshToken');
    }
  } catch (e) {}
}

export function clearTokens() {
  setTokens(null, null);
}

async function tryRefresh() {
  if (!refreshToken) return false;
  try {
    const res = await fetch(apiUrl('/auth/refresh'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ refreshToken }),
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok || !json.success || !json.data?.accessToken) {
      clearTokens();
      return false;
    }
    setTokens(json.data.accessToken, json.data.refreshToken);
    return true;
  } catch {
    return false;
  }
}

export async function api(path, { method = 'GET', body, raw = false, retry = true } = {}) {
  const headers = {};
  if (!(body instanceof FormData)) headers['Content-Type'] = 'application/json';
  if (accessToken) headers.Authorization = 'Bearer ' + accessToken;

  const res = await fetch(apiUrl(path), {
    method,
    headers,
    body: body ? (body instanceof FormData ? body : JSON.stringify(body)) : undefined,
  });

  if (res.status === 401 && retry && refreshToken && !path.startsWith('/auth/')) {
    const refreshed = await tryRefresh();
    if (refreshed) return api(path, { method, body, raw, retry: false });
  }

  if (raw) {
    if (!res.ok) throw new Error('Download failed.');
    return res;
  }

  const json = await res.json().catch(() => ({}));
  if (!res.ok || json.success === false) {
    throw new Error(json.message || json.error || 'Something went wrong. Try again.');
  }
  return json.data !== undefined ? json.data : json;
}

// Uploads a file via ImageKit (when configured) or falls back to local/temp validated endpoint
export async function uploadFileWithAuth(file) {
  const authInfo = await api('/uploads/auth', { method: 'POST' });
  if (authInfo && authInfo.enabled && authInfo.signature && authInfo.publicKey) {
    try {
      const fd = new FormData();
      fd.append('file', file);
      fd.append('fileName', file.name);
      fd.append('publicKey', authInfo.publicKey);
      fd.append('signature', authInfo.signature);
      fd.append('expire', String(authInfo.expire));
      fd.append('token', authInfo.token);
      fd.append('folder', '/rozgaar-uploads');

      const ikRes = await fetch('https://upload.imagekit.io/api/v1/files/upload', {
        method: 'POST',
        body: fd,
      });
      const ikData = await ikRes.json();
      if (ikRes.ok && ikData.url) {
        return {
          url: ikData.url,
          fileId: ikData.fileId || '',
          fileName: file.name,
          mimeType: file.type || 'application/pdf',
          size: file.size,
          extractedSkills: [],
        };
      }
    } catch {
      // Fall back to validated local upload endpoint if ImageKit network call fails
    }
  }

  const localFd = new FormData();
  localFd.append('file', file);
  return api('/uploads/local', { method: 'POST', body: localFd });
}
