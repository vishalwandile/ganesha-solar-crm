import { query } from '../db.js'
import { HttpError } from './error.js'
import { verifyAccessToken } from '../lib/tokens.js'

const LEGACY_COOKIE_NAME = 'gss_token'

// Removes the long-lived cookie that older builds set on the API domain.
export function clearLegacyAuthCookie(res) {
  res.clearCookie(LEGACY_COOKIE_NAME, { httpOnly: true, sameSite: 'none', secure: true })
}

// Bearer access tokens only. The refresh cookie is never accepted here, so a
// cross-site page can't use the browser's cookie to call the API.
export async function requireAuth(req, res, next) {
  try {
    const header = req.headers.authorization || ''
    const token = header.startsWith('Bearer ') ? header.slice(7) : null
    if (!token) throw new HttpError(401, 'Authentication required')

    let payload
    try {
      payload = verifyAccessToken(token)
    } catch {
      throw new HttpError(401, 'Invalid or expired token')
    }

    const { rows } = await query(
      `select id, name, username, team, is_admin, is_system_admin, is_active, features, created_at
       from users where id = $1 and is_active = true`,
      [payload.sub]
    )
    if (!rows[0]) throw new HttpError(401, 'User not found')

    req.user = rows[0]
    next()
  } catch (err) {
    next(err)
  }
}

export function requireAdmin(req, res, next) {
  if (!req.user?.is_admin) return next(new HttpError(403, 'Admin access required'))
  next()
}
