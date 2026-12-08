import { JSX } from 'react'
import './TacticalSwitchNav.css'

export interface TacticalNavItem<T extends string = string> {
  id: T
  num: string
  label: string
  count?: number
  pulse?: boolean
}

interface TacticalSwitchNavProps<T extends string = string> {
  items: TacticalNavItem<T>[]
  activeId: T
  onSelect: (id: T) => void
}

/**
 * Pixel-accurate Marathon Tactical Switch Navigation
 * Reproduces the exact hardware switch silhouette:
 * - Top-left 45° chamfer + detached corner right-triangle
 * - Top-edge 45° stepped shoulder recess
 * - 4 slanted parallelogram teeth + right horizontal bar in the recess
 * - Bottom-right 45° chamfer
 * - Skewed 3-segment progress bar + 3 circular status LEDs
 */
export function TacticalSwitchNav<T extends string = string>({
  items,
  activeId,
  onSelect
}: TacticalSwitchNavProps<T>): JSX.Element {
  return (
    <nav className="tact-nav" aria-label="Primary sections">
      {items.map((item) => {
        const isActive = item.id === activeId
        return (
          <button
            key={item.id}
            type="button"
            className={`tact-switch ${isActive ? 'active' : ''}`}
            onClick={() => onSelect(item.id)}
            aria-current={isActive ? 'page' : undefined}
          >
            {/* Exact vector silhouette shell */}
            <svg
              className="tact-switch-svg"
              viewBox="0 0 160 60"
              preserveAspectRatio="none"
              aria-hidden="true"
            >
              {/* Detached top-left corner right-triangle */}
              <polygon className="tact-tri" points="0,0 10.5,0 0,10.5" />

              {/* Top-right recess: 4 slanted parallelogram teeth + horizontal tail bar */}
              <polygon className="tact-tooth" points="92,0.5 97,0.5 101.8,5.4 96.8,5.4" />
              <polygon className="tact-tooth" points="101,0.5 106,0.5 110.8,5.4 105.8,5.4" />
              <polygon className="tact-tooth" points="110,0.5 115,0.5 119.8,5.4 114.8,5.4" />
              <polygon className="tact-tooth" points="119,0.5 124,0.5 128.8,5.4 123.8,5.4" />
              <polygon className="tact-tooth" points="128,0.5 159.5,0.5 159.5,5.4 132.8,5.4" />

              {/* Main stepped-shoulder chamfered body */}
              <polygon
                className="tact-body"
                points="14.5,0.8 86,0.8 94.2,9 159.2,9 159.2,49 149,59.2 0.8,59.2 0.8,14.5"
              />
            </svg>

            {/* Content overlay */}
            <div className="tact-content">
              <div className="tact-top">
                <span className="tact-num">{item.num}</span>
                <svg className="tact-chevron" viewBox="0 0 8 12" aria-hidden="true">
                  <polyline
                    points="1.5,1.5 6.5,6 1.5,10.5"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.5"
                    strokeLinecap="square"
                  />
                </svg>
              </div>

              <div className="tact-mid">
                <span className="tact-label">{item.label}</span>
                {!!item.count && item.count > 0 && (
                  <span className="tact-count">{item.count}</span>
                )}
              </div>

              <div className="tact-bottom">
                <div className="tact-segs" aria-hidden="true">
                  <span className="tact-seg s1" />
                  <span className="tact-seg s2" />
                  <span className="tact-seg s3" />
                </div>
                <div className="tact-leds" aria-hidden="true">
                  <span className={`tact-led l1 ${item.pulse ? 'pulsing' : ''}`} />
                  <span className={`tact-led l2 ${item.pulse ? 'pulsing' : ''}`} />
                  <span className="tact-led l3" />
                </div>
              </div>
            </div>
          </button>
        )
      })}
    </nav>
  )
}
