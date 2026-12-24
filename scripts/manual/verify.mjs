import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { shot } from "../manual-shots.mjs";

/** 单独开一个不含桌面预加载接口的隐藏页，验证用户双击本地文件的使用方式。 */
export async function checkReader({ app }) {
  const result = app.waitForEvent("window", { timeout: 8000 });
  const win = await app.evaluateHandle(
    ({ BrowserWindow }) =>
      new BrowserWindow({
        width: 1440,
        height: 940,
        useContentSize: true,
        show: false,
        focusable: false,
        webPreferences: {
          contextIsolation: true,
          sandbox: true,
          nodeIntegration: false,
        },
      }),
  );
  // 首次导航触发 Electron 页面事件，随后再装入要验证的离线文件。
  await win.evaluate((w) => w.loadURL("about:blank"));
  const p = await result;
  const errors = [];
  const requests = [];
  p.setDefaultTimeout(6000);
  p.on("pageerror", (e) => errors.push(e.message));
  p.on("console", (m) => {
    if (m.type() === "error") errors.push(m.text().slice(0, 200));
  });
  await p.route(/^https?:/, (route) => {
    requests.push(new URL(route.request().url()).origin);
    return route.abort();
  });
  /** 改变隐藏窗口可用宽度，等待布局与媒体查询生效。 */
  async function resize(width, height) {
    await win.evaluate(
      (w, [x, y]) => w.setContentSize(x, y, false),
      [width, height],
    );
    await p.waitForFunction((w) => innerWidth === w, width);
  }
  const version = JSON.parse(readFileSync("package.json", "utf8")).version;
  const normal = pathToFileURL(
    join(process.cwd(), "docs/operation manual/index.html"),
  ).href;
  const portable = pathToFileURL(
    join(
      process.cwd(),
      "test-results/operation-manual/Orbit-" + version + ".html",
    ),
  ).href;
  /** 检查所有章节没有把页面撑宽。表格和代码区自身允许横向滚动。 */
  async function fit() {
    const issues = await p.evaluate(() => {
      const issues = [];
      const root = document.documentElement;
      root.classList.remove("ready");
      for (const el of document.querySelectorAll("article")) {
        if (el.scrollWidth > el.clientWidth + 1)
          issues.push([el.id, el.scrollWidth, el.clientWidth]);
      }
      if (root.scrollWidth > innerWidth + 1)
        issues.push(["页面", root.scrollWidth, innerWidth]);
      root.classList.add("ready");
      return issues;
    });
    assert.deepEqual(issues, []);
  }
  /** 等待图片真正解码并将像素宽高与生成器记录的值对照。 */
  async function pictures(embedded) {
    const count = await p.evaluate(async (inline) => {
      const images = [...document.querySelectorAll(".figure img")];
      for (const img of images) {
        if (inline !== img.src.startsWith("data:image/png;base64,"))
          throw Error("图片来源与输出方式不符");
        img.loading = "eager";
        await img.decode();
        if (
          img.naturalWidth !== Number(img.getAttribute("width")) ||
          img.naturalHeight !== Number(img.getAttribute("height"))
        )
          throw Error(img.alt + " 图像尺寸不符");
      }
      return images.length;
    }, embedded);
    console.log(embedded ? "单文件" : "目录版", "图片解码", count);
    assert(count > 0);
  }
  try {
    await p.goto(normal);
    await p.waitForSelector("html.ready");
    assert(await win.evaluate((w) => !w.isVisible() && !w.isFocused()));
    assert(await p.evaluate(() => !window.hub && !window.require));
    assert.equal(await p.locator("article:visible").count(), 1);
    await fit();
    await shot(p, "reader-home");
    await p.getByRole("link", { name: "不接公司服务，体验一次编排" }).click();
    await p.waitForSelector('[id="02-example"][data-current]');
    await shot(p, "reader-example");
    await p.locator("article[data-current] .figure").first().click();
    await p.waitForSelector("#viewer[open]");
    await p.locator("#original").evaluate((img) => img.decode());
    const percent = await p.locator("#scale").textContent();
    // 连续适配不能受放大时滚动条占位影响，工具栏和快捷键均应还原初始倍率。
    for (const key of [false, true]) {
      await p.locator("#plus").click();
      assert.notEqual(await p.locator("#scale").textContent(), percent);
      if (key) await p.keyboard.press("0");
      else await p.locator("#fit").click();
      assert.equal(await p.locator("#scale").textContent(), percent);
      assert(
        await p
          .locator("#stage")
          .evaluate(
            (el) =>
              el.scrollWidth <= el.clientWidth &&
              el.scrollHeight <= el.clientHeight,
          ),
      );
    }
    await p.keyboard.press("Escape");
    await p.keyboard.press("/");
    await p.locator("#query").fill("验证版本缺少证据");
    await p.locator('#hits a[href^="#22-refund"]').first().waitFor();
    await shot(p, "reader-find");
    await p.locator('#hits a[href^="#22-refund"]').first().click();
    await p.locator("article[data-current] [data-hit]").waitFor();
    assert.match(await p.locator("[data-hit]").innerText(), /局部重跑/);
    await p.goBack();
    await p.locator('article[id="02-example"][data-current]').waitFor();
    await p.goForward();
    await p.locator('article[id="22-refund"][data-current]').waitFor();
    await p.keyboard.press("Control+k");
    await p.locator("#query").fill("[未匹配*<>");
    assert.match(await p.locator("#counter").innerText(), /没有找到/);
    await p.locator("#query").fill("技能 依赖");
    await p.keyboard.press("ArrowDown");
    assert.equal(
      await p.locator("#hits a[aria-current]").getAttribute("data-index"),
      "1",
    );
    await p.keyboard.press("Enter");
    await p.waitForSelector("#finder", { state: "hidden" });
    await p.locator('#chapters a[href="#15-skills"]').click();
    const download = p.locator('article[data-current] a[download="SKILL.md"]');
    const data = await download.getAttribute("href");
    assert.match(
      decodeURIComponent(data.split(",")[1]),
      /^---\nname: 退款举证复核/,
    );
    await p.evaluate(() => {
      Object.defineProperty(navigator, "clipboard", {
        value: {
          writeText: async (text) => {
            window.copied = text;
          },
        },
        configurable: true,
      });
    });
    const copy = p
      .locator("article[data-current] .sample-tools")
      .filter({ has: p.locator('a[download="SKILL.md"]') })
      .locator(".copy");
    await copy.click();
    assert.equal(
      await p.evaluate(() => window.copied),
      decodeURIComponent(data.split(",")[1]),
    );
    await p.evaluate(() =>
      Object.defineProperty(navigator, "clipboard", {
        value: null,
        configurable: true,
      }),
    );
    await copy.click();
    assert.equal(
      await p.evaluate(() => getSelection().toString()),
      decodeURIComponent(data.split(",")[1]),
    );
    await p.locator('article[data-current] a[rel="next"]').click();
    const json = await p
      .locator(
        'article[id="16-planning"][data-current] a[download="16-planning.json"]',
      )
      .getAttribute("href");
    assert.equal(
      JSON.parse(decodeURIComponent(json.split(",")[1]))[0].id,
      "evidence.refund",
    );
    await p.emulateMedia({ colorScheme: "light" });
    await p.locator("#theme").click();
    assert.equal(await p.locator("html").getAttribute("data-theme"), "dark");
    await shot(p, "reader-dark");
    await resize(390, 844);
    await fit();
    await p.locator("#menu").click();
    await p.locator('#drawer a[href="#home"]').click();
    await p.waitForSelector("#home[data-current]");
    await shot(p, "reader-mobile");
    await p.locator("#home aside summary").click();
    await p.locator("#home aside details a").last().click();
    await p.waitForFunction(() =>
      decodeURIComponent(location.hash).endsWith("数据与排障"),
    );
    await resize(320, 680);
    await fit();
    await resize(880, 700);
    await fit();
    await resize(1366, 888);
    await pictures(false);
    await p.goto(portable + "#17-canvas");
    await p.locator('article[id="17-canvas"][data-current]').waitFor();
    await pictures(true);
    await p.evaluate(() => {
      window.print = () => {
        window.prints = (window.prints || 0) + 1;
      };
    });
    await p.locator("#printing summary").click();
    await p.locator("#print-one").click();
    await p.waitForFunction(() => window.prints === 1);
    await p.emulateMedia({ media: "print" });
    assert.equal(await p.locator("article:visible").count(), 1);
    await p.emulateMedia({ media: "screen" });
    await p.locator("#printing summary").click();
    await p.locator("#print-all").click();
    await p.waitForFunction(() => window.prints === 2, null, {
      timeout: 25000,
    });
    await p.emulateMedia({ media: "print" });
    assert.equal(
      await p.locator("article:visible").count(),
      await p.locator("article").count(),
    );
    if (process.argv.includes("--manual")) {
      // 输出到测试目录，页脚只写版本和页码，不携带文档的本机地址或用户信息。
      const file = join(
        process.cwd(),
        "test-results/operation-manual/Orbit-" + version + ".pdf",
      );
      await p.evaluate((v) => {
        document.title = "Orbit " + v + " · 操作手册";
      }, version);
      const bytes = await win.evaluate(
        async (w, { file, version }) => {
          const pdf = await w.webContents.printToPDF({
            pageSize: "A4",
            preferCSSPageSize: true,
            printBackground: true,
            generateTaggedPDF: true,
            generateDocumentOutline: true,
            displayHeaderFooter: true,
            headerTemplate: "<span></span>",
            footerTemplate:
              '<div style="margin:0 16mm 4mm;width:100%;font-size:9px;color:#5b6c84;font-family:sans-serif;letter-spacing:1px;display:flex;justify-content:space-between;border-top:1px solid #d9dee6;padding-top:7px"><span>Orbit　/　' +
              version +
              '　·　操作手册</span><span><span class="pageNumber"></span>　/　<span class="totalPages"></span></span></div>',
          });
          if (pdf.subarray(0, 5).toString() !== "%PDF-")
            throw Error("打印产物格式无效");
          process.getBuiltinModule("node:fs").writeFileSync(file, pdf);
          return pdf.length;
        },
        { file, version },
      );
      console.log("A4 打印版", bytes, "bytes");
    }
    await p.emulateMedia({ media: "screen" });
    await p.evaluate(() => dispatchEvent(new Event("afterprint")));
    assert.equal(await p.locator("article:visible").count(), 1);
    assert.deepEqual(errors, []);
    assert.deepEqual(requests, []);
  } catch (e) {
    console.error(p.url().slice(-160), errors.slice(0, 3));
    throw e;
  } finally {
    await win.evaluate((w) => w.close());
    await win.dispose();
  }
}
