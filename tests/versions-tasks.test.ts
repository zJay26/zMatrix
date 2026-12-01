import { describe, it, expect, afterEach, beforeEach } from "vitest";
import { database, fixture } from "./helpers";
import {
  newVariant,
  resolveContent,
  setOverride,
  clearOverride,
  isVariantBehind,
  freezeSnapshot,
  snapshotDiffers,
} from "../src/core/variants";
import {
  enqueue,
  canStart,
  recoverTask,
  patchTask,
  claimTask,
  cancelTask,
} from "../src/core/tasks";
import { saveArticle } from "../src/core/db";

const db = database();
beforeEach(async () => {
  await db.open();
});
afterEach(async () => {
  await db.delete();
});
describe("母稿和平台版本", () => {
  it("恢复一个字段的继承后，其他独立字段仍需核对母稿的改动", async () => {
    const { article, variant } = await fixture();
    variant.overrides = { title: "平台标题", markdown: "平台正文" };
    article.revision++;
    const next = clearOverride(variant, "title", article.revision);
    expect(isVariantBehind(article, next)).toBe(true);
    expect(
      isVariantBehind(
        article,
        clearOverride(next, "markdown", article.revision),
      ),
    ).toBe(false);
  });
  it("快照和差异比较使用相同的标签规整规则", async () => {
    const { article, variant } = await fixture();
    variant.metadata.tags = [" 技术 ", ""];
    const frozen = await freezeSnapshot(article, variant);
    expect(snapshotDiffers(frozen, article, variant)).toBe(false);
  });
  it("独立正文不被母稿更新覆盖，未覆盖的标题继续继承", async () => {
    const { article } = await fixture(undefined, db);
    const variant = setOverride(
      newVariant(article, "zhihu:article"),
      "markdown",
      "平台独立正文",
    );
    const updated = {
      ...article,
      title: "新标题",
      markdown: "新母稿",
      revision: 2,
    };
    expect(resolveContent(updated, variant)).toMatchObject({
      title: "新标题",
      markdown: "平台独立正文",
    });
    expect(isVariantBehind(updated, variant)).toBe(true);
    expect(
      resolveContent(updated, clearOverride(variant, "markdown", 2)).markdown,
    ).toBe("新母稿");
  });
  it("排队绑定内容快照，并清理输入中的空标签", async () => {
    const { article, variant } = await fixture(undefined, db);
    variant.metadata.tags = ["技术", ""];
    const snapshot = await freezeSnapshot(article, variant);
    article.markdown = "提交后另写的内容";
    variant.metadata.tags.push("新标签");
    expect(snapshot.markdown).toBe("正文");
    expect(snapshot.metadata.tags).toEqual(["技术"]);
    expect(snapshotDiffers(snapshot, article, variant)).toBe(true);
  });
  it("拒绝另一个窗口以相同版本号覆盖不同内容", async () => {
    const { article } = await fixture(undefined, db);
    await saveArticle(article, db);
    await expect(
      saveArticle({ ...article, title: "冲突" }, db),
    ).rejects.toThrow("其他窗口");
    expect((await db.articles.get(article.id))?.title).toBe(article.title);
  });
});
describe("任务恢复与重复提交", () => {
  it("相同指纹的填入任务并发领取时只交接一次", async () => {
    const [first] = await enqueue([await fixture(undefined, db)], "fill", db);
    const second = {
      ...first!,
      id: crypto.randomUUID(),
      state: "paused" as const,
    };
    await db.tasks.add(second);
    const claimed = await Promise.all(
      [first!.id, second.id].map((id) => claimTask(id, "worker", db)),
    );
    expect(claimed.filter(Boolean)).toHaveLength(1);
    expect(await db.tasks.where("state").equals("cancelled").count()).toBe(1);
  });
  it("先取消的任务不能再被领取，也不会被改回失败", async () => {
    const [task] = await enqueue([await fixture(undefined, db)], "draft", db);
    await cancelTask(task!.id, db);
    expect(await claimTask(task!.id, "worker", db)).toBeUndefined();
    expect((await db.tasks.get(task!.id))?.state).toBe("cancelled");
  });

  it("已被后台领取的任务不能由旧页面取消或重复领取", async () => {
    const [task] = await enqueue([await fixture(undefined, db)], "draft", db);
    expect((await claimTask(task!.id, "worker-a", db))?.state).toBe(
      "preparing",
    );
    await expect(cancelTask(task!.id, db)).rejects.toThrow("不能取消");
    expect(await claimTask(task!.id, "worker-b", db)).toBeUndefined();
    expect((await db.tasks.get(task!.id))?.owner).toBe("worker-a");
  });

  it("有提交痕迹的失败或已取消任务不能绕过重复排队保护", async () => {
    for (const state of ["failed", "cancelled"] as const) {
      await db.tasks.clear();
      const f = await fixture(undefined, db);
      const [task] = await enqueue([f], "draft", db);
      await patchTask(task!.id, { state, tabId: 42 }, "准备向平台提交", db);
      await expect(enqueue([f], "draft", db)).rejects.toThrow("已有任务");
    }
  });

  it("已经打开并填充原站页面的失败任务需要核实，不能重新执行", async () => {
    const [task] = await enqueue([await fixture(undefined, db)], "draft", db);
    expect(canStart({ ...task!, state: "failed", tabId: 42 })).toBe(false);
  });
  it("等待手动发布或核对的任务在重启后保持暂停边界，不能重复执行", async () => {
    const [task] = await enqueue([await fixture(undefined, db)], "publish", db);
    for (const state of [
      "filled",
      "awaiting_publish",
      "awaiting_review",
    ] as const) {
      const waiting = { ...task!, state, tabId: 42 };
      expect(recoverTask(waiting).state).toBe(state);
      expect(canStart(waiting)).toBe(false);
    }
  });
  it("旧草稿与发布任务在升级后只填入一次", async () => {
    const f = await fixture(undefined, db);
    const [oldDraft] = await enqueue([f], "draft", db);
    const oldPublish = {
      ...oldDraft!,
      id: "legacy-publish",
      mode: "publish" as const,
    };
    await db.tasks.add(oldPublish);
    expect(await claimTask(oldDraft!.id, "worker", db)).toMatchObject({
      mode: "fill",
    });
    await patchTask(oldDraft!.id, { state: "filled", tabId: 7 }, undefined, db);
    expect(await claimTask(oldPublish.id, "worker", db)).toBeUndefined();
    expect((await db.tasks.get(oldPublish.id))?.state).toBe("cancelled");
  });
  it("同批次重复任务不写入任何记录", async () => {
    const f = await fixture(undefined, db);
    await expect(enqueue([f, f], "publish", db)).rejects.toThrow("已有任务");
    expect(await db.tasks.count()).toBe(0);
  });
  it("已进入提交阶段的任务不允许自动重试", async () => {
    const [task] = await enqueue([await fixture(undefined, db)], "publish", db);
    const submitted = {
      ...task!,
      state: "submitting" as const,
      tabId: 4,
      events: [{ at: 1, message: "准备向平台提交" }],
    };
    const recovered = recoverTask(submitted);
    expect(recovered.state).toBe("uncertain");
    expect(canStart(recovered)).toBe(false);
    expect(canStart({ ...recovered, state: "failed" })).toBe(false);
    expect(recoverTask({ ...task!, state: "preparing" }).state).toBe("paused");
    expect(recoverTask({ ...task!, state: "preparing", tabId: 4 }).state).toBe(
      "uncertain",
    );
  });
  it("旧版已发布的相同内容不能再次排队填入", async () => {
    const f = await fixture(undefined, db);
    const [task] = await enqueue([f], "publish", db);
    await patchTask(
      task!.id,
      { state: "published", remoteId: "42" },
      "核实成功",
      db,
    );
    await expect(enqueue([f], "publish", db)).rejects.toThrow("已有任务");
    await expect(enqueue([f], "fill", db)).rejects.toThrow("已有任务");
  });
});
