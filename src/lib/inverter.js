// "On-grid inverter details" is still stored as one text field. New entries are
// built from a brand and a capacity into a fixed format, e.g. "UTL 5 kW".
// Older free-text values are left as they are.

export const INVERTER_BRANDS = ['UTL', 'POLYCAB']
export const MIN_INVERTER_KW = 0.1
export const MAX_INVERTER_KW = 100

export function composeInverter(brand, kw) {
  const capacity = Number(kw)
  if (!INVERTER_BRANDS.includes(brand)) return ''
  if (!Number.isFinite(capacity) || capacity < MIN_INVERTER_KW || capacity > MAX_INVERTER_KW) return ''
  // Number() drops trailing zeros: "5.0" -> 5, "3.50" -> 3.5
  return `${brand} ${Number(capacity.toFixed(2))} kW`
}

// Exact match for the structured format only.
export function parseInverter(value) {
  const match = /^(UTL|POLYCAB) (\d{1,3}(?:\.\d{1,2})?) kW$/.exec(String(value || '').trim())
  if (!match) return null
  const [, brand, kw] = match
  return composeInverter(brand, kw) ? { brand, kw: String(Number(kw)) } : null
}

// Best-effort hints from an older free-text value, used only to pre-fill the
// fields when someone chooses to change it.
export function guessInverter(value) {
  const text = String(value || '')
  const brand = INVERTER_BRANDS.find((item) => text.toUpperCase().startsWith(item)) || ''
  const kw = /(\d{1,3}(?:\.\d{1,2})?)\s*kw\b/i.exec(text)?.[1]
  return { brand, kw: kw ? String(Number(kw)) : '' }
}
