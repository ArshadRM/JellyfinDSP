import React, { useCallback, useEffect, useRef } from "react";

/** Slider positions are quantized to 1/1000 of the track. */
const POSITIONS = 1000;

interface RangeSliderProps {
  min: number;
  max: number;
  minVal: number;
  maxVal: number;
  onChange: (vals: { min: number; max: number }) => void;
  label: string;
  /**
   * `log` maps the track by RATIO instead of by hertz: value = min * (max/min)^position.
   * The inverse of a logarithm is an exponential, so equal thumb travel is equal musical
   * distance. A linear 1-25000 Hz track puts 110 Hz at 0.4% of the bar — the whole band the
   * app ships with sits under the thumb's first step, and the 24 kHz above it is the rest of
   * the bar. Frequency is a ratio quantity, so the frequency sliders use it.
   */
  scale?: "linear" | "log";
}

/** Round to something a number box can show: tenths of a Hz at the bottom, whole Hz above. */
function quantize(value: number): number {
  return value < 10 ? Math.round(value * 10) / 10 : Math.round(value);
}

export const RangeSlider: React.FC<RangeSliderProps> = ({
  min,
  max,
  minVal,
  maxVal,
  onChange,
  label,
  scale = "linear",
}) => {
  const minValRef = useRef(minVal);
  const maxValRef = useRef(maxVal);
  const range = useRef<HTMLDivElement>(null);

  const logScale = scale === "log";
  // A log track needs a positive floor: log(0) is -infinity, and 0 Hz is not a filter.
  const floor = logScale ? Math.max(min, 1e-3) : min;
  const logSpan = logScale ? Math.log(Math.max(max, floor * 1.0001) / floor) : 1;

  // Value -> track position, and position -> value: the two halves of the same mapping.
  const getPercent = useCallback(
    (value: number) => {
      if (logScale) {
        const ratio = Math.log(Math.max(value, floor) / floor) / logSpan;
        return Math.round(ratio * 100);
      }
      return Math.round(((value - min) / (max - min)) * 100);
    },
    [logScale, floor, logSpan, min, max]
  );

  const toPosition = useCallback(
    (value: number) => {
      if (!logScale) {
        return Math.round(value);
      }
      const ratio = Math.log(Math.max(value, floor) / floor) / logSpan;
      return Math.round(ratio * POSITIONS);
    },
    [logScale, floor, logSpan]
  );

  const fromPosition = useCallback(
    (position: number) => {
      if (!logScale) {
        return position;
      }
      return quantize(floor * Math.exp((position / POSITIONS) * logSpan));
    },
    [logScale, floor, logSpan]
  );

  // Set width of the range to decrease from the left side
  useEffect(() => {
    const minPercent = getPercent(minVal);
    const maxPercent = getPercent(maxValRef.current);

    if (range.current) {
      range.current.style.left = `${minPercent}%`;
      range.current.style.width = `${maxPercent - minPercent}%`;
    }
  }, [minVal, getPercent]);

  // Set width of the range to decrease from the right side
  useEffect(() => {
    const minPercent = getPercent(minValRef.current);
    const maxPercent = getPercent(maxVal);

    if (range.current) {
      range.current.style.width = `${maxPercent - minPercent}%`;
    }
  }, [maxVal, getPercent]);

  // On a log track the thumbs collide at the END of the ratio, not 100 Hz from the top.
  const leftThumbOnTop = logScale ? toPosition(minVal) > POSITIONS - 50 : minVal > max - 100;

  return (
    <div className="range-slider-container">
      <div className="range-slider-header">
        <span className="range-slider-label">{label}</span>
        <div className="range-slider-values">
          <input
            type="number"
            className="param-input"
            min={min}
            max={max}
            step={logScale ? 0.1 : 1}
            value={Math.round(minVal)}
            onChange={(event) => {
              const raw = Number(event.target.value)
              const value = Math.max(min, Math.min(maxVal - 1, raw))
              onChange({ min: value, max: maxVal })
              minValRef.current = value
            }}
          />
          <span className="range-separator">—</span>
          <input
            type="number"
            className="param-input"
            min={min}
            max={max}
            step={logScale ? 0.1 : 1}
            value={Math.round(maxVal)}
            onChange={(event) => {
              const raw = Number(event.target.value)
              const value = Math.min(max, Math.max(minVal + 1, raw))
              onChange({ min: minVal, max: value })
              maxValRef.current = value
            }}
          />
        </div>
      </div>

      <div className="range-slider-wrap">
        <input
          type="range"
          min={logScale ? 0 : min}
          max={logScale ? POSITIONS : max}
          value={toPosition(minVal)}
          onChange={(event) => {
            const next = fromPosition(Number(event.target.value));
            const value = Math.min(next, Math.max(min, maxVal - 1));
            onChange({ min: value, max: maxVal });
            minValRef.current = value;
          }}
          className="thumb thumb--left"
          style={{ zIndex: leftThumbOnTop ? "5" : undefined }}
        />
        <input
          type="range"
          min={logScale ? 0 : min}
          max={logScale ? POSITIONS : max}
          value={toPosition(maxVal)}
          onChange={(event) => {
            const next = fromPosition(Number(event.target.value));
            const value = Math.max(next, Math.min(max, minVal + 1));
            onChange({ min: minVal, max: value });
            maxValRef.current = value;
          }}
          className="thumb thumb--right"
        />

        <div className="slider">
          <div className="slider__track" />
          <div ref={range} className="slider__range" />
        </div>
      </div>
    </div>
  );
};
