(() => {
  "use strict";
  const root = document.documentElement;
  const pages = [...document.querySelectorAll("article")];
  const chapters = document.getElementById("chapters");
  const bar = document.querySelector(".bar");
  const drawer = document.getElementById("drawer");
  const finder = document.getElementById("finder");
  const viewer = document.getElementById("viewer");
  const printing = document.getElementById("printing");
  const systemDark = matchMedia("(prefers-color-scheme: dark)");
  const small = matchMedia("(max-width: 899px)");
  let current, section, theme;
  // 仅在从搜索结果定位时保留更细的段落，分享地址仍使用稳定的章节标题。
  let hit;

  /** 颜色只在当前阅读窗口生效，不写入用户配置或跨本地文件共享。 */
  function appearance() {
    root.dataset.theme = theme || (systemDark.matches ? "dark" : "light");
    const toggle = document.getElementById("theme");
    const label = root.dataset.theme === "dark" ? "切换浅色" : "切换深色";
    toggle.title = label;
    toggle.setAttribute("aria-label", label);
  }
  appearance();
  systemDark.addEventListener("change", appearance);
  document.getElementById("theme").onclick = () => {
    theme = root.dataset.theme === "dark" ? "light" : "dark";
    appearance();
  };
  for (const modal of [drawer, finder, viewer]) {
    document.getElementById(modal.id + "-close").onclick = () => modal.close();
  }

  /** 窄屏抽屉和桌面使用同一份导航，防止操作后序号与当前章不同步。 */
  function revealChapter() {
    const item = chapters.querySelector("[aria-current]");
    if (!item) return;
    const container = chapters.parentElement;
    const top =
      item.getBoundingClientRect().top - container.getBoundingClientRect().top;
    if (top < 65 || top + item.offsetHeight > container.clientHeight - 12)
      container.scrollTop += top - container.clientHeight * 0.4;
  }
  document.getElementById("menu").onclick = () => {
    drawer.append(chapters);
    drawer.showModal();
    revealChapter();
  };
  drawer.addEventListener("close", () => {
    document.getElementById("rail").append(chapters);
    revealChapter();
  });
  small.addEventListener("change", () => {
    if (!small.matches && drawer.open) drawer.close();
    else revealChapter();
  });

  /** 高亮当前小节，只读取正在阅读的章节，不扫描全部截图。 */
  function indicate() {
    const heads = current.querySelectorAll("h2,h3");
    let next;
    const offset = bar.offsetHeight + 55;
    for (const head of heads) {
      if (head.getBoundingClientRect().top > offset) break;
      next = head.id;
    }
    if (
      window.innerHeight + scrollY >=
      document.documentElement.scrollHeight - 3
    )
      next = heads[heads.length - 1]?.id;
    if (section === next) return;
    section = next;
    for (const link of current.querySelectorAll("aside a")) {
      if (
        link.hash === "#" + section ||
        decodeURIComponent(link.hash) === "#" + section
      )
        link.setAttribute("aria-current", "location");
      else link.removeAttribute("aria-current");
    }
  }
  let pending = false;
  /** 高速滚动时每帧最多更新一次目录。 */
  function schedule() {
    if (pending) return;
    pending = true;
    requestAnimationFrame(() => {
      pending = false;
      indicate();
    });
  }
  addEventListener("scroll", schedule, { passive: true });
  addEventListener("resize", schedule);

  /** 仅接受本手册章节和正文标题，地址损坏时安全回到首页。 */
  function destination() {
    let id;
    try {
      id = decodeURIComponent(location.hash.slice(1));
    } catch {
      return pages[0];
    }
    const target = document.getElementById(id);
    return target?.matches("article,article h2,article h3") ? target : pages[0];
  }

  /** 处理首屏、章内定位、浏览器前进后退，截图预留尺寸确保滚动位置稳定。 */
  function route() {
    const target = destination();
    const page = target.closest("article");
    for (const dialog of [drawer, finder, viewer])
      if (dialog.open) dialog.close();
    printing.open = false;
    if (current !== page) {
      current?.removeAttribute("data-current");
      current = page;
      current.setAttribute("data-current", "");
      section = null;
      for (const link of chapters.querySelectorAll("a")) {
        if (link.hash === "#" + page.id)
          link.setAttribute("aria-current", "page");
        else link.removeAttribute("aria-current");
      }
      document.title =
        (page.id === "home" ? "" : page.dataset.label + " · ") +
        "Orbit 操作手册";
      revealChapter();
    }
    current.querySelector("aside details").open = false;
    const place = hit && current.contains(hit) ? hit : target;
    document.querySelector("[data-hit]")?.removeAttribute("data-hit");
    if (hit === place) place.setAttribute("data-hit", "");
    hit = undefined;
    if (location.hash) target.focus({ preventScroll: true });
    if (place === page) window.scrollTo(0, 0);
    else place.scrollIntoView({ block: place === target ? "start" : "center" });
    indicate();
  }
  addEventListener("hashchange", route);
  document.addEventListener("click", (event) => {
    if (!printing.contains(event.target)) printing.open = false;
    const link = event.target.closest("a[href^='#']");
    if (
      !link ||
      event.metaKey ||
      event.ctrlKey ||
      event.shiftKey ||
      event.altKey
    )
      return;
    event.preventDefault();
    if (link.classList.contains("skip")) {
      current.focus();
      return;
    }
    const href = link.getAttribute("href");
    if (link.closest("#hits")) hit = matches[Number(link.dataset.index)].node;
    if (destination().id === href.slice(1)) route();
    else location.hash = href;
  });
  history.scrollRestoration = "manual";
  root.classList.add("ready");
  route();

  const query = document.getElementById("query");
  const results = document.getElementById("hits");
  const counter = document.getElementById("counter");
  let index,
    matches = [],
    selected = -1;
  /** 首次搜索时从正文提取标题、段落、每一行表格、图注和代码样例。 */
  function buildIndex() {
    const entries = [];
    for (const page of pages) {
      let head = page;
      for (const node of page.querySelectorAll(
        ".text h1,.text h2,.text h3,.text p,.text li,.text tr,.text pre",
      )) {
        const title = node.matches("h1,h2,h3");
        if (title) head = node.matches("h1") ? page : node;
        if (node.matches("p") && node.closest("li")) continue;
        const value = node.matches("tr")
          ? [...node.cells].map((cell) => cell.textContent).join("　")
          : node.textContent;
        const label =
          page.getAttribute("aria-label") +
          (head === page ? "" : " / " + head.textContent);
        const text = value.replace(/\s+/gu, " ").trim();
        if (text)
          entries.push({
            node,
            href: "#" + head.id,
            title,
            label,
            text,
            lower: text.toLowerCase(),
            context: label.toLowerCase(),
          });
      }
    }
    return entries;
  }
  /** 不把输入作为 HTML 或模式表达式，按字面量强调命中位置。 */
  function highlight(parent, source, words) {
    const lower = source.toLowerCase();
    let offset = 0;
    while (offset < source.length) {
      const next = words
        .map((word) => ({ word, at: lower.indexOf(word, offset) }))
        .filter((x) => x.at >= 0)
        .sort((a, b) => a.at - b.at || b.word.length - a.word.length)[0];
      if (!next) break;
      parent.append(source.slice(offset, next.at));
      const mark = document.createElement("mark");
      offset = next.at + next.word.length;
      mark.textContent = source.slice(next.at, offset);
      parent.append(mark);
    }
    parent.append(source.slice(offset));
  }
  /** 多词需同时命中小节和正文，标题优先。每节只保留最相关的一处。 */
  function search() {
    const words = [
      ...new Set(
        query.value.trim().toLowerCase().split(/\s+/u).filter(Boolean),
      ),
    ];
    results.replaceChildren();
    results.scrollTop = 0;
    matches = [];
    selected = -1;
    if (!words.length) {
      counter.textContent = "常用操作";
      for (const label of [
        "第一次编排",
        "前置技能",
        "检查计划",
        "补验",
        "恢复演练",
        "未确认",
      ]) {
        const b = document.createElement("button");
        b.type = "button";
        b.textContent = label;
        b.onclick = () => {
          query.value = label;
          query.focus();
          search();
        };
        results.append(b);
      }
      return;
    }
    index ??= buildIndex();
    const best = new Map();
    for (const entry of index) {
      const { lower, context, href } = entry;
      if (
        !words.every((word) => lower.includes(word) || context.includes(word))
      )
        continue;
      const positions = words
        .map((word) => lower.indexOf(word))
        .filter((pos) => pos >= 0);
      if (!positions.length) continue;
      const start = Math.min(...positions);
      const score =
        positions.length * 10 + (entry.title ? 5 : 0) + (start === 0 ? 1 : 0);
      if (best.has(href) && best.get(href).score >= score) continue;
      best.set(href, { ...entry, score, start });
    }
    matches = [...best.values()].sort((a, b) => b.score - a.score);
    counter.textContent = matches.length
      ? "命中 " + matches.length + " 个章节位置，每节显示一条"
      : "没有找到匹配内容。试试更短的词，或按界面按钮名称查找。";
    matches.forEach(({ text, label, href, start }, i) => {
      const a = document.createElement("a");
      a.setAttribute("href", href);
      a.dataset.index = String(i);
      const title = document.createElement("strong");
      const snippet = document.createElement("span");
      highlight(title, label, words);
      const from = Math.max(start - 29, 0),
        to = start + 90;
      highlight(
        snippet,
        (from ? "…" : "") +
          text.slice(from, to) +
          (to < text.length ? "…" : ""),
        words,
      );
      a.append(title, snippet);
      results.append(a);
    });
    if (matches.length) choose(0);
  }
  /** 方向键改变选择，不抢走搜索框的输入焦点。 */
  function choose(n) {
    results.children[selected]?.removeAttribute("aria-current");
    selected = (n + matches.length) % matches.length;
    const item = results.children[selected];
    item.setAttribute("aria-current", "true");
    item.scrollIntoView({ block: "nearest" });
  }
  /** 重新打开可直接替换原有查询。 */
  function find() {
    finder.showModal();
    query.focus();
    query.select();
    search();
  }
  query.addEventListener("input", search);
  query.addEventListener("keydown", (event) => {
    if (!matches.length || event.isComposing) return;
    if (event.key === "Enter") results.children[selected].click();
    else if (["ArrowUp", "ArrowDown"].includes(event.key)) {
      event.preventDefault();
      choose(selected + (event.key === "ArrowDown" ? 1 : -1));
    }
  });
  document.getElementById("find").onclick = find;
  document.addEventListener("keydown", (event) => {
    if (event.isComposing || event.altKey) return;
    if (event.key === "Escape" && printing.open) {
      printing.open = false;
      return;
    }
    if (
      event.target.matches("input,textarea") ||
      document.querySelector("dialog[open]")
    )
      return;
    if (
      (event.key === "/" && !event.ctrlKey && !event.metaKey) ||
      ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k")
    ) {
      event.preventDefault();
      find();
    }
  });

  const stage = document.getElementById("stage");
  const original = document.getElementById("original");
  const minus = document.getElementById("minus");
  const plus = document.getElementById("plus");
  let originalWidth = 0,
    originalHeight = 0,
    scale = 0,
    minimum = 0;
  /** 用截图的原始像素宽度显示倍率，缩放时尽可能停在当前查看位置。 */
  function zoom(next, x = stage.clientWidth / 2, y = stage.clientHeight / 2) {
    const previousWidth = original.clientWidth;
    const previousHeight = original.clientHeight;
    const ratioX = previousWidth
      ? (stage.scrollLeft +
          x -
          Math.max((stage.clientWidth - previousWidth) / 2, 0)) /
        previousWidth
      : 0;
    const ratioY = previousHeight
      ? (stage.scrollTop +
          y -
          Math.max((stage.clientHeight - previousHeight) / 2, 0)) /
        previousHeight
      : 0;
    scale = Math.min(3, Math.max(next, minimum));
    original.width = Math.round(originalWidth * scale);
    original.height = Math.round(originalHeight * scale);
    stage.scrollLeft = ratioX * original.width - x;
    stage.scrollTop = ratioY * original.height - y;
    document.getElementById("scale").textContent =
      Math.round(scale * 100) + "%";
    stage.classList.toggle("expanded", scale > minimum);
    minus.disabled = scale <= minimum;
    plus.disabled = scale >= 3;
  }
  /** 按窗口可用空间适配，避免窗口缩小后找不到图片边缘。 */
  function fit() {
    // 无边框的查看区在适配后无需滚动条，按完整宽高计算，避免放大后再适配时缩小一档。
    minimum = Math.min(
      1,
      stage.offsetWidth / originalWidth,
      stage.offsetHeight / originalHeight,
    );
    zoom(minimum);
  }
  for (const button of document.querySelectorAll(".figure"))
    button.onclick = () => {
      const img = button.querySelector("img");
      originalWidth = Number(img.getAttribute("width"));
      originalHeight = Number(img.getAttribute("height"));
      original.src = img.src;
      original.alt = img.alt;
      document.getElementById("caption").textContent = img.alt;
      viewer.showModal();
      fit();
    };
  minus.onclick = () => zoom(scale / 1.4);
  plus.onclick = () => zoom(scale * 1.4);
  document.getElementById("fit").onclick = fit;
  original.onclick = (event) => {
    const bounds = stage.getBoundingClientRect();
    zoom(
      scale > minimum ? minimum : Math.max(1, minimum * 2),
      event.clientX - bounds.left,
      event.clientY - bounds.top,
    );
  };
  viewer.addEventListener("keydown", (event) => {
    if (event.key === "+" || event.key === "=") plus.click();
    if (event.key === "-") minus.click();
    if (event.key === "0") fit();
  });
  viewer.addEventListener("close", () => original.removeAttribute("src"));
  addEventListener("resize", () => {
    if (viewer.open) fit();
  });

  /** 本地浏览器不开放剪贴板时只选中样例，明确提示读者手动复制。 */
  async function copyExample(button) {
    const code = button.closest(".sample").querySelector("pre code");
    try {
      await navigator.clipboard.writeText(code.textContent);
      button.textContent = "已复制";
    } catch {
      const selection = window.getSelection();
      const range = document.createRange();
      range.selectNodeContents(code);
      selection.removeAllRanges();
      selection.addRange(range);
      button.textContent = "已选中，请手动复制";
    }
    setTimeout(() => {
      button.textContent = "复制";
    }, 2400);
  }
  for (const button of document.querySelectorAll(".copy"))
    button.onclick = () => copyExample(button);

  /** 打印前等待涉及章节的本地图片到位。读者取消后仍停留在原章节。 */
  async function printBook(all) {
    printing.open = false;
    const show = all ? pages : [current];
    const photos = show.flatMap((page) => [...page.querySelectorAll("img")]);
    root.classList.toggle("print-all", all);
    await Promise.all(
      photos.map((img) => {
        img.loading = "eager";
        return img.decode().catch(() => {});
      }),
    );
    window.print();
  }
  document.getElementById("print-one").onclick = () => printBook(false);
  document.getElementById("print-all").onclick = () => printBook(true);
  addEventListener("beforeprint", () => {
    for (const img of current.querySelectorAll("img")) img.loading = "eager";
  });
  addEventListener("afterprint", () => root.classList.remove("print-all"));
})();
