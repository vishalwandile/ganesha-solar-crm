import crypto from 'crypto'
import jwt from 'jsonwebtoken'
import { config, isAllowedOrigin } from '../config.js'

export const REFRESH_COOKIE_NAME = 'gss_refresh'
export const REFRESH_MAX_AGE_SECONDS = 7 * 24 * 60 * 60

// The refresh secret is separate from the access secret so a leaked access
// token key can't mint refresh tokens. If JWT_REFRESH_SECRET isn't set, it is
// derived from JWT_SECRET so no new environment variable is required.
function refreshSecret() {
  if (process.env.JWT_REFRESH_SECRET) return process.env.JWT_REFRESH_SECRET
  return crypto.createHmac('sha256', config.jwtSecret).update('gss-refresh-token').digest('hex')
}

// Short-lived token sent as a Bearer header on every API call. Held in memory
// by the frontend, so it is gone when the tab closes.
export function signAccessToken(user) {
  return jwt.sign(
    {
      typ: 'access',
      sub: user.id,
      username: user.username,
      isAdmin: user.is_admin,
      team: user.team,
    },
    config.jwtSecret,
    { expiresIn: config.accessTokenExpiresIn }
  )
}

// Long-lived token stored only in an httpOnly cookie. Its expiry is fixed at
// login time (absolute, not sliding), so every session ends within 7 days and
// the user signs in again. Refresh does not extend it.
export function signRefreshToken(userId, loginAt = Math.floor(Date.now() / 1000)) {
  return jwt.sign(
    {
      typ: 'refresh',
      sub: userId,
      exp: loginAt + REFRESH_MAX_AGE_SECONDS,
    },
    refreshSecret()
  )
}

export function verifyAccessToken(token) {
  const payload = jwt.verify(token, config.jwtSecret, { algorithms: ['HS256'] })
  if (payload.typ !== 'access') throw new jwt.JsonWebTokenError('Wrong token type')
  return payload
}

export function verifyRefreshToken(token) {
  const payload = jwt.verify(token, refreshSecret(), { algorithms: ['HS256'] })
  if (payload.typ !== 'refresh') throw new jwt.JsonWebTokenError('Wrong token type')
  return payload
}

// Refresh is a credentialed cross-site request, so the browser's Origin header
// must be present and on the allow-list. Other websites can't forge it.
export function isTrustedRefreshOrigin(origin) {
  return Boolean(origin) && isAllowedOrigin(origin)
}

export function readCookie(cookieHeader, name) {
  if (!cookieHeader) return null
  for (const part of cookieHeader.split(';')) {
    const index = part.indexOf('=')
    if (index === -1) continue
    if (part.slice(0, index).trim() === name) {
      return decodeURIComponent(part.slice(index + 1).trim())
    }
  }
  return null
}

export function refreshCookieOptions() {
  return {
    httpOnly: true,
    sameSite: config.nodeEnv === 'production' ? 'none' : 'lax',
    secure: config.nodeEnv === 'production',
    path: '/auth',
    maxAge: REFRESH_MAX_AGE_SECONDS * 1000,
  }
}
