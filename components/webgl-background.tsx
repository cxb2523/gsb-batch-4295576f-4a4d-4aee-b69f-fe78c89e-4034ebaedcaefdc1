"use client"

import type { CSSProperties } from "react"

import Iridescence from "./Iridescence"
import type { IridescenceProps } from "./Iridescence"

export interface WebglBackgroundProps extends Omit<IridescenceProps, "className" | "style"> {
  /** Extra classes for the full-screen positioning wrapper. */
  className?: string
  /** Inline styles for the full-screen positioning wrapper. */
  style?: CSSProperties
}

/**
 * Full-screen liquid-silver WebGL2 backdrop.
 *
 * Every visual parameter (color, brightness, contrast, detail, scale, speed
 * and the rest) is forwarded to the Iridescence renderer on every render, so
 * parent changes are applied on the next animation frame without recreating
 * the WebGL context or GPU resources.
 */
export function WebglBackground({
  className,
  style,
  color = [1, 1, 1],
  speed = 0.75,
  amplitude = 0.1,
  mouseReact = false,
  scale = 1.1,
  detail = 12,
  rotation = 0,
  warp = 0.8,
  hueShift = 0,
  saturation = 0,
  brightness = 0.55,
  contrast = 2.2,
  stir = 0.5,
  sheen = 0.3,
  clickSwirl = false,
  grain = 0,
  fade = 0,
  opacity = 1,
  resolution = 1,
  paused = false,
}: WebglBackgroundProps) {
  return (
    <div
      aria-hidden="true"
      className={className || "fixed inset-0 w-full h-full pointer-events-none z-0 overflow-hidden"}
      style={style}
    >
      <Iridescence
        color={color}
        speed={speed}
        amplitude={amplitude}
        mouseReact={mouseReact}
        scale={scale}
        detail={detail}
        rotation={rotation}
        warp={warp}
        hueShift={hueShift}
        saturation={saturation}
        brightness={brightness}
        contrast={contrast}
        stir={stir}
        sheen={sheen}
        clickSwirl={clickSwirl}
        grain={grain}
        fade={fade}
        opacity={opacity}
        resolution={resolution}
        paused={paused}
      />
    </div>
  )
}

export { WebglBackground as IridescenceBackground }
export default WebglBackground
