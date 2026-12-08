import { JSX, CSSProperties } from 'react'
import './GridJoint.css'

export type GridJointType = 'cross' | 't-up' | 't-down' | 't-left' | 't-right'

interface GridJointProps {
  type?: GridJointType
  style?: CSSProperties
  className?: string
  size?: number
}

/**
 * Exact 1px Architectural Blueprint Intersection Marker (+ / ┴ / ┬ / ├ / ┤)
 * Center-aligned on border line intersections via translate(-50%, -50%).
 */
export function GridJoint({
  type = 'cross',
  style,
  className = '',
  size = 13
}: GridJointProps): JSX.Element {
  const half = size / 2

  return (
    <svg
      className={`m-grid-joint ${className}`}
      width={size}
      height={size}
      viewBox={`0 0 ${size} ${size}`}
      style={style}
      aria-hidden="true"
    >
      {/* Horizontal line */}
      {type === 'cross' || type === 't-up' || type === 't-down' ? (
        <line x1="0" y1={half} x2={size} y2={half} stroke="currentColor" strokeWidth="1" />
      ) : type === 't-right' ? (
        <line x1={half} y1={half} x2={size} y2={half} stroke="currentColor" strokeWidth="1" />
      ) : (
        <line x1="0" y1={half} x2={half} y2={half} stroke="currentColor" strokeWidth="1" />
      )}

      {/* Vertical line */}
      {type === 'cross' || type === 't-left' || type === 't-right' ? (
        <line x1={half} y1="0" x2={half} y2={size} stroke="currentColor" strokeWidth="1" />
      ) : type === 't-up' ? (
        <line x1={half} y1="0" x2={half} y2={half} stroke="currentColor" strokeWidth="1" />
      ) : (
        <line x1={half} y1={half} x2={half} y2={size} stroke="currentColor" strokeWidth="1" />
      )}
    </svg>
  )
}
