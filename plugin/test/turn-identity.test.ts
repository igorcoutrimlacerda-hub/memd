import { describe, expect, test } from "bun:test";
import { storedTurnIdentity, turnIdentity, type RequestMessageLike, type StoredMessageLike } from "../src/messages.ts";

describe("identidade de turno por mensagem", () => {
  test("turnIdentity gera ids distintos para mensagens diferentes com o mesmo texto", () => {
    const firstUser: RequestMessageLike = { role: "user", content: [{ type: "text", text: "mesmo texto" }] };
    const secondUser: RequestMessageLike = { role: "user", content: [{ type: "text", text: "mesmo texto" }] };
    const assistant: RequestMessageLike = { role: "assistant", content: [{ type: "text", text: "resposta" }] };
    const firstId = turnIdentity([firstUser], "ses_1");
    const secondId = turnIdentity([firstUser, assistant, secondUser], "ses_1");
    expect(firstId).toBeTruthy();
    expect(secondId).toBeTruthy();
    expect(secondId).not.toBe(firstId);
    const appended = [firstUser, assistant, secondUser, assistant];
    expect(turnIdentity(appended, "ses_1")).toBe(secondId);
    const withID: RequestMessageLike = { role: "user", id: "msg_123", content: [{ type: "text", text: "x" }] };
    expect(turnIdentity([withID], "ses_1")).toBe("p_msg_123");
  });

  test("storedTurnIdentity gera ids distintos por posição/timestamp e estável após anexar assistente", () => {
    const messages: StoredMessageLike[] = [
      { type: "user", text: "mesmo texto", time: { created: 1 } },
      { type: "assistant", content: [{ type: "text", text: "resposta" }], time: { created: 2 } },
      { type: "user", text: "mesmo texto", time: { created: 3 } },
    ];
    const firstId = storedTurnIdentity([messages[0]!], "ses_1");
    const lastId = storedTurnIdentity(messages, "ses_1");
    expect(firstId).toBeTruthy();
    expect(lastId).toBeTruthy();
    expect(lastId).not.toBe(firstId);
    const appended = [...messages, { type: "assistant", content: [{ type: "text", text: "fim" }], time: { created: 4 } }];
    expect(storedTurnIdentity(appended, "ses_1")).toBe(lastId);
  });

  test("T5.12 identidade estável por id/time sob compactação e fallback sem id/time documentado", () => {
    const userWithId: RequestMessageLike = {
      role: "user",
      id: "host_msg_1",
      content: [{ type: "text", text: "mesmo texto" }],
    };
    const assistant: RequestMessageLike = { role: "assistant", content: [{ type: "text", text: "ok" }] };
    expect(turnIdentity([userWithId, assistant], "ses")).toBe("p_host_msg_1");
    expect(turnIdentity([userWithId], "ses")).toBe("p_host_msg_1");

    const withTime: RequestMessageLike = {
      role: "user",
      time: { created: 123 },
      content: [{ type: "text", text: "mesmo texto" }],
    };
    const compacted = [assistant, withTime];
    expect(turnIdentity([withTime], "ses")).toBe(turnIdentity(compacted, "ses"));

    const consecutiveA: RequestMessageLike = {
      role: "user",
      time: { created: 1 },
      content: [{ type: "text", text: "igual" }],
    };
    const consecutiveB: RequestMessageLike = {
      role: "user",
      time: { created: 2 },
      content: [{ type: "text", text: "igual" }],
    };
    expect(turnIdentity([consecutiveA, consecutiveB], "ses")).not.toBe(turnIdentity([consecutiveA], "ses"));

    const noTimeA: RequestMessageLike = { role: "user", content: [{ type: "text", text: "igual" }] };
    const noTimeMoved: RequestMessageLike = { role: "user", content: [{ type: "text", text: "igual" }] };
    expect(turnIdentity([noTimeA], "ses")).not.toBe(turnIdentity([assistant, noTimeMoved], "ses"));

    const stored: StoredMessageLike[] = [
      { type: "user", id: "host_msg_2", time: { created: 9 }, text: "igual" },
      { type: "assistant", content: [{ type: "text", text: "ok" }], time: { created: 10 } },
      { type: "user", id: "host_msg_3", time: { created: 11 }, text: "igual" },
    ];
    expect(storedTurnIdentity(stored, "ses")).toBe("p_host_msg_3");
  });
});
