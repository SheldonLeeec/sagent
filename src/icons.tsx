import type { SVGProps } from 'react'

type IconProps = SVGProps<SVGSVGElement> & { size?: number }

const base = ({ size = 15, ...rest }: IconProps) => ({
  width: size, height: size, viewBox: '0 0 24 24', fill: 'none',
  stroke: 'currentColor', strokeWidth: 1.7, strokeLinecap: 'round' as const,
  strokeLinejoin: 'round' as const, ...rest,
})

export const Plus = (p: IconProps) => <svg {...base(p)}><path d="M12 5v14M5 12h14" /></svg>
export const ImageIcon = (p: IconProps) => <svg {...base(p)}><rect x="3" y="4" width="18" height="16" rx="2.5" /><circle cx="8.5" cy="9.5" r="1.6" /><path d="m4 17 5-5 4 4 3-3 4 4" /></svg>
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
export const ChatPlus = (p: IconProps) => <svg {...base(p)}><path d="M21 11.5a7.5 7.5 0 0 1-10.8 6.7L5 20l1.4-4.3A7.5 7.5 0 1 1 21 11.5Z" /><path d="M12 8.5v6M9 11.5h6" /></svg>
export const Pin = (p: IconProps) => <svg {...base(p)}><path d="M9 4h6l-1 5 3 3v2H7v-2l3-3-1-5Z" /><path d="M12 14v6" /></svg>
export const Share = (p: IconProps) => <svg {...base(p)}><circle cx="6" cy="12" r="2.5" /><circle cx="18" cy="6" r="2.5" /><circle cx="18" cy="18" r="2.5" /><path d="m8.2 10.8 7.6-3.6M8.2 13.2l7.6 3.6" /></svg>
export const Archive = (p: IconProps) => <svg {...base(p)}><rect x="3" y="4" width="18" height="5" rx="1.5" /><path d="M5 9v10h14V9M10 13h4" /></svg>
export const Layers = (p: IconProps) => <svg {...base(p)}><path d="m12 4 8 4.5-8 4.5L4 8.5 12 4Z" /><path d="m4 13 8 4.5 8-4.5" /></svg>
export const ListChecks = (p: IconProps) => <svg {...base(p)}><path d="M4 6h10M4 12h10M4 18h7" /><path d="m16 5 2 2 3-3M16 11l2 2 3-3" /></svg>
export const Link = (p: IconProps) => <svg {...base(p)}><path d="M10 13a4 4 0 0 0 5.7 0l2.3-2.3a4 4 0 0 0-5.7-5.7L11 6.3" /><path d="M14 11a4 4 0 0 0-5.7 0L6 13.3a4 4 0 0 0 5.7 5.7l1.3-1.3" /></svg>
export const Scissors = (p: IconProps) => <svg {...base(p)}><circle cx="6" cy="6" r="2.5" /><circle cx="6" cy="18" r="2.5" /><path d="M8 8l11 8M8 16 19 8" /></svg>
export const Puzzle = (p: IconProps) => <svg {...base(p)}><path d="M10 4h4v2a2 2 0 1 0 4 0h2v4h-2a2 2 0 1 0 0 4h2v4h-4v-2a2 2 0 1 0-4 0v2H6v-4h2a2 2 0 1 0 0-4H6V6h4V4Z" /></svg>
export const Graduation = (p: IconProps) => <svg {...base(p)}><path d="M4 8l8-3 8 3-8 3-8-3Z" /><path d="M7 10v4c0 1.7 2.2 3 5 3s5-1.3 5-3v-4" /></svg>
export const Wand = (p: IconProps) => <svg {...base(p)}><path d="M5 19 16 8" /><path d="M14 4v3M18 8h-3M17.5 5.5 15.5 7.5M19 12l1.5 1.5" /></svg>
export const ArrowLeft = (p: IconProps) => <svg {...base(p)}><path d="M15 5l-7 7 7 7" /></svg>
export const X = (p: IconProps) => <svg {...base(p)}><path d="M6 6l12 12M18 6 6 18" /></svg>
export const Play = (p: IconProps) => <svg {...base(p)}><path d="M8 5.5v13l10-6.5-10-6.5Z" fill="currentColor" stroke="none" /></svg>
export const Flag = (p: IconProps) => <svg {...base(p)}><path d="M6 3v18" /><path d="M6 4.5h10l-2 3.5 2 3.5H6" /></svg>
export const Crown = (p: IconProps) => <svg {...base(p)}><path d="M4 17h16l1-9-5 3-4-6-4 6-5-3 1 9Z" /><path d="M5 20h14" /></svg>
export const Gift = (p: IconProps) => <svg {...base(p)}><rect x="3.5" y="8.5" width="17" height="4" rx="1" /><path d="M5 12.5V19a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-6.5M12 8.5V20" /><path d="M12 8.5C12 6 10.8 4.5 9 4.5a2 2 0 0 0 0 4M12 8.5c0-2.5 1.2-4 3-4a2 2 0 0 1 0 4" /></svg>
export const Trend = (p: IconProps) => <svg {...base(p)}><path d="M4 17l5-5 4 3 7-8" /><path d="M15 7h5v5" /></svg>
export const Brain = (p: IconProps) => <svg {...base(p)}><path d="M9 5.5A3 3 0 0 0 6 8a3 3 0 0 0-1 5.5A3 3 0 0 0 9 18.5V5.5Z" /><path d="M15 5.5A3 3 0 0 1 18 8a3 3 0 0 1 1 5.5A3 3 0 0 1 15 18.5V5.5Z" /><path d="M9 10h6M9 14h6" /></svg>
export const Comment = (p: IconProps) => <svg {...base(p)}><path d="M20 12a7 7 0 0 1-7 7H8l-4 2 1-4.2A7 7 0 1 1 20 12Z" /><path d="M9 11h7M9 14.5h4" /></svg>
export const LogOut = (p: IconProps) => <svg {...base(p)}><path d="M14 4h4a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2h-4" /><path d="M10 8 6 12l4 4M6 12h9" /></svg>
export const Bell = (p: IconProps) => <svg {...base(p)}><path d="M6 10a6 6 0 1 1 12 0c0 3 .6 4.5 1.5 5.5H4.5C5.4 14.5 6 13 6 10Z" /><path d="M10 19a2 2 0 0 0 4 0" /></svg>
export const SwitchUser = (p: IconProps) => <svg {...base(p)}><circle cx="9" cy="8" r="3" /><path d="M3.5 19a5.5 5.5 0 0 1 11 0" /><path d="M15 9h6M18.5 6.5 21 9l-2.5 2.5" /></svg>
export const Search = (p: IconProps) => <svg {...base(p)}><circle cx="11" cy="11" r="6.5" /><path d="m16 16 4 4" /></svg>
