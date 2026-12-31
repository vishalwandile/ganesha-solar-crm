// "Solar module details" is still stored as one text field. New entries are
// built from three choices into a fixed format, e.g. "Waaree 540Wp x 8".
// Older free-text values (e.g. "Waaree 540W Mono PERC x 8") are left as they are.

export const MODULE_BRANDS = ['Waaree', 'Adani', 'Novasys']
export const MODULE_WATTAGES = Array.from({ length: 11 }, (_, index) => 535 + index * 5) // 535 … 585 Wp
export const MAX_MODULE_COUNT = 500

export function composeModule(brand, watt, count) {
  const panels = Number(count)
  if (!MODULE_BRANDS.includes(brand)) return ''
  if (!MODULE_WATTAGES.includes(Number(watt))) return ''
  if (!Number.isInteger(panels) || panels < 1 || panels > MAX_MODULE_COUNT) return ''
  return `${brand} ${Number(watt)}Wp x ${panels}`
}

// Exact match for the structured format only ("Wp", or "W" from an earlier build).
export function parseModule(value) {
  const match = /^(Waaree|Adani|Novasys) (\d{3})Wp? x (\d{1,3})$/.exec(String(value || '').trim())
  if (!match) return null
  const [, brand, watt, count] = match
  return composeModule(brand, watt, count)
    ? { brand, watt: String(Number(watt)), count: String(Number(count)) }
    : null
}

// Solar capacity in kW from structured module details: Wp x panels / 1000,
// e.g. 535 Wp x 6 = 3.21 kW. Returns null for anything that isn't structured.
export function capacityKwFromModule(value) {
  const parts = parseModule(value)
  if (!parts) return null
  // Whole-number maths (watts -> hundredths of a kW) so halves round up, e.g. 3.815 -> 3.82.
  return Math.round((Number(parts.watt) * Number(parts.count)) / 10) / 100
}

// Best-effort hints from an older free-text value, used only to pre-fill the
// dropdowns when someone chooses to change it.
export function guessModule(value) {
  const text = String(value || '')
  const brand = MODULE_BRANDS.find((item) => text.toLowerCase().startsWith(item.toLowerCase())) || ''
  const watt = /(\d{3})\s*Wp?\b/i.exec(text)?.[1]
  const count = /x\s*(\d{1,3})\s*$/i.exec(text)?.[1]
  return {
    brand,
    watt: watt && MODULE_WATTAGES.includes(Number(watt)) ? String(Number(watt)) : '',
    count: count ? String(Number(count)) : '',
  }
}
