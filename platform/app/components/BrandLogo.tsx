'use client';

// Weacon 品牌 logo —— 单一事实来源
// ===========================================================================
// 平台所有「品牌 logo mark」点位（侧导航顶部、登录页）都渲染这个组件，避免各处
// 各自拼 <img>。资源是白色图标 + 不透明黑底的方形 SVG（public/logo.svg），
// 故统一裹成**黑底圆角徽标**：深浅两套主题下都呈现同一枚黑色徽标（贴合近黑极简风）。
//
// 注意 basePath：<img src> 不会被 Next 自动补 basePath（只有 <Link>/next/image/
// 导入资源才会），public 静态资源用字面量路径必须走 withBase() 手动拼。见 app/lib/basePath.ts。
// ===========================================================================

import { withBase } from '../lib/basePath';
import { radius } from '@/theme/tokens';

interface BrandLogoProps {
  /** 徽标边长（px）。 */
  size?: number;
  /** 圆角（px）。默认按 size 取一个协调值。 */
  borderRadius?: number;
}

export function BrandLogo({ size = 28, borderRadius }: BrandLogoProps) {
  const r = borderRadius ?? Math.max(radius.sm, Math.round(size * 0.24));
  return (
    <img
      src={withBase('/logo.svg')}
      alt="Weacon"
      width={size}
      height={size}
      style={{
        width: size,
        height: size,
        borderRadius: r,
        display: 'block',
        flexShrink: 0,
        // 资源自带黑底，这里只负责圆角裁切。
        objectFit: 'cover',
      }}
    />
  );
}
