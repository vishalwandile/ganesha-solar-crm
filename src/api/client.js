const API_BASE = (import.meta.env.VITE_API_URL || 'https://ganesha-solar-crm.onrender.com').replace(
  /\/$/,
  ''
)

// Older builds kept a 7-day token here. Remove it so it can't be reused.
const LEGACY_TOKEN_KEY = 'gss_token'
try {
  localStorage.removeItem(LEGACY_TOKEN_KEY)
} catch {
  /* storage unavailable */
}

// The access token lives only in memory. The long-lived refresh token is an
// httpOnly cookie that JavaScript cannot read.
let accessToken = null
let refreshing = null
let pendingRequests = 0
const loadingListeners = new Set()
const sessionExpiredListeners = new Set()

// These endpoints never trigger a silent refresh, so a wrong password or an
// expired session doesn't loop.
const NO_REFRESH_PATHS = new Set(['/auth/login', '/auth/refresh', '/auth/logout'])

function notifyLoading() {
  loadingListeners.forEach((listener) => listener(pendingRequests > 0))
}

export function subscribeToApiLoading(listener) {
  loadingListeners.add(listener)
  listener(pendingRequests > 0)
  return () => loadingListeners.delete(listener)
}

export function subscribeToSessionExpired(listener) {
  sessionExpiredListeners.add(listener)
  return () => sessionExpiredListeners.delete(listener)
}

function beginRequest() {
  pendingRequests += 1
  notifyLoading()
}

function endRequest() {
  pendingRequests = Math.max(0, pendingRequests - 1)
  notifyLoading()
}

export function getToken() {
  return accessToken
}

export function getApiUrl(path = '') {
  return `${API_BASE}${path}`
}

export function setToken(token) {
  accessToken = token || null
}

export class ApiError extends Error {
  constructor(message, status, details) {
    super(message)
    this.status = status
    this.details = details
  }
}

// Exchanges the refresh cookie for a new access token. Simultaneous callers
// share one request so a burst of 401s causes a single refresh.
export function refreshAccessToken() {
  if (!refreshing) {
    refreshing = fetch(`${API_BASE}/auth/refresh`, { method: 'POST', credentials: 'include' })
      .then(async (res) => {
        if (!res.ok) throw new ApiError('Session expired. Please sign in again.', res.status)
        const data = await res.json()
        setToken(data.token)
        return data.token
      })
      .catch((err) => {
        setToken(null)
        throw err
      })
      .finally(() => {
        refreshing = null
      })
  }
  return refreshing
}

// Sends the request with the access token. On a 401 it refreshes once and
// retries. If the refresh also fails, the session has ended.
async function authorizedFetch(path, { headers, retryOnUnauthorized, ...init }) {
  const send = () => {
    const requestHeaders = new Headers(headers)
    if (accessToken) requestHeaders.set('Authorization', `Bearer ${accessToken}`)
    return fetch(`${API_BASE}${path}`, { ...init, headers: requestHeaders })
  }

  let res = await send()
  if (res.status !== 401 || !retryOnUnauthorized) return res

  try {
    await refreshAccessToken()
  } catch {
    sessionExpiredListeners.forEach((listener) => listener())
    return res
  }
  return send()
}

// Files are fetched with the bearer token rather than linked directly, because
// browsers do not send Authorization headers on <a href> navigations.
export async function apiBlob(path) {
  beginRequest()
  try {
    const res = await authorizedFetch(path, { retryOnUnauthorized: true })

    if (!res.ok) {
      let message = res.statusText || 'Request failed'
      try {
        const data = await res.json()
        if (data?.error) message = data.error
      } catch {
        /* non-JSON error body */
      }
      throw new ApiError(message, res.status)
    }

    return { blob: await res.blob() }
  } finally {
    endRequest()
  }
}

export async function apiRequest(path, options = {}) {
  beginRequest()
  try {
    const { body: rawBody, headers: rawHeaders, ...init } = options
    const headers = new Headers(rawHeaders || {})
    const isForm = typeof FormData !== 'undefined' && rawBody instanceof FormData

    if (!isForm && rawBody && !headers.has('Content-Type')) {
      headers.set('Content-Type', 'application/json')
    }

    const body =
      rawBody && !isForm && typeof rawBody === 'object' ? JSON.stringify(rawBody) : rawBody

    const res = await authorizedFetch(path, {
      ...init,
      headers,
      body,
      retryOnUnauthorized: !NO_REFRESH_PATHS.has(path),
    })

    const contentType = res.headers.get('content-type') || ''
    const data = contentType.includes('application/json') ? await res.json().catch(() => ({})) : null

    if (!res.ok) {
      throw new ApiError(data?.error || res.statusText || 'Request failed', res.status, data?.details)
    }

    return data
  } finally {
    endRequest()
  }
}
