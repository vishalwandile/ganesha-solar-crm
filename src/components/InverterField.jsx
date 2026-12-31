import { useRef, useState } from 'react'
import {
  INVERTER_BRANDS,
  MAX_INVERTER_KW,
  MIN_INVERTER_KW,
  composeInverter,
  guessInverter,
  parseInverter,
} from '../lib/inverter'

// Inverter brand + capacity (kW), saved as one text value.
// The text that is sent to the API is shown to the right of the controls.
//
// A value saved earlier as free text is kept exactly as it is until the user
// picks something new: the controls show straight away (pre-filled where the
// old text can be read) but nothing is sent unless they are changed.
export default function InverterField({ value, onChange, required = true, error = '' }) {
  const originalRef = useRef(value || '')
  const [wasLegacy] = useState(() => Boolean(value) && !parseInverter(value))
  const [touched, setTouched] = useState(false)
  const [parts, setParts] = useState(
    () => parseInverter(value) || (wasLegacy ? guessInverter(value) : { brand: '', kw: '' })
  )

  const keepingLegacy = wasLegacy && !touched
  const fieldsRequired = required && !keepingLegacy

  function update(patch) {
    const next = { ...parts, ...patch }
    setTouched(true)
    setParts(next)
    onChange(composeInverter(next.brand, next.kw))
  }

  function keepCurrent() {
    setTouched(false)
    setParts(guessInverter(originalRef.current))
    onChange(originalRef.current)
  }

  const invalid = Boolean(error)
  const invalidClass = invalid ? 'border-red-400 focus:border-red-500' : ''

  return (
    <div>
      <div className="flex flex-wrap items-end gap-x-4 gap-y-2">
        <div className="grid min-w-[14rem] flex-1 grid-cols-1 gap-2 sm:grid-cols-2">
          <div>
            <label className="mb-1 block text-[11px] font-semibold text-ink-muted">Inverter</label>
            <select
              required={fieldsRequired}
              value={parts.brand}
              onChange={(e) => update({ brand: e.target.value })}
              aria-invalid={invalid}
              className={invalidClass}
            >
              <option value="">Select inverter</option>
              {INVERTER_BRANDS.map((brand) => (
                <option key={brand} value={brand}>
                  {brand}
                </option>
              ))}
            </select>
          </div>
          <div>
            <label className="mb-1 block text-[11px] font-semibold text-ink-muted">Capacity</label>
            <div className="relative">
              <input
                type="number"
                inputMode="decimal"
                min={MIN_INVERTER_KW}
                max={MAX_INVERTER_KW}
                step="0.1"
                required={fieldsRequired}
                placeholder="e.g. 5"
                value={parts.kw}
                onChange={(e) => update({ kw: e.target.value })}
                aria-invalid={invalid}
                className={`!pr-12 [appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none ${invalidClass}`}
              />
              <span className="pointer-events-none absolute right-3.5 top-1/2 -translate-y-1/2 text-xs font-bold text-ink-muted">
                kW
              </span>
            </div>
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
