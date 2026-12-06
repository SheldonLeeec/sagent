import type { CSSProperties } from 'react'

/** 头像可以是 emoji、首字母，也可以是上传的图片（data: 或 http 地址）。 */
export function RoleAvatar({ value, name, size = 22, style }: {
  value?: string
  name: string
  size?: number
  style?: CSSProperties
}) {
  const source = value || name.slice(0, 1)
  const isImage = /^(data:image|https?:)/.test(source)
  return (
    <span className="role-avatar" style={{ width: size, height: size, fontSize: Math.round(size * 0.55), ...style }}>
      {isImage ? <img src={source} alt={name} /> : source}
    </span>
  )
}
