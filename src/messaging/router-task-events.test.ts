/**
 * The router's task event subscriptions: made once however often they are asked
 * for, separate from the notice about tasks cut off by a restart, and dropped
 * together. A real router on a stand-in bus; the store, the memory service and
 * the dispatcher fail closed if anything reaches for them.
 */
import { beforeEach, describe, expect, it, vi, type Mock, type MockInstance } from "vitest";

interface Sub {
  pattern: string;
  handler: (event: { data: unknown }) => void;
  unsubscribe: Mock<() => void>;
}

/** Every subscription ever made on the stand-in bus, oldest first. */
const subs = vi.hoisted(() => [] as unknown[]) as Sub[];

vi.mock("../lib/event-bus.js", () => ({
  getEventBus: () => ({
    subscribe: (pattern: string, handler: Sub["handler"]) => {
      const sub: Sub = { pattern, handler, unsubscribe: vi.fn() };
      subs.push(sub);
      return sub;
    },
  }),
}));
vi.mock("../db/index.js", () => ({
  getDatabase: () => {
    throw new Error("the store must not be opened in this test");
  },
}));
vi.mock("../memory/index.js", () => ({
  getMemoryService: () => {
    throw new Error("the memory service must not be used in this test");
  },
}));
vi.mock("../dispatch/dispatcher.js", () => ({
  submitTask: () => {
    throw new Error("no task may be submitted in this test");
  },
  cancelTask: () => {
    throw new Error("no task may be cancelled in this test");
  },
}));
vi.mock("./index.js", () => ({ getRouter: () => null }));

import { MessageRouter } from "./router.js";

const KINDS = [
  "notification.warning",
  "task.cancelled",
  "task.completed",
  "task.failed",
];

/** The router's own steps that these cases watch instead of running. */
interface Steps {
  notifyOrphanedTasks: () => void;
  handleTaskCompleted: (data: unknown) => void;
  handleTaskFailed: (data: unknown) => void;
  handleTaskCancelled: (data: unknown) => void;
  handleNotificationWarning: (data: unknown) => Promise<void>;
}

const kinds = (list: Sub[]) => list.map((s) => s.pattern).sort();
const unsubscribeCounts = (list: Sub[]) =>
  list.map((s) => s.unsubscribe.mock.calls.length);

describe("task event subscriptions", () => {
  let router: MessageRouter;
  let steps: Steps;
  let notice: MockInstance<() => void>;

  beforeEach(() => {
    subs.length = 0;
    router = new MessageRouter();
    steps = router as unknown as Steps;
    notice = vi.spyOn(steps, "notifyOrphanedTasks").mockImplementation(() => {});
  });

  it("subscribeTaskEvents subscribes to the four event kinds, once each, without the notice", () => {
    router.subscribeTaskEvents();
    expect(kinds(subs)).toEqual(KINDS);
    expect(notice).not.toHaveBeenCalled();
  });

  it("a second subscribeTaskEvents adds nothing", () => {
    router.subscribeTaskEvents();
    router.subscribeTaskEvents();
    expect(kinds(subs)).toEqual(KINDS);
  });

  it("subscribeTaskEvents, then startEventListeners: still four subscriptions, one notice", () => {
    router.subscribeTaskEvents();
    router.startEventListeners();
    expect(kinds(subs)).toEqual(KINDS);
    expect(notice).toHaveBeenCalledTimes(1);
  });

  it("startEventListeners alone: four subscriptions and one notice", () => {
    router.startEventListeners();
    expect(kinds(subs)).toEqual(KINDS);
    expect(notice).toHaveBeenCalledTimes(1);
  });

  it("unsubscribeTaskEvents drops each of the four once, and a later subscribe makes four new ones", () => {
    router.subscribeTaskEvents();
    router.unsubscribeTaskEvents();
    expect(unsubscribeCounts(subs)).toEqual([1, 1, 1, 1]);
    router.subscribeTaskEvents();
    expect(kinds(subs.slice(4))).toEqual(KINDS);
    expect(unsubscribeCounts(subs)).toEqual([1, 1, 1, 1, 0, 0, 0, 0]);
  });

  it("stopAll drops each of the four once", async () => {
    router.subscribeTaskEvents();
    await router.stopAll();
    expect(kinds(subs)).toEqual(KINDS);
    expect(unsubscribeCounts(subs)).toEqual([1, 1, 1, 1]);
  });

  it("an event published before startEventListeners reaches the handler of its kind", () => {
    const handlers = {
      "task.completed": vi.spyOn(steps, "handleTaskCompleted").mockImplementation(() => {}),
      "task.failed": vi.spyOn(steps, "handleTaskFailed").mockImplementation(() => {}),
      "task.cancelled": vi.spyOn(steps, "handleTaskCancelled").mockImplementation(() => {}),
      "notification.warning": vi
        .spyOn(steps, "handleNotificationWarning")
        .mockImplementation(async () => {}),
    };
    router.subscribeTaskEvents();
    for (const kind of Object.keys(handlers))
      for (const s of subs) if (s.pattern === kind) s.handler({ data: { zz: kind } });
    for (const [kind, handler] of Object.entries(handlers))
      expect(handler.mock.calls, kind).toEqual([[{ zz: kind }]]);
    expect(notice).not.toHaveBeenCalled();
  });
});
