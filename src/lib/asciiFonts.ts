export type AsciiFontOption = { id: string; label: string; cssFamily: string }

export const ASCII_FONT_DEFAULT_ID = 'mono'

export const ASCII_FONT_OPTIONS: AsciiFontOption[] = [
  { id: ASCII_FONT_DEFAULT_ID, label: 'System monospace', cssFamily: 'monospace' },
  { id: 'menlo', label: 'Menlo', cssFamily: '"Menlo"' },
  { id: 'monaco', label: 'Monaco', cssFamily: '"Monaco"' },
  { id: 'consolas', label: 'Consolas', cssFamily: '"Consolas"' },
  { id: 'dejavu', label: 'DejaVu Sans Mono', cssFamily: '"DejaVu Sans Mono"' },
  { id: 'liberation', label: 'Liberation Mono', cssFamily: '"Liberation Mono"' },
  { id: 'noto', label: 'Noto Sans Mono', cssFamily: '"Noto Sans Mono"' },
  { id: 'courier', label: 'Courier New', cssFamily: '"Courier New"' },
  { id: 'jetbrains', label: 'JetBrains Mono', cssFamily: '"JetBrains Mono"' },
  { id: 'fira', label: 'Fira Mono', cssFamily: '"Fira Mono"' },
  { id: 'sourcecode', label: 'Source Code Pro', cssFamily: '"Source Code Pro"' },
  { id: 'robotomono', label: 'Roboto Mono', cssFamily: '"Roboto Mono"' },
  { id: 'inconsolata', label: 'Inconsolata', cssFamily: '"Inconsolata"' },
  { id: 'plex', label: 'IBM Plex Mono', cssFamily: '"IBM Plex Mono"' },
  { id: 'spacemono', label: 'Space Mono', cssFamily: '"Space Mono"' },
  { id: 'lucidaconsole', label: 'Lucida Console', cssFamily: '"Lucida Console"' },
  { id: 'anonymous', label: 'Anonymous Pro', cssFamily: '"Anonymous Pro"' },
]

const PROBES = ['0123456789ilwmiILWMI', 'abcdefghijklmnopqrstuvwxyz']

export function detectAsciiFonts(): AsciiFontOption[] {
  const fonts = typeof document === 'undefined' ? undefined : document.fonts
  const context = fonts && 'check' in fonts && typeof fonts.check === 'function'
    ? document.createElement('canvas').getContext('2d')
    : null

  if (!fonts || !context) {
    return ASCII_FONT_OPTIONS.filter((option) => option.id === ASCII_FONT_DEFAULT_ID)
  }

  const measure = (family: string): number[] => {
    context.font = `64px ${family}`
    return PROBES.map((probe) => context.measureText(probe).width)
  }

  const generic = measure('monospace')
  const bogus = measure('"NoSuchFontFamilyZzz9", monospace')

  const installed = (option: AsciiFontOption): boolean => {
    // A true check also occurs for generic or missing families. Require a width
    // distinct from both fallbacks on at least one probe. A real font with the
    // same widths as the bogus fallback is intentionally omitted too.
    if (!fonts.check(`12px ${option.cssFamily}`)) return false
    return measure(`${option.cssFamily}, monospace`).some((width, index) => (
      width !== generic[index] && width !== bogus[index]
    ))
  }

  return ASCII_FONT_OPTIONS.filter((option) => option.id === ASCII_FONT_DEFAULT_ID || installed(option))
}
