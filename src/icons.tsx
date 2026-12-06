import type { SVGProps } from 'react'

type IconProps = SVGProps<SVGSVGElement> & { size?: number }

const base = ({ size = 15, ...rest }: IconProps) => ({
  width: size, height: size, viewBox: '0 0 24 24', fill: 'none',
  stroke: 'currentColor', strokeWidth: 1.7, strokeLinecap: 'round' as const,
  strokeLinejoin: 'round' as const, ...rest,
})

export const Plus = (p: IconProps) => <svg {...base(p)}><path d="M12 5v14M5 12h14" /></svg>
export const Chat = (p: IconProps) => <svg {...base(p)}><path d="M21 12a8 8 0 1 1-3.2-6.4L21 4l-1 4.2A8 8 0 0 1 21 12Z" /><path d="M8 11h8M8 15h5" /></svg>
export const Folder = (p: IconProps) => <svg {...base(p)}><path d="M3 7.5A2 2 0 0 1 5 5.5h3.6l1.7 2H19a2 2 0 0 1 2 2V17a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z" /></svg>
export const Users = (p: IconProps) => <svg {...base(p)}><circle cx="9" cy="8" r="3" /><path d="M3.5 19a5.5 5.5 0 0 1 11 0" /><path d="M16 6.2a3 3 0 0 1 0 5.6M17.5 19a5.5 5.5 0 0 0-2-4.2" /></svg>
export const Settings = (p: IconProps) => <svg {...base(p)}><circle cx="12" cy="12" r="3" /><path d="M12 3v2M12 19v2M3 12h2M19 12h2M5.6 5.6l1.4 1.4M17 17l1.4 1.4M18.4 5.6 17 7M7 17l-1.4 1.4" /></svg>
export const Send = (p: IconProps) => <svg {...base(p)}><path d="M12 19V5M6 11l6-6 6 6" /></svg>
export const Stop = (p: IconProps) => <svg {...base(p)}><rect x="7" y="7" width="10" height="10" rx="2" fill="currentColor" stroke="none" /></svg>
export const Copy = (p: IconProps) => <svg {...base(p)}><rect x="9" y="9" width="11" height="11" rx="2" /><path d="M15 5.5A1.5 1.5 0 0 0 13.5 4H6a2 2 0 0 0-2 2v7.5A1.5 1.5 0 0 0 5.5 15" /></svg>
export const Refresh = (p: IconProps) => <svg {...base(p)}><path d="M20 12a8 8 0 1 1-2.3-5.6" /><path d="M20 4v4h-4" /></svg>
export const Pencil = (p: IconProps) => <svg {...base(p)}><path d="M4 20h4L19 9a2.1 2.1 0 0 0-3-3L5 17Z" /><path d="M14.5 6.5 17.5 9.5" /></svg>
export const Check = (p: IconProps) => <svg {...base(p)}><path d="m5 13 4 4L19 7" /></svg>
export const Chevron = (p: IconProps) => <svg {...base(p)}><path d="m9 6 6 6-6 6" /></svg>
export const More = (p: IconProps) => <svg {...base(p)}><circle cx="6" cy="12" r="1.4" fill="currentColor" stroke="none" /><circle cx="12" cy="12" r="1.4" fill="currentColor" stroke="none" /><circle cx="18" cy="12" r="1.4" fill="currentColor" stroke="none" /></svg>
export const Shield = (p: IconProps) => <svg {...base(p)}><path d="M12 3.5 19 6v5.5c0 4.2-3 7.4-7 9-4-1.6-7-4.8-7-9V6Z" /><path d="m9 12 2 2 4-4" /></svg>
export const Cpu = (p: IconProps) => <svg {...base(p)}><rect x="7" y="7" width="10" height="10" rx="2" /><path d="M10 3v2M14 3v2M10 19v2M14 19v2M3 10h2M3 14h2M19 10h2M19 14h2" /></svg>
export const Trash = (p: IconProps) => <svg {...base(p)}><path d="M4 7h16M9 7V5h6v2M6 7l1 13h10l1-13" /></svg>
export const Download = (p: IconProps) => <svg {...base(p)}><path d="M12 4v10M8 10l4 4 4-4M5 20h14" /></svg>
export const Panel = (p: IconProps) => <svg {...base(p)}><rect x="3" y="4" width="18" height="16" rx="2" /><path d="M15 4v16" /></svg>
export const Spark = (p: IconProps) => <svg {...base(p)}><path d="M12 4v5M12 15v5M4 12h5M15 12h5M6.5 6.5 9 9M15 15l2.5 2.5M17.5 6.5 15 9M9 15l-2.5 2.5" /></svg>
export const Clock = (p: IconProps) => <svg {...base(p)}><circle cx="12" cy="12" r="8" /><path d="M12 8v4l3 2" /></svg>
export const Flow = (p: IconProps) => <svg {...base(p)}><rect x="3" y="4" width="6" height="5" rx="1.5" /><rect x="15" y="15" width="6" height="5" rx="1.5" /><path d="M9 6.5h3a3 3 0 0 1 3 3v5.5" /></svg>
