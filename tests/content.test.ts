import { describe, it, expect, afterEach, beforeEach } from "vitest";
import { database, fixture, imageFile } from "./helpers";
import { addAsset } from "../src/core/assets";
import { importMarkdownFiles, normalizePath } from "../src/core/import";
import {
  renderMarkdown,
  conversionRanges,
  prepareContent,
  preflight,
} from "../src/core/render";
import { sanitizePreparedHtml } from "../src/core/sanitize";
import { parseRemoteUrl } from "../src/platforms/catalog";
import { matchesContent } from "../src/platforms/browser-adapter";
const db = database();
afterEach(async () => {
  await db.delete();
});
beforeEach(async () => {
  await db.open();
});
describe("内容转换", () => {
  it("表格转图前解析本地引用式图片，外链图片也在转图前拦截", async () => {
    const { snapshot } = await fixture("zhihu:article");
    const asset = await addAsset(imageFile(), db);
    snapshot.markdown = `|图|\n|---|\n|![示例][pic]|\n\n[pic]: asset://${asset.id}`;
    const result = await prepareContent(snapshot, db, async (html) => {
      expect(html).toContain('src="data:image/png;base64,');
      return imageFile();
    });
    expect(result.warnings).toContain(
      "表格将以图片发布，原始源码仍保留在稿件中。",
    );
    snapshot.markdown = "|图|\n|---|\n|![图](//example.com/image.png)|";
    await expect(
      prepareContent(snapshot, db, async () => {
        throw new Error("不应生成图片");
      }),
    ).rejects.toThrow("外链图片");
  });
  it("仅有配图时可填入图文笔记，文章要求有正文", async () => {
    const { snapshot } = await fixture("xiaohongshu:note");
    snapshot.markdown = "";
    snapshot.imageIds = ["a".repeat(64)];
    expect(preflight(snapshot, "fill")).toEqual([]);
    expect(
      preflight({ ...snapshot, channel: "zhihu:article" }, "fill"),
    ).toContain("请填写正文");
  });
  it("只转换公式和 Mermaid，不误转换代码内的美元符号", async () => {
    const { snapshot } = await fixture("zhihu:article");
    const source =
      '行内 $x^2$\n\n```js\nconst s = "$x$";\n```\n\n```mermaid\ngraph LR\nA-->B\n```';
    const ranges = conversionRanges(source, snapshot);
    expect(ranges.map((r) => r.label)).toEqual(["公式", "Mermaid 图表"]);
    expect(source.slice(ranges[0]!.start, ranges[0]!.end)).toBe("$x^2$");
  });
  it("中文、代码、表格和公式保留；原始 HTML 不执行", async () => {
    const html = await renderMarkdown(
      "# 中文\n\n<script>alert(1)</script>\n\n[x](javascript:alert(1))\n\n$E=mc^2$\n\n|甲|乙|\n|--|--|\n|1|2|",
    );
    expect(html).toContain("<h1>中文</h1>");
    expect(html).toContain("<table>");
    expect(html).toContain("katex");
    expect(html).not.toContain("<script");
    expect(html).not.toContain('href="javascript:');
    expect(
      await sanitizePreparedHtml(
        '<img src="data:image/png;base64,aA==" onerror="evil()"><script>evil()</script>',
      ),
    ).not.toMatch(/onerror|script/);
  });
  it("图片回退生成素材和提醒，保留原快照源码", async () => {
    const { snapshot } = await fixture("zhihu:article");
    snapshot.markdown = "正文 $x^2$";
    const prepared = await prepareContent(snapshot, db, async () =>
      imageFile(),
    );
    expect(prepared.markdown).toContain("asset://");
    expect(prepared.assets).toHaveLength(1);
    expect(prepared.html).toContain("data:image/png;base64,");
    expect(prepared.warnings).toHaveLength(1);
    expect(snapshot.markdown).toBe("正文 $x^2$");
  });
  it("平台不支持的外链图片不能静默丢失", async () => {
    const { snapshot } = await fixture();
    snapshot.markdown = "![图](https://example.com/a.png)";
    await expect(prepareContent(snapshot, db)).rejects.toThrow("外链图片");
  });
  it("发布前识别必填项，Markdown 平台详情页按渲染文本核实", async () => {
    const { snapshot, prepared } = await fixture("juejin:article");
    expect(preflight(snapshot, "publish")).toContain("请填写分类");
    prepared.markdown = "**正文**";
    prepared.text = "正文";
    expect(
      matchesContent(
        { ok: true, url: "", title: snapshot.title, body: "正文" },
        snapshot,
        prepared,
        true,
      ),
    ).toBe(true);
    expect(
      matchesContent(
        { ok: true, url: "", title: snapshot.title, body: "被截断" },
        snapshot,
        prepared,
        true,
      ),
    ).toBe(false);
  });
});
describe("Markdown 导入", () => {
  it("相同文件名出现在标题和可转义路径时只替换图片地址", async () => {
    const md = new File(
      [
        '![a b.png](<a b.png> "a b.png")\n\n![引用][x]\n\n[x]: a&amp;b.png "a&b.png"',
      ],
      "稿.md",
    );
    const [article] = await importMarkdownFiles(
      [md, imageFile("a b.png"), imageFile("a&b.png")],
      db,
    );
    const id = article!.imageIds[0];
    expect(article!.markdown).toBe(
      `![a b.png](<asset://${id}> "a b.png")\n\n![引用][x]\n\n[x]: asset://${id} "a&b.png"`,
    );
  });
  it("保留普通相对链接，只改写图片和图片引用定义", async () => {
    const md = new File(
      [
        "# 测试\n\n![甲](图片.png)\n\n![乙][img]\n\n[img]: 图片.png\n[普通链接][readme]\n[readme]: README.md",
      ],
      "测试.markdown",
    );
    const [article] = await importMarkdownFiles([md, imageFile()], db);
    expect(article?.markdown).toContain("[readme]: README.md");
    expect(article?.imageIds).toHaveLength(1);
    expect(article?.markdown.match(/asset:\/\//g)).toHaveLength(2);
    expect(await db.assets.count()).toBe(1);
  });
  it("保持嵌套目录图片关系，并拒绝越过导入根目录", async () => {
    const md = new File(["![图](./images/图片.png)"], "正文.md");
    Object.defineProperty(md, "webkitRelativePath", { value: "稿件/正文.md" });
    const [article] = await importMarkdownFiles(
      [md, imageFile("图片.png", "稿件/images/图片.png")],
      db,
    );
    expect(article?.imageIds).toHaveLength(1);
    expect(() => normalizePath("../outside.png")).toThrow("超出");
    await expect(
      importMarkdownFiles([new File(["![缺图](missing.png)"], "缺图.md")], db),
    ).rejects.toThrow("找不到");
    expect(await db.articles.count()).toBe(1);
  });
});
describe("登记链接", () => {
  it.each(["/t/123", "/t/123/4", "/t/slug/123", "/t/slug/123/4"])(
    "话题和回复链接 %s 均登记到话题 ID",
    (path) => {
      expect(parseRemoteUrl(`https://linux.do${path}`).remoteId).toBe("123");
    },
  );
  it("校验域名和类型并保留小红书详情页必要签名", () => {
    expect(
      parseRemoteUrl(
        "https://blog.csdn.net/me/article/details/123?utm=x",
        "csdn:article",
      ).url,
    ).toBe("https://blog.csdn.net/me/article/details/123");
    expect(() =>
      parseRemoteUrl("https://blog.csdn.net.evil.test/me/article/details/123"),
    ).toThrow();
    expect(() => parseRemoteUrl("javascript:alert(1)")).toThrow();
    expect(() =>
      parseRemoteUrl("https://juejin.cn/post/123", "csdn:article"),
    ).toThrow();
    expect(
      parseRemoteUrl(
        "https://www.xiaohongshu.com/explore/012345678901234567890123?xsec_token=demo",
        "xiaohongshu:article",
      ).url,
    ).toContain("xsec_token=demo");
  });
});
