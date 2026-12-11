import type { JSX } from 'react'
import { useId } from 'react'
import { AnimatePresence, motion } from 'framer-motion'
import type { AsciiFontOption } from '../lib/asciiFonts'
import type { LyricCase } from '../lib/lyrics'
import { LYRIC_DENSITY_MAX, LYRIC_DENSITY_MIN } from '../lib/lyricSplat'
import type { LyricFlip } from '../lib/visualizer'

const MIN_DENSITY = Math.round(LYRIC_DENSITY_MIN * 100)
const MAX_DENSITY = Math.round(LYRIC_DENSITY_MAX * 100)

export type LyricsCardProps = {
  isExpanded: boolean
  onToggleExpanded: () => void
  enabled: boolean
  onToggleEnabled: (next: boolean) => void
  density: number
  onDensity: (percent: number) => void
  onResetDensity: () => void
  flip: LyricFlip
  onFlip: (mode: LyricFlip) => void
  letterCase: LyricCase
  onLetterCase: (mode: LyricCase) => void
  fontId: string
  fontOptions: AsciiFontOption[]
  onFont: (id: string) => void
  statusLine: string
  currentLine: string
  lineProgress: number
}

export function LyricsCard({
  isExpanded,
  onToggleExpanded,
  enabled,
  onToggleEnabled,
  density,
  onDensity,
  onResetDensity,
  flip,
  onFlip,
  letterCase,
  onLetterCase,
  fontId,
  fontOptions,
  onFont,
  statusLine,
  currentLine,
  lineProgress,
}: LyricsCardProps): JSX.Element {
  // A STABLE id, not `useId()`: `aria-controls` points at the animated container, and
  // framer-motion unmounts it when the section closes. A generated id changes with the
  // tree position, so `aria-controls` would point at a missing element.
  const contentId = 'lyric-settings-content'
  const densityId = useId()
  const progress = currentLine && Number.isFinite(lineProgress)
    ? Math.max(0, Math.min(1, lineProgress)) * 100
    : 0

  function handleDensityChange(value: number) {
    if (Number.isFinite(value)) {
      onDensity(Math.max(MIN_DENSITY, Math.min(MAX_DENSITY, Math.round(value))))
    }
  }

  return (
    <div className="lyric-settings">
      <div className="menu-head">
        <h3>
          <button
            type="button"
            className="lyric-disclosure"
            aria-expanded={isExpanded}
            aria-controls={contentId}
            onClick={onToggleExpanded}
          >
            Lyrics
          </button>
        </h3>
        <div className="menu-actions">
          <button
            type="button"
            className="reset-btn"
            onClick={onResetDensity}
          >
            Reset
          </button>
          <button
            type="button"
            className={enabled ? '' : 'off-btn'}
            onClick={() => onToggleEnabled(!enabled)}
          >
            {enabled ? 'On' : 'Off'}
          </button>
        </div>
      </div>

      <div id={contentId} inert={!isExpanded}>
        <AnimatePresence>
          {isExpanded && (
            <motion.div
              className="menu-content"
              initial={{ height: 0, opacity: 0 }}
              animate={{ height: 'auto', opacity: 1 }}
              exit={{ height: 0, opacity: 0 }}
              transition={{ duration: 0.2, ease: 'easeOut' }}
            >
              <div className="lyric-density">
                <div className="label-header">
                  <label htmlFor={densityId}>Lyric Density</label>
                  <div className="lyric-density-value">
                    <input
                      type="number"
                      className="param-input"
                      aria-label="Lyric Density (percent)"
                      min={MIN_DENSITY}
                      max={MAX_DENSITY}
                      step={1}
                      value={Math.round(density)}
                      onChange={(event) => handleDensityChange(event.target.valueAsNumber)}
                    />
                    <span aria-hidden="true">%</span>
                  </div>
                </div>
                <input
                  id={densityId}
                  type="range"
                  min={MIN_DENSITY}
                  max={MAX_DENSITY}
                  step={1}
                  value={Math.round(density)}
                  onChange={(event) => handleDensityChange(event.target.valueAsNumber)}
                />
              </div>

              <label>
                Sweep Order
                <select
                  value={flip}
                  onChange={(event) => onFlip(event.target.value as LyricFlip)}
                >
                  <option value="off">Off (read L→R)</option>
                  <option value="cells">Lyric order (reversed)</option>
                  <option value="all">Whole grid (mirrored)</option>
                  <option value="instant">Instant (no sweep)</option>
                </select>
              </label>

              <label>
                Letter Case
                <select
                  value={letterCase}
                  onChange={(event) => onLetterCase(event.target.value as LyricCase)}
                >
                  <option value="normal">Normal (as written)</option>
                  <option value="upper">ALL CAPS</option>
                </select>
              </label>

              <label>
                ASCII Font
                <select value={fontId} onChange={(event) => onFont(event.target.value)}>
                  {fontOptions.map((option) => (
                    <option key={option.id} value={option.id} style={{ fontFamily: option.cssFamily }}>
                      {option.label}
                    </option>
                  ))}
                </select>
              </label>
              <p className="lyric-card-note">This font also styles the background characters and song-name card.</p>

              <p className="lyric-status" aria-live="polite">{statusLine}</p>
              <div className="lyric-line">
                <p className="lyric-line-text" title={currentLine || undefined}>
                  {currentLine || <span className="lyric-card-note">No current lyric</span>}
                </p>
                <div
                  className="lyric-bar"
                  role="progressbar"
                  aria-label="Current lyric progress"
                  aria-valuenow={Math.round(progress)}
                >
                  <div className="lyric-bar-fill" style={{ width: `${progress}%` }} />
                </div>
              </div>
            </motion.div>
          )}
        </AnimatePresence>
      </div>
    </div>
  )
}
