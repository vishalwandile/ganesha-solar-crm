import { Router } from 'express'
import bcrypt from 'bcryptjs'
import { rateLimit, ipKeyGenerator } from 'express-rate-limit'
import { z } from 'zod'
import { query } from '../db.js'
import { asyncHandler, HttpError } from '../middleware/error.js'
import { clearLegacyAuthCookie, requireAuth } from '../middleware/auth.js'
import {
  REFRESH_COOKIE_NAME,
  isTrustedRefreshOrigin,
  readCookie,
  refreshCookieOptions,
  signAccessToken,
  signRefreshToken,
  verifyRefreshToken,
} from '../lib/tokens.js'
import { toFeCategory } from '../lib/keys.js'
import { resolveFeatures } from '../lib/features.js'

const router = Router()

const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 10,
  skipSuccessfulRequests: true,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  keyGenerator: (req) =>
    `${ipKeyGenerator(req.ip || '')}:${String(req.body?.username || '').trim().toLowerCase()}`,
  message: { error: 'Too many failed login attempts. Try again in 15 minutes.' },
})

const loginSchema = z.object({
  username: z.string().min(1),
  password: z.string().min(1),
})

router.post(
  '/login',
  loginLimiter,
  asyncHandler(async (req, res) => {
    const body = loginSchema.parse(req.body)
    const { rows } = await query(
      `select id, name, username, password_hash, team, is_admin, is_system_admin, features
       from users where username = $1 and is_active = true`,
      [body.username.trim()]
    )
    const user = rows[0]
    if (!user) throw new HttpError(401, 'Invalid username or password')

    const ok = await bcrypt.compare(body.password, user.password_hash)
    if (!ok) throw new HttpError(401, 'Invalid username or password')

    const token = signAccessToken(user)
    clearLegacyAuthCookie(res)
    res.cookie(REFRESH_COOKIE_NAME, signRefreshToken(user.id), refreshCookieOptions())

    const perms = await query(
      `select category, can_edit from user_category_permissions where user_id = $1`,
      [user.id]
    )

    res.json({
      token,
      unreadNotificationCount: 0,
      user: {
        id: user.id,
        name: user.name,
        username: user.username,
        team: user.team,
        isAdmin: user.is_admin,
        isSystemAdmin: user.is_system_admin,
        features: resolveFeatures(user),
        permissions: perms.rows.map((p) => ({
          category: toFeCategory(p.category),
          canEdit: p.can_edit,
        })),
      },
    })
  })
)

// Issues a new access token from the refresh cookie. The refresh token itself
// is not rotated or extended, so the 7-day limit set at login still applies.
router.post(
  '/refresh',
  asyncHandler(async (req, res) => {
    if (!isTrustedRefreshOrigin(req.headers.origin)) {
      throw new HttpError(403, 'Origin not allowed')
    }
    const refreshToken = readCookie(req.headers.cookie, REFRESH_COOKIE_NAME)
    if (!refreshToken) throw new HttpError(401, 'Session expired. Please sign in again.')

    let payload
    try {
      payload = verifyRefreshToken(refreshToken)
    } catch {
      res.clearCookie(REFRESH_COOKIE_NAME, refreshCookieOptions())
      throw new HttpError(401, 'Session expired. Please sign in again.')
    }

    // Checking the user here means deactivated users can't refresh.
    const { rows } = await query(
      `select id, name, username, team, is_admin, is_system_admin, features
       from users where id = $1 and is_active = true`,
      [payload.sub]
    )
    if (!rows[0]) {
      res.clearCookie(REFRESH_COOKIE_NAME, refreshCookieOptions())
      throw new HttpError(401, 'Session expired. Please sign in again.')
    }

    res.json({ token: signAccessToken(rows[0]) })
  })
)

router.post('/logout', (_req, res) => {
  clearLegacyAuthCookie(res)
  res.clearCookie(REFRESH_COOKIE_NAME, refreshCookieOptions())
  res.json({ ok: true })
})

router.get(
  '/me',
  requireAuth,
  asyncHandler(async (req, res) => {
    const perms = await query(
      `select category, can_edit from user_category_permissions where user_id = $1`,
      [req.user.id]
    )
    res.json({
      unreadNotificationCount: 0,
      user: {
        id: req.user.id,
        name: req.user.name,
        username: req.user.username,
        team: req.user.team,
        isAdmin: req.user.is_admin,
        isSystemAdmin: req.user.is_system_admin,
        features: resolveFeatures(req.user),
        permissions: perms.rows.map((p) => ({
          category: toFeCategory(p.category),
          canEdit: p.can_edit,
        })),
      },
    })
  })
)

export default router
