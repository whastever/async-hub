import { Resvg } from "@resvg/resvg-js";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";

// 标题栏、关于页和系统资源使用同一份矢量图，启动图标另加浅色圆角底板。
const mark = readFileSync(
  new URL("../apps/desktop/src/renderer/shared/orbit.svg", import.meta.url),
  "utf8",
);
const logo = `<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024" viewBox="-18 -18 136 136">
  <defs>
    <linearGradient id="surface" x2=".25" y2="1">
      <stop stop-color="#fff"/>
      <stop offset=".6" stop-color="#f5f7ff"/>
      <stop offset="1" stop-color="#e1e6ff"/>
    </linearGradient>
  </defs>
  <rect x="-6" y="-6" width="112" height="112" rx="25" fill="url(#surface)" stroke="#dce1fa" stroke-width=".4"/>
  <g transform="translate(6 7) scale(.88)">${mark}</g>
</svg>`;
// macOS 按透明度给托盘着色。只替换渐变色，保留镂空蒙版。
const tray = `<svg xmlns="http://www.w3.org/2000/svg" width="36" height="36" viewBox="0 0 100 100">
  ${mark.replace(/stop-color="#[0-9a-f]{6}"/gi, 'stop-color="black"')}
</svg>`;
for (const dir of ["resources", "out/main"]) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(dir + "/icon.png", new Resvg(logo).render().asPng());
  writeFileSync(dir + "/trayTemplate.png", new Resvg(tray).render().asPng());
}
