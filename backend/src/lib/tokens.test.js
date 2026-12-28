import { test } from 'node:test'
import assert from 'node:assert/strict'
import jwt from 'jsonwebtoken'

process.env.JWT_SECRET = 'test-access-secret-that-is-long-enough'
process.env.NODE_ENV = 'test'

const tokens = await import('./tokens.js')
const user = { id: 'user-1', username: 'asha', is_admin: false, team: 'Sales' }

test('access token verifies and carries the user', () => {
  const token = tokens.signAccessToken(user)
  const payload = tokens.verifyAccessToken(token)
  assert.equal(payload.sub, 'user-1')
  assert.equal(payload.typ, 'access')
})

test('access token lasts 15 minutes', () => {
  const payload = tokens.verifyAccessToken(tokens.signAccessToken(user))
  assert.equal(payload.exp - payload.iat, 15 * 60)
})

test('refresh token is rejected as an access token', () => {
  const refresh = tokens.signRefreshToken('user-1')
  assert.throws(() => tokens.verifyAccessToken(refresh))
})

test('access token is rejected as a refresh token', () => {
  const access = tokens.signAccessToken(user)
  assert.throws(() => tokens.verifyRefreshToken(access))
})

test('refresh token expires 7 days after login, not after each refresh', () => {
  const loginAt = Math.floor(Date.now() / 1000)
  const payload = tokens.verifyRefreshToken(tokens.signRefreshToken('user-1', loginAt))
  assert.equal(payload.exp, loginAt + 7 * 24 * 60 * 60)
})

test('refresh token issued 8 days ago is rejected', () => {
  const eightDaysAgo = Math.floor(Date.now() / 1000) - 8 * 24 * 60 * 60
  assert.throws(() => tokens.verifyRefreshToken(tokens.signRefreshToken('user-1', eightDaysAgo)))
})

test('refresh token signed with the access secret is rejected', () => {
  const forged = jwt.sign({ typ: 'refresh', sub: 'user-1' }, process.env.JWT_SECRET)
  assert.throws(() => tokens.verifyRefreshToken(forged))
})

test('old 7-day tokens without a type claim are rejected', () => {
  const legacy = jwt.sign({ sub: 'user-1' }, process.env.JWT_SECRET, { expiresIn: '7d' })
  assert.throws(() => tokens.verifyAccessToken(legacy))
})

test('refresh is only trusted from allow-listed origins', () => {
  assert.equal(tokens.isTrustedRefreshOrigin(undefined), false)
  assert.equal(tokens.isTrustedRefreshOrigin(''), false)
  assert.equal(tokens.isTrustedRefreshOrigin('https://attacker-phish.vercel.app'), false)
  assert.equal(tokens.isTrustedRefreshOrigin('https://evil.com'), false)
  assert.equal(tokens.isTrustedRefreshOrigin('https://ganesha-solar-crm.vercel.app'), true)
  assert.equal(tokens.isTrustedRefreshOrigin('http://localhost:5173'), true)
})

test('reads the refresh cookie from a multi-cookie header', () => {
  const header = 'theme=dark; gss_refresh=abc.def.ghi; other=1'
  assert.equal(tokens.readCookie(header, 'gss_refresh'), 'abc.def.ghi')
  assert.equal(tokens.readCookie(header, 'missing'), null)
  assert.equal(tokens.readCookie(undefined, 'gss_refresh'), null)
})
