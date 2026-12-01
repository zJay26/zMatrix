import { afterEach, describe, expect, it, vi } from "vitest";
import { adapterFor } from "../src/platforms/browser-adapter";
import { fixture } from "./helpers";

afterEach(() => vi.unstubAllGlobals());

describe("手动发布交接", () => {
  it("读取指标时核对登记标识，临时标签页加载失败也会关闭", async () => {
    const tabs = {
      create: vi.fn(async () => ({ id: 8 })),
      get: vi.fn().mockRejectedValue(new Error("加载失败")),
      remove: vi.fn(async () => {}),
    };
    const executeScript = vi
      .fn()
      .mockResolvedValue([
        { result: { ok: true, url: "https://juejin.cn/post/99", metrics: [] } },
      ]);
    vi.stubGlobal("chrome", {
      runtime: { id: "extension" },
      permissions: { contains: async () => true },
      tabs,
      scripting: { executeScript },
    });
    const adapter = adapterFor("juejin:article");
    const post = {
      id: "post",
      channel: "juejin:article",
      remoteId: "42",
      url: "https://juejin.cn/post/42",
      title: "测试",
      status: "published",
      registeredAt: 1,
      updatedAt: 1,
    } as const;
    await expect(adapter.fetchMetrics(post)).rejects.toThrow("加载失败");
    expect(tabs.remove).toHaveBeenCalledWith(8);
    tabs.get.mockResolvedValue({ status: "complete" });
    await expect(adapter.fetchMetrics(post)).rejects.toThrow("其他文章");
    expect(tabs.remove).toHaveBeenCalledTimes(2);
    await expect(
      adapter.fetchMetrics({ ...post, remoteId: "7" }),
    ).rejects.toThrow("重新登记");
    expect(tabs.create).toHaveBeenCalledTimes(2);
  });
  it.each([
    "zhihu:article",
    "juejin:article",
    "csdn:article",
    "xiaohongshu:article",
    "xiaohongshu:note",
  ] as const)("%s 填入后直接交接，标签页留给用户", async (channel) => {
    const executeScript = vi
      .fn()
      .mockResolvedValue([{ result: { ok: true, url: "editor" } }]);
    vi.stubGlobal("chrome", {
      runtime: { id: "extension" },
      permissions: { contains: vi.fn(async () => true) },
      tabs: {
        create: vi.fn(async () => ({ id: 5 })),
        get: vi.fn(async () => ({ status: "complete" })),
      },
      scripting: { executeScript },
    });
    const f = await fixture(channel);
    const onTab = vi.fn();
    const result = await adapterFor(channel).fill(
      f.snapshot,
      f.prepared,
      "task",
      onTab,
    );
    expect(onTab).toHaveBeenCalledWith(5);
    expect(result).toMatchObject({ status: "filled", editorUrl: "editor" });
    expect(
      executeScript.mock.calls.map(([call]) => call.args[0].action),
    ).toEqual(["probe", "fill"]);
  });
  it.each(["publish", "draft"] as const)(
    "博客园核实 %s 结果不刷新或提交原站页面",
    async (mode) => {
      const executeScript = vi.fn().mockResolvedValue([
        {
          result: {
            ok: true,
            url: "https://i.cnblogs.com/posts/edit/42",
            draftId: "42",
            title: "本地验收稿",
            body: "正文",
            images: 0,
          },
        },
      ]);
      const reload = vi.fn();
      vi.stubGlobal("chrome", {
        scripting: { executeScript },
        tabs: { reload },
      });
      const f = await fixture("cnblogs:article");
      const receipt = await adapterFor("cnblogs:article").verify(
        { channel: "cnblogs:article", taskId: "task", tabId: 5 },
        f.snapshot,
        f.prepared,
        mode,
      );
      expect(receipt.status).toBe("uncertain");
      expect(reload).not.toHaveBeenCalled();
      expect(executeScript).toHaveBeenCalledTimes(1);
    },
  );
});
