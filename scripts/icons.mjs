import { Resvg } from "@resvg/resvg-js";
import { mkdirSync, writeFileSync } from "node:fs";
// 沿用原型的折带字标，单色版供 macOS 状态栏按主题着色。
const mark =
  '<path d="M14 4q4-3 7 1l14 25H24L12 10Z" fill="#3644cf"/><path fill="#5065ff" d="M1 30 14 5q3-5 7 0l2.4 4.3Q20 6 18 11L9 30Z"/><path fill="#93a1ff" d="m13 30 4-8h10l-4 8Z"/>';
const logo =
  '<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024" viewBox="-6 -6 48 48"><rect x="-4" y="-4" rx="10" width="44" height="44" fill="#f3f6ff"/>' +
  mark +
  "</svg>";
const tray =
  '<svg xmlns="http://www.w3.org/2000/svg" width="36" height="36" viewBox="0 0 36 36">' +
  mark.replace(/#[a-f0-9]+/g, "#000") +
  "</svg>";
for (const dir of ["resources", "out/main"]) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(dir + "/icon.png", new Resvg(logo).render().asPng());
  writeFileSync(dir + "/trayTemplate.png", new Resvg(tray).render().asPng());
}
