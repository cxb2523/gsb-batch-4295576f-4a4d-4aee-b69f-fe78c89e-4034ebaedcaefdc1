import { useAircraftStore } from '../store/useAircraftStore.ts';
import {
  ABSOLUTE_CL_SCALE_MAX,
  ribbonLegendGradient,
  STALL_COLOR,
} from './liftRibbonGeometry.ts';

const STALL_CSS = `rgb(${Math.round(STALL_COLOR[0] * 255)}, ${Math.round(
  STALL_COLOR[1] * 255,
)}, ${Math.round(STALL_COLOR[2] * 255)})`;

/**
 * Lift Ribbon color legend + absolute/ratio scale toggle.
 * The gradient, tick labels, stall swatch, and the 3D ribbon all read the same
 * `ribbonColorMode` store value, so switching scales updates them together.
 */
export function LiftRibbonLegend() {
  const colorMode = useAircraftStore((s) => s.ribbonColorMode);
  const setColorMode = useAircraftStore((s) => s.setRibbonColorMode);
  const clMaxSection = useAircraftStore((s) => s.config.cl_max_section);
  const maxSectionCl = useAircraftStore((s) => s.output.max_section_cl);
  const hasStall = maxSectionCl > clMaxSection;

  const isRatio = colorMode === 'ratio';

  return (
    <div className="pointer-events-auto w-52 rounded-lg border border-slate-700/80 bg-slate-900/85 p-2 text-[11px] text-slate-200 shadow-lg backdrop-blur-md">
      <div className="mb-1.5 flex items-center justify-between gap-2">
        <span className="font-semibold tracking-wide">Ribbon Scale</span>
        <button
          type="button"
          onClick={() => setColorMode(isRatio ? 'absolute' : 'ratio')}
          className="cursor-pointer rounded bg-slate-800 px-1.5 py-0.5 text-[10px] font-medium text-cyan-300 ring-1 ring-slate-600/70 transition hover:bg-slate-700"
          aria-pressed={!isRatio}
          title="Toggle between normalized and absolute section lift color scale"
        >
          {isRatio ? 'c_l / c_l,max' : 'Absolute c_l'}
        </button>
      </div>

      <div
        className="h-2.5 w-full rounded-sm ring-1 ring-black/40"
        style={{ background: ribbonLegendGradient(colorMode) }}
      />
      <div className="mt-1 flex justify-between text-[10px] text-slate-400">
        {isRatio ? (
          <>
            <span>0</span>
            <span>0.4</span>
            <span>0.72</span>
            <span>1.0</span>
          </>
        ) : (
          <>
            <span>0</span>
            <span>{(ABSOLUTE_CL_SCALE_MAX * 0.35).toFixed(2)}</span>
            <span>{(ABSOLUTE_CL_SCALE_MAX * 0.7).toFixed(2)}</span>
            <span>{ABSOLUTE_CL_SCALE_MAX.toFixed(1)}</span>
          </>
        )}
      </div>

      <div className="mt-2 flex items-center justify-between gap-2 border-t border-slate-700/70 pt-1.5">
        <span className="flex items-center gap-1.5">
          <span
            className="inline-block h-2.5 w-2.5 rounded-sm ring-1 ring-black/40"
            style={{ backgroundColor: STALL_CSS }}
          />
          Stall&nbsp;c_l ≥ c_l,max
        </span>
        <span
          className={`font-mono text-[10px] ${
            hasStall ? 'font-semibold text-red-400' : 'text-slate-500'
          }`}
        >
          {hasStall ? 'OVER LIMIT' : 'within limit'}
        </span>
      </div>
    </div>
  );
}
