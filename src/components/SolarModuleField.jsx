import { useRef, useState } from 'react'
import {
  MAX_MODULE_COUNT,
  MODULE_BRANDS,
  MODULE_WATTAGES,
  composeModule,
  guessModule,
  parseModule,
} from '../lib/solarModule'

// Brand + panel wattage (Wp) + number of panels, saved as one text value.
// The text that is sent to the API is shown to the right of the controls.
//
// A value saved earlier as free text is kept exactly as it is until the user
// picks something new: the dropdowns show straight away (pre-filled where the
// old text can be read) but nothing is sent unless they are changed.
export default function SolarModuleField({ value, onChange, required = true, error = '' }) {
  const originalRef = useRef(value || '')
  const [wasLegacy] = useState(() => Boolean(value) && !parseModule(value))
  const [touched, setTouched] = useState(false)
  const [parts, setParts] = useState(
    () => parseModule(value) || (wasLegacy ? guessModule(value) : { brand: '', watt: '', count: '' })
  )

  const keepingLegacy = wasLegacy && !touched
  const fieldsRequired = required && !keepingLegacy

  function update(patch) {
    const next = { ...parts, ...patch }
    setTouched(true)
    setParts(next)
    onChange(composeModule(next.brand, next.watt, next.count))
  }

  function keepCurrent() {
    setTouched(false)
    setParts(guessModule(originalRef.current))
    onChange(originalRef.current)
  }

  const invalid = Boolean(error)
  const invalidClass = invalid ? 'border-red-400 focus:border-red-500' : ''

  return (
    <div>
      <div className="flex flex-wrap items-end gap-x-4 gap-y-2">
        <div className="grid min-w-[16rem] flex-1 grid-cols-1 gap-2 sm:grid-cols-3">
          <div>
            <label className="mb-1 block text-[11px] font-semibold text-ink-muted">Brand</label>
            <select
              required={fieldsRequired}
              value={parts.brand}
              onChange={(e) => update({ brand: e.target.value })}
              aria-invalid={invalid}
              className={invalidClass}
            >
              <option value="">Select brand</option>
              {MODULE_BRANDS.map((brand) => (
                <option key={brand} value={brand}>
                  {brand}
                </option>
              ))}
            </select>
          </div>
          <div>
            <label className="mb-1 block text-[11px] font-semibold text-ink-muted">Panel (Wp)</label>
            <div className="relative">
              <select
                required={fieldsRequired}
                value={parts.watt}
                onChange={(e) => update({ watt: e.target.value })}
                aria-invalid={invalid}
                className={invalidClass}
              >
                <option value="">Select panel</option>
                {MODULE_WATTAGES.map((watt) => (
                  <option key={watt} value={String(watt)}>
                    {watt}
                  </option>
                ))}
              </select>
              {parts.watt && (
                <span className="pointer-events-none absolute right-9 top-1/2 -translate-y-1/2 text-xs font-bold text-ink-muted">
                  Wp
                </span>
              )}
            </div>
          </div>
          <div>
            <label className="mb-1 block text-[11px] font-semibold text-ink-muted">No. of panels</label>
            <input
              type="number"
              inputMode="numeric"
              min="1"
              max={MAX_MODULE_COUNT}
              step="1"
              required={fieldsRequired}
              placeholder="e.g. 8"
              value={parts.count}
              onChange={(e) => update({ count: e.target.value })}
              aria-invalid={invalid}
              className={invalidClass}
            />
          </div>
        </div>

        <div className="min-w-[9rem] pb-2.5 text-sm font-semibold text-ink">
          {value || <span className="font-normal text-ink-soft">—</span>}
        </div>
      </div>

      {keepingLegacy && (
        <p className="mt-1 text-xs text-ink-soft">
          Saved earlier as free text. Leave as it is to keep it, or choose new values to replace it.
        </p>
      )}
      {wasLegacy && touched && (
        <button
          type="button"
          onClick={keepCurrent}
          className="mt-1 text-xs font-semibold text-ink-muted hover:underline"
        >
          Keep current: {originalRef.current}
        </button>
      )}
      {error && <p className="mt-1 text-xs font-medium text-red-600">{error}</p>}
    </div>
  )
}
