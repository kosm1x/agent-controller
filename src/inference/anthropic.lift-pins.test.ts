import { describe, it, expect } from "vitest";
import { convertMessages } from "./anthropic.js";
import type { ChatMessage } from "./adapter.js";

describe("convertMessages — tool-call turn pins", () => {
  it("converts a mixed conversation of tool calls and tool results exactly", () => {
    const messages: ChatMessage[] = [
      { role: "system", content: "zz-sys" },
      { role: "user", content: "zz-ask" },
      {
        role: "assistant",
        content: "zz-plan",
        tool_calls: [
          {
            id: "tc_a",
            type: "function",
            function: { name: "zz_one", arguments: '{"k":1}' },
          },
          {
            id: "tc_b",
            type: "function",
            function: { name: "zz_two", arguments: "zz-not-json" },
          },
        ],
      },
      { role: "tool", content: "zz-res-a", tool_call_id: "tc_a" },
      { role: "tool", content: "zz-res-b", tool_call_id: "tc_b" },
      { role: "assistant", content: "zz-mid" },
      { role: "user", content: "zz-next" },
      {
        role: "assistant",
        content: "   ",
        tool_calls: [
          {
            id: "tc_c",
            type: "function",
            function: { name: "zz_three", arguments: "{}" },
          },
        ],
      },
      {
        role: "tool",
        content: [{ type: "text", text: "zz-arr" }],
        tool_call_id: "tc_c",
      },
      { role: "user", content: "zz-last" },
    ];
    expect(convertMessages(messages)).toEqual({
      system: "zz-sys",
      messages: [
        { role: "user", content: "zz-ask" },
        {
          role: "assistant",
          content: [
            { type: "text", text: "zz-plan" },
            { type: "tool_use", id: "tc_a", name: "zz_one", input: { k: 1 } },
            { type: "tool_use", id: "tc_b", name: "zz_two", input: {} },
          ],
        },
        {
          role: "user",
          content: [
            { type: "tool_result", tool_use_id: "tc_a", content: "zz-res-a" },
            { type: "tool_result", tool_use_id: "tc_b", content: "zz-res-b" },
          ],
        },
        { role: "assistant", content: "zz-mid" },
        { role: "user", content: "zz-next" },
        {
          role: "assistant",
          content: [
            { type: "tool_use", id: "tc_c", name: "zz_three", input: {} },
          ],
        },
        {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: "tc_c",
              content: '[{"type":"text","text":"zz-arr"}]',
            },
            { type: "text", text: "zz-last" },
          ],
        },
      ],
    });
  });

  it("a tool-call turn keeps its text block untrimmed", () => {
    const messages: ChatMessage[] = [
      { role: "user", content: "zz-ask" },
      {
        role: "assistant",
        content: "  zz-padded note  ",
        tool_calls: [
          {
            id: "tc_p",
            type: "function",
            function: { name: "zz_six", arguments: "{}" },
          },
        ],
      },
    ];
    expect(convertMessages(messages).messages[1]).toEqual({
      role: "assistant",
      content: [
        { type: "text", text: "  zz-padded note  " },
        { type: "tool_use", id: "tc_p", name: "zz_six", input: {} },
      ],
    });
  });

  it("a leading tool-call turn with array content gets no text block and a user turn before it", () => {
    const messages: ChatMessage[] = [
      {
        role: "assistant",
        content: [{ type: "text", text: "zz-ignored" }],
        tool_calls: [
          {
            id: "tc_x",
            type: "function",
            function: { name: "zz_four", arguments: '{"a":[1,2]}' },
          },
          {
            id: "tc_y",
            type: "function",
            function: { name: "zz_five", arguments: '"zz-str"' },
          },
        ],
      },
      { role: "tool", content: "zz-res-x", tool_call_id: "tc_x" },
    ];
    // The user turn the converter puts before a leading assistant turn.
    const lead = convertMessages([{ role: "assistant", content: "zz" }])
      .messages[0];
    expect(lead.role).toBe("user");
    expect(convertMessages(messages)).toEqual({
      system: "",
      messages: [
        lead,
        {
          role: "assistant",
          content: [
            {
              type: "tool_use",
              id: "tc_x",
              name: "zz_four",
              input: { a: [1, 2] },
            },
            { type: "tool_use", id: "tc_y", name: "zz_five", input: "zz-str" },
          ],
        },
        {
          role: "user",
          content: [
            { type: "tool_result", tool_use_id: "tc_x", content: "zz-res-x" },
          ],
        },
      ],
    });
  });
});
